import { randomBytes } from 'node:crypto'
import type { PingMap, Service, ServicesResponse, StatsMap, StatsResponse } from '~/types/service'
import { getConfig } from './config'
import { getHosts } from './hosts'
import { startOp } from './ops'
import { safeNetworkName, parseCidr, findSubnetConflicts, type NetworkInfo } from './networks-core'
import { safeRelPath, type FileEntry } from './files-core'
import { tagKindOf, withTag } from './versions-core'
import { ownerOf } from './stacks-core'
import { PROXY_IMAGES, imageRepoOf } from './ping-core'
import { exposureOf, exposureInput, sortExposure, exposureSummary, type DomainProbe } from '../../shared/utils/exposure.ts'
import { certLevel, certLeftText, DAY as CERT_DAY } from '../../shared/utils/certs.ts'
import { readAcks } from './exposure'
import { type Store, type Uptime, createStore, readStore, uptimeFor, uptimeDays, dayEdges } from './history-core'

// A synthetic fleet for HOMEPORT_DEMO=true — lets people try homeport (and grab
// screenshots) without wiring up Docker. Generic example.com data only.

const DAY = 24 * 60 * 60 * 1000

interface Seed {
  name: string
  image: string
  group: string
  state?: string
  health?: Service['health']
  statusText: string
  domains?: { domain: string; ssl?: boolean; source?: string }[]
  ports?: number[]
  /** Address the ports are published on (default: every interface, Docker's default). */
  bind?: string
  dockerSocket?: boolean
  /** What an anonymous visitor gets from the first domain (exposure report). */
  probe?: DomainProbe
}

const seeds: Seed[] = [
  // media
  { name: 'jellyfin', image: 'jellyfin/jellyfin:10.9.6', group: 'media', statusText: 'Up 5 days', domains: [{ domain: 'jellyfin.example.com', ssl: true }], ports: [8096], bind: '127.0.0.1', probe: { status: 302, location: '/web/index.html', http: { status: 301, location: 'https://jellyfin.example.com/' } } },
  { name: 'sonarr', image: 'lscr.io/linuxserver/sonarr:4.0.9', group: 'media', statusText: 'Up 5 days', domains: [{ domain: 'sonarr.example.com', ssl: true }], ports: [8989], bind: '127.0.0.1', probe: { status: 302, location: 'https://auth.example.com/?rd=https://sonarr.example.com/', http: { status: 301, location: 'https://sonarr.example.com/' } } },
  { name: 'radarr', image: 'lscr.io/linuxserver/radarr:5.11.0', group: 'media', statusText: 'Up 5 days', domains: [{ domain: 'radarr.example.com', ssl: true }], ports: [7878], bind: '127.0.0.1', probe: { status: 302, location: 'https://auth.example.com/?rd=https://radarr.example.com/', http: { status: 301, location: 'https://radarr.example.com/' } } },
  // web
  { name: 'ghost', image: 'ghost:5-alpine', group: 'web', statusText: 'Up 2 weeks', domains: [{ domain: 'blog.example.com', ssl: true }], ports: [2368], bind: '127.0.0.1', probe: { status: 200, http: { status: 200 } } },
  { name: 'umami', image: 'ghcr.io/umami-software/umami:postgresql-latest', group: 'web', statusText: 'Up 2 weeks', domains: [{ domain: 'analytics.example.com', ssl: true }], probe: { status: 302, location: '/login', http: { status: 301, location: 'https://analytics.example.com/' } } },
  { name: 'umami-db', image: 'postgres:16-alpine', group: 'web', health: 'healthy', statusText: 'Up 2 weeks (healthy)', ports: [5432] },
  // infra
  { name: 'traefik', image: 'traefik:v3.1', group: 'infra', statusText: 'Up 3 weeks', ports: [80, 443, 8080] },
  { name: 'portainer', image: 'portainer/portainer-ce:2.21.0', group: 'infra', statusText: 'Up 3 weeks', domains: [{ domain: 'portainer.example.com', ssl: true }], ports: [9443], dockerSocket: true, probe: { status: 200, http: { status: 301, location: 'https://portainer.example.com/' } } },
  { name: 'vaultwarden', image: 'vaultwarden/server:1.32.0', group: 'infra', health: 'healthy', statusText: 'Up 3 weeks (healthy)', domains: [{ domain: 'vault.example.com', ssl: true, source: 'Pangolin' }], probe: { status: 200, http: { status: 301, location: 'https://vault.example.com/' } } },
  // downloads
  { name: 'qbittorrent', image: 'lscr.io/linuxserver/qbittorrent:5.0.0@sha256:1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f', group: 'downloads', statusText: 'Up 6 days', domains: [{ domain: 'qbit.example.com', ssl: true }], ports: [8090], probe: { status: 401, http: { status: 301, location: 'https://qbit.example.com/' } } },
  { name: 'gluetun', image: 'qmcgaw/gluetun:v3.39.0', group: 'downloads', health: 'healthy', statusText: 'Up 6 days (healthy)' },
  { name: 'watchtower', image: 'containrrr/watchtower:1.7.1@sha256:5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b', group: 'downloads', state: 'restarting', statusText: 'Restarting (1) 4 seconds ago' },
  // backups
  { name: 'restic-backup', image: 'mazzolino/restic:1.6.0@sha256:3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d', group: 'backups', state: 'exited', statusText: 'Exited (0) 2 hours ago' },
  // an "unmanaged" compose project: runs on the host, but no stack dir in /stacks
  { name: 'legacy-app', image: 'legacy/app:1.0', group: 'legacy-app', statusText: 'Up 3 months', ports: [9000] },
  // started with plain `docker run`: no compose project (group '' = standalone)
  { name: 'speedtest', image: 'openspeedtest/latest', group: '', statusText: 'Up 9 days', ports: [3000] },
]

// Compose projects without a stack dir — shown read-only on the stacks pages.
const UNMANAGED_GROUPS = new Set(['legacy-app'])

// In-memory overrides so demo start/stop/restart actually toggle a card's state.
const demoOverrides: Record<string, 'running' | 'exited'> = {}
const demoRemoved = new Set<string>()
export function demoControl(id: string, action: 'start' | 'stop' | 'restart' | 'remove') {
  if (action === 'remove') {
    demoRemoved.add(id)
    return
  }
  demoOverrides[id] = action === 'stop' ? 'exited' : 'running'
}

function toService(s: Seed, i: number): Service {
  const id = `demo-${i}`
  const override = demoOverrides[id]
  const state = override || s.state || 'running'
  const statusText =
    override === 'running' ? 'Up a few seconds' : override === 'exited' ? 'Exited (0) just now' : s.statusText
  return {
    id,
    kind: 'container',
    name: s.name,
    displayName: s.name,
    image: s.image,
    state,
    statusText,
    health: s.health ?? null,
    createdAt: Date.now() - (i + 1) * DAY,
    ports: (s.ports || []).map((p) => ({ hostPort: p, containerPort: p, type: 'tcp', addrs: s.bind ? [s.bind] : ['0.0.0.0', '::'] })),
    internalPorts: (s.ports || []).slice(),
    // from the demo network table, so connect/disconnect show up on the container too
    networks: demoNetworks().filter((n) => n.attached?.some((c) => c.id === `demo-${i}`)).map((n) => n.name),
    group: s.group || 'Other',
    project: s.group || null,
    composeService: s.group ? s.name : null,
    icon: null,
    domains: (s.domains || []).map((d) => ({
      domain: d.domain,
      url: `${d.ssl ? 'https' : 'http'}://${d.domain}`,
      ssl: !!d.ssl,
      via: 'name' as const, // demo routes point at container names, like most real proxy setups
      // the demo reads its Traefik's API, plus one app tunnelled through Pangolin
      source: d.source ?? 'Traefik (API)',
    })),
    hidden: false,
    noalert: false,
    dockerSocket: !!s.dockerSocket,
  }
}

export function demoStats(): StatsResponse {
  const t = Date.now() / 4000 // gentle oscillation so demo sparklines move
  const containers: StatsMap = {}
  seeds.forEach((s, i) => {
    const state = demoOverrides[`demo-${i}`] || s.state || 'running'
    if (state !== 'running') return
    const base = ((i * 7) % 38) + 4
    const cpu = Math.max(0, Math.round((base + Math.sin(t + i) * 6) * 10) / 10)
    const memMiB = Math.max(20, 40 + ((i * 53) % 620) + Math.round(Math.sin(t * 0.7 + i) * 14))
    containers[`demo-${i}`] = {
      cpuPercent: cpu,
      memBytes: memMiB * 1024 * 1024,
      memLimitBytes: 1024 * 1024 * 1024,
      memPercent: Math.round((memMiB / 1024) * 1000) / 10,
    }
  })

  const vals = Object.values(containers)
  const ncpu = 4
  const memTotal = 8 * 1024 ** 3
  const cpuSum = vals.reduce((a, s) => a + (s.cpuPercent || 0), 0)
  const memUsed = vals.reduce((a, s) => a + s.memBytes, 0)
  return {
    containers,
    host: {
      ncpu,
      cpuPercent: Math.round((cpuSum / ncpu) * 10) / 10,
      memUsed,
      memTotal,
      memPercent: Math.round((memUsed / memTotal) * 1000) / 10,
      // demo "whole machine": containers + a wobbling ~14% of system overhead
      system: {
        cpuPercent: Math.round(((cpuSum / ncpu) + 6 + Math.sin(Date.now() / 60000) * 3) * 10) / 10,
        memUsed: Math.round(memUsed + memTotal * 0.14),
        memTotal,
        memPercent: Math.round(((memUsed + memTotal * 0.14) / memTotal) * 1000) / 10,
      },
    },
  }
}

// ---- demo history + uptime ----
// Synthetic 30-day stores built bucket by bucket and read through the real core
// (tier choice, gaps, uptime maths), so the demo shows exactly what a real
// install would: a daily rhythm, the odd spike, memory that creeps up and drops
// at a restart, and a few believable outages.

interface Incident {
  agoH: number // started this many hours ago
  min: number // lasted this many minutes (capped at now)
  kind: 'down' | 'unhealthy'
}

// By container name. Most apps never went down; a few had an update, a VPN drop
// or a failing health check; watchtower is restarting right now (its status says so).
const DEMO_INCIDENTS: Record<string, Incident[]> = {
  jellyfin: [{ agoH: 6 * 24 + 3, min: 40, kind: 'down' }],
  sonarr: [{ agoH: 11 * 24 + 5, min: 6, kind: 'down' }],
  ghost: [{ agoH: 14 * 24 + 2, min: 3, kind: 'down' }],
  umami: [{ agoH: 2 * 24 + 20, min: 18, kind: 'down' }, { agoH: 21 * 24, min: 9, kind: 'down' }],
  traefik: [{ agoH: 18 * 24 + 4, min: 2, kind: 'down' }],
  portainer: [{ agoH: 9 * 24, min: 12, kind: 'down' }],
  qbittorrent: [{ agoH: 3 * 24 + 7, min: 95, kind: 'down' }, { agoH: 16 * 24 + 1, min: 30, kind: 'down' }],
  gluetun: [{ agoH: 4 * 24 + 11, min: 140, kind: 'unhealthy' }, { agoH: 25 * 24, min: 20, kind: 'unhealthy' }],
  watchtower: [{ agoH: 3, min: 4 * 60, kind: 'down' }, { agoH: 8 * 24, min: 50, kind: 'down' }, { agoH: 19 * 24, min: 25, kind: 'down' }],
}
// a nightly one-shot job: up 25 minutes a day, the last run ended two hours ago
const DEMO_JOBS: Record<string, { min: number; endedAgoMin: number }> = { 'restic-backup': { min: 25, endedAgoMin: 120 } }
// a young container: homeport has only watched it for 12 days
const DEMO_SINCE_H: Record<string, number> = { speedtest: 12 * 24 }
const DEMO_SAMPLE_SEC = 30 // the default collector interval

function rnd(a: number, b: number): number {
  let x = (Math.imul(a, 374761393) + Math.imul(b, 668265263)) | 0
  x = Math.imul(x ^ (x >>> 13), 1274126177)
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296
}

/** Fraction of [from, to) the container was stopped, and running-but-unhealthy. */
function demoOutage(name: string, from: number, to: number, now: number): { down: number; unhealthy: number } {
  const span = Math.max(1, to - from)
  const overlap = (a: number, b: number) => Math.max(0, Math.min(b, to) - Math.max(a, from))
  const job = DEMO_JOBS[name]
  if (job) {
    let upMs = 0
    const lastEnd = now - job.endedAgoMin * 60_000
    for (let k = 0; k <= 31; k++) upMs += overlap(lastEnd - k * DAY - job.min * 60_000, lastEnd - k * DAY)
    return { down: 1 - upMs / span, unhealthy: 0 }
  }
  let down = 0
  let unhealthy = 0
  for (const inc of DEMO_INCIDENTS[name] ?? []) {
    const start = now - inc.agoH * 3_600_000
    const o = overlap(start, Math.min(now, start + inc.min * 60_000)) / span
    if (inc.kind === 'down') down += o
    else unhealthy += o
  }
  return { down: Math.min(1, down), unhealthy: Math.min(1 - Math.min(1, down), unhealthy) }
}

/**
 * Where a series' synthetic history centres: the same levels demoStats shows live,
 * so switching the graph from Live to 30d does not jump to another container's numbers.
 */
function demoBase(key: string, h: number): { cpu: number; mem: number } {
  if (key === 'host' || key === 'host-system') {
    const host = demoStats().host!
    return key === 'host' ? { cpu: host.cpuPercent, mem: host.memPercent } : { cpu: host.system!.cpuPercent, mem: host.system!.memPercent }
  }
  const i = seeds.findIndex((s) => s.name === key.slice(key.indexOf('|') + 1))
  return i >= 0 ? { cpu: ((i * 7) % 38) + 4, mem: 40 + ((i * 53) % 620) } : { cpu: 2 + (h % 19), mem: 60 + (h % 520) }
}

/** CPU % and memory (MiB, or % for the host series) at an instant. */
function demoValueAt(key: string, h: number, base: { cpu: number; mem: number }, t: number, now: number): { cpu: number; mem: number } {
  const isHost = key === 'host' || key === 'host-system'
  const hourOfDay = (t / 3_600_000) % 24
  const day = Math.sin((2 * Math.PI * (hourOfDay - 9)) / 24) // busiest mid-afternoon (UTC)
  const spike = rnd(h, Math.floor(t / 600_000)) < 0.025 ? base.cpu * 2.2 : 0 // a scan, a transcode, a backup
  // a daily rhythm, a slow drift and a little 5-minute noise (which averages out in the long ranges)
  const drift = 0.08 * Math.sin(t / 5_200_000 + h) + 0.16 * (rnd(h + 1, Math.floor(t / 300_000)) - 0.5)
  const cpu = Math.max(0, base.cpu * (1 + (isHost ? 0.12 : 0.3) * day + drift) + (isHost ? 0 : spike))
  if (isHost) return { cpu: Math.round(cpu * 10) / 10, mem: Math.round((base.mem * (1 + 0.08 * day) + Math.sin(t / 7_200_000 + h) * 2) * 10) / 10 }
  // memory creeps up while it runs and drops back at a restart or update
  const name = key.slice(key.indexOf('|') + 1)
  let since = now - 31 * DAY
  for (const inc of DEMO_INCIDENTS[name] ?? []) {
    const end = now - inc.agoH * 3_600_000 + inc.min * 60_000
    if (inc.kind === 'down' && end <= t && end > since) since = end
  }
  // centred on today's level: older days sit lower (less crept) unless a restart came between
  const creep = Math.min(0.3, ((t - since) / DAY) * 0.01) - Math.min(0.3, ((now - since) / DAY) * 0.01)
  return { cpu: Math.round(cpu * 10) / 10, mem: Math.max(10, Math.round(base.mem * (1 + creep + Math.sin(t / 5_400_000 + h) * 0.03))) }
}

const demoStores = new Map<string, { hour: number; store: Store }>()

/** A deterministic 30-day store for a series key, rebuilt once an hour. */
export function demoStore(key: string): Store {
  const now = Date.now()
  const hour = Math.floor(now / 3_600_000)
  const hit = demoStores.get(key)
  if (hit && hit.hour === hour) return hit.store
  let h = 0
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) % 997
  const isHost = key === 'host' || key === 'host-system'
  const name = key.slice(key.indexOf('|') + 1)
  const base = demoBase(key, h)
  const firstMs = now - (DEMO_SINCE_H[name] ?? 31 * 24) * 3_600_000
  const cfg = getConfig()
  const store = createStore(cfg.historyResolution, Math.ceil((cfg.historyRetentionHours * 3600) / cfg.historyResolution))

  // fine tier: one point per slot while it ran
  const fine = store.fine
  const fStep = fine.res * 1000
  for (let t = Math.floor((now - fine.cap * fStep) / fStep) * fStep + fStep; t <= now; t += fStep) {
    if (t < firstMs || (!isHost && demoOutage(name, t, t + fStep, now).down > 0.5)) continue
    const v = demoValueAt(key, h, base, t, now)
    fine.t.push(t)
    fine.cpu.push(v.cpu)
    fine.mem.push(v.mem)
  }

  // rollups: per bucket the samples a 30 s collector would have taken
  for (const r of store.tiers) {
    const step = r.res * 1000
    const newest = Math.floor(now / step) * step
    for (let t = newest - (r.cap - 1) * step; t <= newest; t += step) {
      const end = Math.min(t + step, now)
      if (end <= firstMs) continue
      const from = Math.max(t, firstMs)
      const samples = Math.max(1, Math.round((end - from) / 1000 / DEMO_SAMPLE_SEC))
      const o = isHost ? { down: 0, unhealthy: 0 } : demoOutage(name, from, end, now)
      const running = Math.round(samples * (1 - o.down))
      let cpu = 0
      let mem = 0
      for (let k = 0; k < 4; k++) {
        const v = demoValueAt(key, h, base, from + ((k + 0.5) / 4) * (end - from), now)
        cpu += v.cpu / 4
        mem += v.mem / 4
      }
      r.t.push(t)
      r.cpu.push(running ? cpu : 0)
      r.mem.push(running ? mem : 0)
      r.w.push(running)
      r.n.push(isHost ? 0 : samples)
      r.up.push(isHost ? 0 : Math.round(samples * (1 - o.down - o.unhealthy)))
    }
  }
  demoStores.set(key, { hour, store })
  return store
}

/** Synthetic CPU/mem history so the graphs look alive in demo mode (no Docker). */
export function demoHistory(key: string, fromMs: number, toMs: number) {
  return readStore(demoStore(key), fromMs, toMs)
}

export function demoUptime(key: string, rangeMs: number): Uptime {
  return uptimeFor(demoStore(key), rangeMs, Date.now(), DEMO_SAMPLE_SEC * 1000)
}

export function demoUptimeDays(key: string, days: number, tzOffsetMin: number) {
  return uptimeDays(demoStore(key), dayEdges(Date.now(), days, tzOffsetMin), DEMO_SAMPLE_SEC * 1000)
}

/**
 * The series behind a demo domain on the status page. One that answers borrows its
 * app's history; one whose demo check fails right now (no answer, a 502) gets an
 * outage that runs until now, so the page never shows it Down beside a clean day.
 */
export function demoDomainSeries(domain: string, ownerKey: string, down: boolean): string {
  if (!down) return ownerKey
  DEMO_INCIDENTS[domain] ??= [{ agoH: 3, min: 3 * 60 + 5, kind: 'down' }]
  return `domain|${domain}`
}

// Demo update statuses — jellyfin + vaultwarden start with updates available;
// "applying" flips them to current so the whole flow is clickable without Docker.
const demoUpdateState: Record<string, 'update' | 'current'> = {}
// What the registry's tag list would say about each demo image (versions-core).
const DEMO_VERSIONS: Record<string, { tagKind?: 'exact' | 'line' | 'floating'; newer?: { tag: string; bump: 'major' | 'minor' | 'patch'; digest?: string }; newerSameMajor?: { tag: string; bump: 'major' | 'minor' | 'patch' }; rebuilt?: { digest: string } }> = {
  'jellyfin/jellyfin:10.9.6': { tagKind: 'exact', newer: { tag: '10.10.3', bump: 'minor' } },
  'lscr.io/linuxserver/sonarr:4.0.9': { tagKind: 'exact', newer: { tag: '4.0.11', bump: 'patch' } },
  'lscr.io/linuxserver/radarr:5.11.0': { tagKind: 'exact' },
  'ghost:5-alpine': { tagKind: 'line', newer: { tag: '6-alpine', bump: 'major' } },
  'postgres:16-alpine': { tagKind: 'line', newer: { tag: '18-alpine', bump: 'major' } },
  'traefik:v3.1': { tagKind: 'line', newer: { tag: 'v3.5', bump: 'minor' } },
  'portainer/portainer-ce:2.21.0': { tagKind: 'exact', newer: { tag: '2.21.4', bump: 'patch' } },
  'vaultwarden/server:1.32.0': { tagKind: 'exact', newer: { tag: '1.32.5', bump: 'patch' } },
  'qmcgaw/gluetun:v3.39.0': { tagKind: 'exact', newer: { tag: 'v3.40.0', bump: 'minor' } },
  // tag+digest pins: one whose tag was rebuilt since, one with a newer version (digest known)
  'lscr.io/linuxserver/qbittorrent:5.0.0@sha256:1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f': { tagKind: 'exact', rebuilt: { digest: 'sha256:2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e' } },
  'containrrr/watchtower:1.7.1@sha256:5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b': { tagKind: 'exact', newer: { tag: '2.0.0', bump: 'major', digest: 'sha256:6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a' }, rebuilt: { digest: 'sha256:7979797979797979797979797979797979797979797979797979797979797979' } },
  'mazzolino/restic:1.6.0@sha256:3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d': { tagKind: 'exact', newer: { tag: '1.7.0', bump: 'minor', digest: 'sha256:4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c' } },
}

export function demoUpdates(): Record<string, any> {
  const out: Record<string, any> = {}
  seeds.forEach((s, i) => {
    const key = `default|${s.image}`
    const seeded = i === 0 || i === 8 || UNMANAGED_GROUPS.has(s.group) ? 'update' : 'current'
    // a digest pin never "updates"; its version info comes from DEMO_VERSIONS
    const status = s.image.includes('@') ? 'pinned' : demoUpdateState[key] ?? seeded
    const tag = s.image.includes(':') ? s.image.slice(s.image.lastIndexOf(':') + 1) : 'latest'
    out[key] = {
      status,
      localDigest: `sha256:${'ab'.repeat(8)}${i}`,
      remoteDigest: status === 'update' ? `sha256:${'cd'.repeat(8)}${i}` : `sha256:${'ab'.repeat(8)}${i}`,
      checkedAt: Date.now() - 3600_000,
      ...(status === 'update' ? { seenAt: Date.now() - 86_400_000, pendingSince: Date.now() - 86_400_000 } : {}),
      ...(DEMO_VERSIONS[s.image] ?? { tagKind: tagKindOf(tag) }),
    }
  })
  return out
}

/** vaultwarden's stack (the demo's "infra") had its last auto-update rolled back. */
export const demoRolledBack = { default: { 'stack:infra': `sha256:${'cd'.repeat(8)}8` } }

/** A demo version switch: the container now runs the new tag (and is current). */
export function demoSwitchTag(name: string, tag: string, digest?: string) {
  const seed = seeds.find((s) => s.name === name)
  if (!seed) return
  seed.image = withTag(seed.image, tag) + (digest ? `@${digest}` : '')
  demoUpdateState[`default|${seed.image}`] = 'current'
}

export async function demoRunUpdate(image: string, emit: (line: string) => void) {
  for (const line of ['Pulling the new image…', 'Replacing the container…', 'Checking that it works…']) {
    emit(line)
    await new Promise((r) => setTimeout(r, 700))
  }
  demoUpdateState[`default|${image}`] = 'current'
  return {
    steps: [
      { step: 'pull', ok: true, detail: image },
      { step: 'stop + rename old', ok: true },
      { step: 'create + start new', ok: true },
      { step: 'check it works', ok: true, detail: 'healthy' },
      { step: 'remove old', ok: true },
    ],
  }
}

// ---- demo activity feed ----
export function demoActivity() {
  const now = Date.now()
  const H = 3600_000
  return [
    { id: 'default|jellyfin/jellyfin:10.9.6', name: 'jellyfin', host: 'demo', kind: 'update', from: 'jellyfin/jellyfin:10.9.6', to: 'sha256:cdcd', at: now - 0.4 * H },
    { id: 'git|media', name: 'stack media', host: 'demo', kind: 'updated', from: 'git push', to: '', at: now - 2 * H },
    { id: 'auto|demo|stack media', name: 'stack media', host: 'demo', kind: 'updated', from: 'auto-update', to: '', at: now - 5 * H },
    { id: 'demo-12', name: 'restic-backup', kind: 'recovered', from: 'exited', to: 'running', at: now - 9 * H },
    { id: 'demo-12', name: 'restic-backup', kind: 'down', from: 'running', to: 'exited', at: now - 11 * H },
    { id: 'demo-5', name: 'umami-db', kind: 'unhealthy', from: 'healthy', to: 'unhealthy', at: now - 26 * H },
    { id: 'demo-5', name: 'umami-db', kind: 'recovered', from: 'unhealthy', to: 'healthy', at: now - 25.7 * H },
    { id: 'disk:main', name: 'Main disk', host: 'demo', kind: 'disk-low', from: '90%', to: '92% full, 19.0 GiB free', at: now - 1 * H },
    { id: 'cleanup|default', name: 'Cleanup', host: 'demo', kind: 'cleanup', from: '', to: 'removed 3 images (up to 1.4 GiB)', at: now - 4 * H },
    { id: 'cert:demo-blog', name: 'blog.example.com', kind: 'cert-expiring', from: "Let's Encrypt", to: 'expires soon (5 days left)', at: now - 2 * H },
    { id: 'default|qbittorrent', name: 'qbittorrent', kind: 'silence', from: 'alerts on', to: 'snoozed until it recovers', at: now - 3 * H },
  ].sort((a, b) => b.at - a.at)
}

// ---- demo env editor ----
const demoEnvStore = new Map<string, { key: string; value: string | null; secret: boolean }[]>()
export function demoEnv(id: string) {
  if (!demoEnvStore.has(id)) {
    demoEnvStore.set(id, [
      { key: 'TZ', value: 'Europe/Amsterdam', secret: false },
      { key: 'PUID', value: '1000', secret: false },
      { key: 'PGID', value: '1000', secret: false },
      { key: 'DB_PASSWORD', value: null, secret: true },
    ])
  }
  return demoEnvStore.get(id)!
}
export function demoEnvApply(id: string, env: { key: string; value: string | null }[]) {
  const prev = new Map(demoEnv(id).map((e) => [e.key, e]))
  demoEnvStore.set(
    id,
    env.map(({ key, value }) => {
      const secret = /pass|secret|token|key/i.test(key)
      return { key, value: value === null ? (prev.get(key)?.value ?? null) : secret ? null : value, secret }
    }),
  )
  return [
    { step: 'inspect', ok: true },
    { step: 'stop + rename old', ok: true },
    { step: 'create + start new', ok: true },
    { step: 'remove old', ok: true },
  ]
}

// ---- demo proxy admin (in-memory route store seeded from demo domains) ----

import type { AdminRoute, NewRoute, ProxyAdmin } from './proxy-admin/types'

let demoRoutes: AdminRoute[] | null = null
function seedRoutes(): AdminRoute[] {
  if (demoRoutes) return demoRoutes
  demoRoutes = []
  seeds.forEach((s, i) => {
    for (const d of s.domains || []) {
      demoRoutes!.push({
        id: `npm-${i}`,
        domains: [d.domain],
        upstreamHost: s.name,
        upstreamPort: s.ports?.[0] ?? 80,
        ssl: !!d.ssl,
        managed: true,
      })
    }
  })
  return demoRoutes
}

export function demoProxyAdmin(): ProxyAdmin {
  return {
    name: 'Demo proxy',
    capabilities: { create: true, update: true, delete: true },
    async test() {
      return { ok: true, message: 'Demo proxy admin (no real proxy).' }
    },
    async listRoutes() {
      return [...seedRoutes()]
    },
    async createRoute(r: NewRoute) {
      const route: AdminRoute = { ...r, id: `hp-${seedRoutes().length + 1}`, managed: true }
      seedRoutes().push(route)
      return route
    },
    async updateRoute(id: string, r: NewRoute) {
      const list = seedRoutes()
      const idx = list.findIndex((x) => x.id === id)
      if (idx < 0) throw new Error('route not found')
      list[idx] = { ...r, id, managed: true }
      return list[idx]
    },
    async deleteRoute(id: string) {
      demoRoutes = seedRoutes().filter((x) => x.id !== id)
    },
  }
}

// ---- demo stacks (group seeds presented as compose stacks) ----

const demoStackContent = new Map<string, string>()

// Declared in a demo compose file but never started, so the dashboard and stack
// pages can show a "not running" service (what a real stack looks like after a
// failed start, or after `down`).
const DEMO_NOT_CREATED: Record<string, { name: string; image: string }[]> = {
  media: [{ name: 'bazarr', image: 'lscr.io/linuxserver/bazarr:1.4.5' }],
}

function synthCompose(group: string): string {
  const members = [
    ...seeds.filter((s) => s.group === group),
    ...(DEMO_NOT_CREATED[group] ?? []).map((d) => ({ ...d, group, statusText: '' }) as Seed),
  ]
  const svc = (s: Seed) =>
    [
      `  ${s.name}:`,
      `    image: ${s.image}`,
      `    restart: unless-stopped`,
      ...(s.ports?.length ? [`    ports:`, ...s.ports.map((p) => `      - "${s.bind ? `${s.bind}:` : ''}${p}:${p}"`)] : []),
    ].join('\n')
  // the adopted demo stack is owned by another tool, so the "managed by" guard is demoable
  const owner = group === DEMO_EXTERNAL_STACK ? `x-homeport:\n  managed-by: ansible playbook\n  url: https://github.com/example/infra\n\n` : ''
  return `${owner}services:\n${members.map(svc).join('\n')}\n`
}

// One demo stack presents as an external project managed in place (compose root).
const DEMO_EXTERNAL_STACK = 'downloads'

export function demoStackList() {
  const groups = [...new Set(seeds.map((s) => s.group))].filter((g) => g && !UNMANAGED_GROUPS.has(g))
  const stacks = groups.map((g) => {
    const members = seeds.map((s, i) => ({ s, i })).filter(({ s }) => s.group === g)
    const running = members.filter(({ s, i }) => (demoOverrides[`demo-${i}`] || s.state || 'running') === 'running').length
    const missing = (DEMO_NOT_CREATED[g] ?? []).map(({ name, image }) => ({ name, image }))
    const total = members.length + missing.length
    const external = g === DEMO_EXTERNAL_STACK
    return {
      name: g,
      state: running === 0 ? 'stopped' : running === total ? 'running' : 'partial',
      running,
      total,
      missing,
      file: 'compose.yaml',
      source: external ? 'adopted' : 'stacks',
      dir: external ? `/home/demo/docker/${g}` : undefined,
      git: g === 'media' || demoGitStacks.has(g),
      managedBy: ownerOf(demoStackContent.get(g) ?? synthCompose(g))?.by,
      managedByUrl: ownerOf(demoStackContent.get(g) ?? synthCompose(g))?.url,
    }
  })
  return {
    stacks,
    unmanaged: [{ name: 'legacy-app', running: 1, total: 1, workingDir: '/opt/legacy-app' }],
    dir: '/stacks',
    roots: [],
  }
}

export function demoStackRead(name: string) {
  if (UNMANAGED_GROUPS.has(name)) return null
  if (![...new Set(seeds.map((s) => s.group))].includes(name) && !demoStackContent.has(name)) return null
  const external = name === DEMO_EXTERNAL_STACK
  return {
    name,
    file: 'compose.yaml',
    content: demoStackContent.get(name) ?? synthCompose(name),
    source: external ? 'adopted' : 'stacks',
    dir: external ? `/home/demo/docker/${name}` : `/stacks/${name}`,
  }
}

export function demoStackSave(name: string, content: string, _create: boolean) {
  demoStackContent.set(name, content)
  return { ok: true, stack: { name, file: 'compose.yaml', content, source: 'stacks', dir: `/stacks/${name}` } }
}

// Representative "Data & mounts" rows so the discovery view is demoable: a bit of
// editable in-folder config, a named volume, and a read-only host bind. `container`
// is a fake service id the demo container-file editor accepts.
export function demoStackMounts(name: string) {
  const dir = `/stacks/${name}`
  if (name === 'media') {
    return {
      dir,
      mounts: [
        { kind: 'bind-internal', rel: 'config', dest: '/config', rw: true, services: ['jellyfin'], container: 'demo::jellyfin', hostVisible: true },
        // a bind whose host path homeport can't see → routes to the container editor
        { kind: 'bind-internal', rel: 'searxng', dest: '/etc/searxng', rw: true, services: ['jellyfin'], container: 'demo::jellyfin', hostVisible: false },
        { kind: 'volume', name: 'media_cache', anonymous: false, dest: '/cache', rw: true, services: ['jellyfin'], container: 'demo::jellyfin' },
        { kind: 'bind-external', source: '/mnt/media', dest: '/media', rw: false, services: ['jellyfin'], container: 'demo::jellyfin' },
      ],
    }
  }
  return {
    dir,
    mounts: [{ kind: 'volume', name: `${name}-data`, anonymous: false, dest: '/data', rw: true, services: [name], container: `demo::${name}` }],
  }
}

// A tiny fake in-container filesystem so the container file editor is demoable —
// this is exactly the searxng case: config that lives in a named volume, not the
// stack folder. Writes persist for the session so "save" round-trips.
const demoContainerFiles = new Map<string, string>([
  ['settings.yml', 'use_default_settings: true\nsearch:\n  safe_search: 0\n  autocomplete: "duckduckgo"\nserver:\n  secret_key: "change_me"\n  limiter: true\n'],
  ['uwsgi.ini', '[uwsgi]\nworkers = 4\nthreads = 4\n'],
  ['limiter.toml', '[botdetection.ip_limit]\nlink_token = true\n'],
])

export function demoContainerList(_id: string, root: string, rel: string) {
  if (rel) throw createError({ statusCode: 400, statusMessage: 'not a directory' })
  const entries = [...demoContainerFiles.entries()]
    .map(([name, content]) => ({ name, type: 'file' as const, size: content.length, mtime: Date.now() - 3600_000 }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return { root, path: rel, abs: root, entries, truncated: false }
}

export function demoContainerRead(event: any, _id: string, _root: string, rel: string, download: boolean) {
  const content = demoContainerFiles.get(rel)
  if (content === undefined) throw createError({ statusCode: 404, statusMessage: 'no such file' })
  if (download) {
    setHeader(event, 'content-type', 'application/octet-stream')
    setHeader(event, 'content-disposition', `attachment; filename="${rel.split('/').pop()}"`)
    return Buffer.from(content)
  }
  return { path: rel, content }
}

export function demoContainerWrite(_id: string, _root: string, rel: string, content: string) {
  if (!rel) throw createError({ statusCode: 400, statusMessage: 'invalid path' })
  demoContainerFiles.set(rel, content)
  return { ok: true, path: rel }
}

// One demo stack presents as git-backed so the from-git flow is demoable.
const DEMO_GIT_STACK = 'media'

export const demoIsGitStack = (name: string) => name === DEMO_GIT_STACK || demoGitStacks.has(name)

export function demoGitMeta(name: string) {
  if (name !== DEMO_GIT_STACK && !demoGitStacks.has(name)) return { git: false }
  return {
    git: true,
    repo: 'https://github.com/example/media-stack',
    branch: 'main',
    commit: 'a1b2c3d',
    subject: 'Tune jellyfin transcode settings',
    committedAt: '2026-07-01T12:00:00+02:00',
    behind: true,
    remoteCommit: 'e4f5a6b',
    tracked: ['compose.yaml', 'config/settings.yml'],
  }
}

const demoGitStacks = new Set<string>()

// Deploy on push in demo: the media stack has a webhook (whose secret nobody
// knows until "Regenerate" shows a fresh one) and a delivery from two hours ago.
// Deliveries are verified for real and then do nothing.
export function demoGitWebhookSeed(name: string) {
  if (name !== DEMO_GIT_STACK) return { autoSync: { enabled: false, intervalMin: 5 } }
  const now = Date.now()
  return {
    hook: { id: 'demo-Hq3vV9xKp2LmT8wZ', secret: randomBytes(32).toString('hex'), createdAt: now - 9 * DAY },
    autoSync: { enabled: false, intervalMin: 5 },
    lastDelivery: {
      at: now - 2 * 3600_000,
      provider: 'GitHub',
      event: 'push',
      ref: 'refs/heads/main',
      commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      status: 200,
      result: 'deployed' as const,
      message: '',
    },
  }
}

export function demoStackFromGit(name: string, repo: string, ref: string) {
  demoGitStacks.add(name)
  demoStackContent.set(name, synthCompose(name))
  const opId = startOp(`clone ${name}`, async (emit) => {
    const lines = [
      `$ git clone --depth 1 --branch ${ref} ${repo}`,
      `Cloning into '${name}'…`,
      'remote: Enumerating objects: 42, done.',
      'Receiving objects: 100% (42/42), done.',
      `$ docker compose -p ${name} up -d`,
      `✔ Container ${name}-app-1  Started`,
      '✓ done',
    ]
    for (const l of lines) {
      emit(l)
      await new Promise((r) => setTimeout(r, 400))
    }
    return true
  })
  return { ok: true, stack: name, opId }
}

export function demoCatalogInstall(
  app: { name: string; image: string },
  stackName: string,
  content: string,
): { ok: true; stack: string; opId: string } {
  demoStackContent.set(stackName, content)
  const opId = startOp(`install ${stackName}`, async (emit) => {
    const lines = [
      `$ docker compose -p ${stackName} up -d`,
      `Pulling ${app.image}…`,
      '✔ image pulled',
      `✔ Container ${stackName}-app-1  Created`,
      `✔ Container ${stackName}-app-1  Started`,
      '✓ done',
    ]
    for (const l of lines) {
      emit(l)
      await new Promise((r) => setTimeout(r, 450))
    }
    return true
  })
  return { ok: true, stack: stackName, opId }
}

// Canned catalog top-lists + image inspection so the Docker Hub / GitHub tabs
// (and their auto-dockerize flows) work fully offline in demo mode.
export function demoHubTop() {
  return {
    results: [
      { name: 'nginx', description: 'Official build of Nginx.', stars: 20500, pulls: 1e9, official: true },
      { name: 'postgres', description: 'The PostgreSQL object-relational database system.', stars: 14100, pulls: 1e9, official: true },
      { name: 'redis', description: 'The world’s fastest in-memory data store.', stars: 13300, pulls: 1e9, official: true },
      { name: 'jellyfin/jellyfin', description: 'The Free Software Media System.', stars: 1600, pulls: 1e8, official: false },
      { name: 'louislam/uptime-kuma', description: 'A fancy self-hosted monitoring tool.', stars: 1200, pulls: 1e8, official: false },
      { name: 'vaultwarden/server', description: 'Unofficial Bitwarden compatible server.', stars: 1100, pulls: 5e8, official: false },
      { name: 'gitea/gitea', description: 'Gitea: Git with a cup of tea.', stars: 900, pulls: 2e8, official: false },
      { name: 'nextcloud', description: 'A safe home for all your data.', stars: 4200, pulls: 5e8, official: true },
      { name: 'homeassistant/home-assistant', description: 'Open source home automation.', stars: 1900, pulls: 3e8, official: false },
    ],
  }
}

export function demoGithubTop() {
  return {
    results: [
      { name: 'immich-app/immich', description: 'High performance self-hosted photo and video management.', stars: 106000, url: 'https://github.com/immich-app/immich', cloneUrl: 'https://github.com/immich-app/immich.git' },
      { name: 'louislam/uptime-kuma', description: 'A fancy self-hosted monitoring tool.', stars: 88000, url: 'https://github.com/louislam/uptime-kuma', cloneUrl: 'https://github.com/louislam/uptime-kuma.git' },
      { name: 'n8n-io/n8n', description: 'Fair-code workflow automation platform.', stars: 195000, url: 'https://github.com/n8n-io/n8n', cloneUrl: 'https://github.com/n8n-io/n8n.git' },
      { name: 'open-webui/open-webui', description: 'User-friendly AI interface.', stars: 144000, url: 'https://github.com/open-webui/open-webui', cloneUrl: 'https://github.com/open-webui/open-webui.git' },
      { name: 'jellyfin/jellyfin', description: 'The Free Software Media System.', stars: 42000, url: 'https://github.com/jellyfin/jellyfin', cloneUrl: 'https://github.com/jellyfin/jellyfin.git' },
      { name: 'paperless-ngx/paperless-ngx', description: 'Scan, index and archive your physical documents.', stars: 31000, url: 'https://github.com/paperless-ngx/paperless-ngx', cloneUrl: 'https://github.com/paperless-ngx/paperless-ngx.git' },
    ],
  }
}

// Plausible per-image metadata keyed by service name; generic fallback.
const DEMO_IMAGE_META: Record<string, { ports: number[]; volumes: string[] }> = {
  jellyfin: { ports: [8096], volumes: ['/config', '/cache'] },
  nginx: { ports: [80], volumes: [] },
  postgres: { ports: [5432], volumes: ['/var/lib/postgresql/data'] },
  redis: { ports: [6379], volumes: ['/data'] },
  'uptime-kuma': { ports: [3001], volumes: ['/app/data'] },
  nextcloud: { ports: [80], volumes: ['/var/www/html'] },
}

export function demoHubInspect(image: string): { ports: number[]; volumes: string[] } {
  const name = image.split('/').pop()?.split(/[:@]/)[0]?.toLowerCase() || ''
  return DEMO_IMAGE_META[name] ?? { ports: [8080], volumes: ['/config'] }
}

// In-memory restart policies so the start-on-boot row round-trips in demo.
const demoPolicies: Record<string, string> = {}
export function demoRestartPolicy(id: string) {
  return { policy: demoPolicies[id] ?? 'unless-stopped', composeManaged: true }
}
export function demoSetRestartPolicy(id: string, policy: string) {
  demoPolicies[id] = policy
  return { ok: true, policy }
}

// In-memory CPU/memory limits so the resources editor round-trips in demo.
interface DemoResources {
  cpuShares: number
  cpuQuota: number
  cpuPeriod: number
  cpusetCpus: string
  memory: number
  memoryReservation: number
  memorySwap: number
}
const DEMO_RESOURCES_DEFAULT: DemoResources = {
  cpuShares: 0,
  cpuQuota: 0,
  cpuPeriod: 0,
  cpusetCpus: '',
  memory: 0,
  memoryReservation: 0,
  memorySwap: 0,
}
const demoResourcesById: Record<string, DemoResources> = {}
export function demoResources(id: string) {
  const r = demoResourcesById[id] ?? DEMO_RESOURCES_DEFAULT
  return { ...r, composeManaged: true }
}
export function demoSetResources(id: string, patch: Partial<DemoResources>) {
  const current = demoResourcesById[id] ?? { ...DEMO_RESOURCES_DEFAULT }
  demoResourcesById[id] = { ...current, ...patch }
  return { ok: true }
}

export function demoStackDelete(name: string, opts?: { volumes?: boolean; images?: boolean; proxyRoutes?: boolean }): string {
  return startOp(`delete ${name}`, async (emit) => {
    await new Promise((r) => setTimeout(r, 400))
    if (!demoStackContent.has(name)) {
      emit('demo: the built-in demo stacks cannot be deleted — create one first, then delete it')
      return false
    }
    const args = ['down', '--remove-orphans']
    if (opts?.volumes) args.push('--volumes')
    if (opts?.images) args.push('--rmi', 'all')
    emit(`$ docker compose -p ${name} ${args.join(' ')}`)
    await new Promise((r) => setTimeout(r, 500))
    if (opts?.volumes) emit(`✔ Volume ${name}_data  Removed`)
    if (opts?.images) emit(`✔ Image ${name}:latest  Removed`)
    emit(`removed leftover network ${name}_default (172.28.0.0/16)`)
    if (opts?.proxyRoutes) emit(`removed proxy route ${name}.example.com → ${name}:8080`)
    emit(`removed stack directory /stacks/${name}${opts?.volumes ? '' : ' (named volumes kept)'}`)
    demoStackContent.delete(name)
    return true
  })
}

export function demoStackAction(name: string, op: string): string {
  // run a scripted op through the real registry so SSE streaming is identical
  const lines =
    op === 'update'
      ? [`$ git fetch origin main`, 'From https://github.com/example/media-stack', '   a1b2c3d..e4f5a6b  main -> origin/main', '$ git reset --hard FETCH_HEAD', "HEAD is now at e4f5a6b Add hardware transcode profile", `$ docker compose -p ${name} up -d --build --remove-orphans`, `✔ Container ${name}-app-1  Started`, '✓ done']
      : op === 'pull'
      ? [`$ docker compose -p ${name} pull`, 'Pulling images…', '✔ images up to date', `$ docker compose -p ${name} up -d`, `✔ Container ${name}-app-1  Started`, 'Checking that the new containers work: app', '✓ app: healthy', '✓ done']
      : op === 'down'
        ? [`$ docker compose -p ${name} down`, `✔ Container ${name}-app-1  Removed`, '✓ done']
        : [`$ docker compose -p ${name} ${op} -d`, `✔ Container ${name}-app-1  Started`, '✓ done']
  return startOp(`${op} ${name}`, async (emit) => {
    for (const l of lines) {
      emit(l)
      await new Promise((r) => setTimeout(r, 450))
    }
    // flip demo container states for up/down so the dashboard reflects it
    seeds.forEach((s, i) => {
      if (s.group === name) demoOverrides[`demo-${i}`] = op === 'down' ? 'exited' : 'running'
    })
    // a pull/update deploys fresh images — clear the group's update badges
    if (op === 'pull' || op === 'update') {
      for (const s of seeds) if (s.group === name) demoUpdateState[`default|${s.image}`] = 'current'
    }
    return true
  })
}

// In-memory docker network list so the networks page + conflict card round-trip in demo.
const demoRemovedNetworks = new Set<string>()
const demoExtraNetworks: NetworkInfo[] = []
// network name → service id → attached ('on') / detached ('off') override
const demoNetOverrides = new Map<string, Map<string, 'on' | 'off'>>()
export function demoNetworks(): NetworkInfo[] {
  const groups = [...new Set(seeds.map((s) => s.group))].filter((g) => g && g !== 'systemd')
  const projectNets = groups.map((g, gi) => {
    const attached = seeds
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.group === g)
      .map(({ s, i }) => ({ id: `demo-${i}`, name: s.name }))
    return {
      id: `demo-net-${g}`,
      name: `${g}_default`,
      driver: 'bridge',
      builtin: false,
      subnets: [`172.${19 + gi}.0.0/16`],
      containers: attached.length,
      attached,
      project: g,
    }
  })
  // the shared network the reverse proxy (traefik) uses to reach apps by name; umami
  // is left off on purpose so the "proxy can't reach it" warning has a demo case (in a
  // stack that isn't git-backed, so saving the fix to the compose file is demoable)
  const proxyAttached = seeds
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => (s.domains?.length || s.name === 'traefik') && s.name !== 'umami')
    .map(({ s, i }) => ({ id: `demo-${i}`, name: s.name }))
  const bridgeAttached = seeds
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => !s.group)
    .map(({ s, i }) => ({ id: `demo-${i}`, name: s.name }))
  const nets: NetworkInfo[] = [
    { id: 'demo-net-bridge', name: 'bridge', driver: 'bridge', builtin: true, subnets: ['172.17.0.0/16'], containers: bridgeAttached.length, attached: bridgeAttached as { id: string; name: string }[], project: null as string | null },
    { id: 'demo-net-proxy', name: 'proxy', driver: 'bridge', builtin: false, subnets: ['192.168.0.0/20'], containers: proxyAttached.length, attached: proxyAttached, project: null },
    // an unused leftover — the removable kind that causes "Pool overlaps" on reinstalls
    { id: 'demo-net-old', name: 'oldapp_default', driver: 'bridge', builtin: false, subnets: ['172.18.0.0/16'], containers: 0, attached: [], project: 'oldapp' },
    ...projectNets,
    ...demoExtraNetworks,
  ]
  return nets
    .filter((n) => !demoRemovedNetworks.has(n.name))
    .map((n) => {
      const ov = demoNetOverrides.get(n.name)
      if (!ov?.size) return n
      let attached = (n.attached || []).filter((c) => ov.get(c.id) !== 'off')
      for (const [sid, mode] of ov) {
        if (mode === 'on' && !attached.some((c) => c.id === sid)) {
          const idx = Number(sid.replace('demo-', ''))
          attached = [...attached, { id: sid, name: seeds[idx]?.name || sid }]
        }
      }
      return { ...n, attached, containers: attached.length }
    })
}

export function demoNetworkCreate(name: string, subnet: string) {
  if (!safeNetworkName(name)) throw createError({ statusCode: 400, statusMessage: 'invalid network name (letters, digits, . _ -)' })
  if (demoNetworks().some((n) => n.name === name))
    throw createError({ statusCode: 400, statusMessage: `a network named "${name}" already exists` })
  if (subnet) {
    if (!parseCidr(subnet)) throw createError({ statusCode: 400, statusMessage: `"${subnet}" is not a valid CIDR subnet (e.g. 172.30.0.0/16)` })
    const clash = findSubnetConflicts([subnet], demoNetworks())[0]
    if (clash)
      throw createError({ statusCode: 400, statusMessage: `subnet ${subnet} overlaps existing network "${clash.network}" (${clash.subnet})` })
  }
  demoRemovedNetworks.delete(name)
  demoExtraNetworks.push({ id: `demo-net-x-${name}`, name, driver: 'bridge', builtin: false, subnets: subnet ? [subnet] : [], containers: 0, attached: [], project: null })
  return { ok: true }
}

export function demoNetworkConnect(network: string, id: string) {
  if (!demoNetworks().some((n) => n.name === network))
    throw createError({ statusCode: 400, statusMessage: `no network named "${network}"` })
  const ov = demoNetOverrides.get(network) ?? new Map()
  ov.set(id, 'on')
  demoNetOverrides.set(network, ov)
  return { ok: true }
}

export function demoNetworkDisconnect(network: string, id: string) {
  const memberships = demoNetworks().filter((n) => n.attached?.some((c) => c.id === id))
  if (!memberships.some((n) => n.name === network))
    throw createError({ statusCode: 400, statusMessage: `container is not attached to "${network}"` })
  if (memberships.length <= 1)
    throw createError({
      statusCode: 400,
      statusMessage: "that is the container's only network — attach it to another one first (a container with no network is unreachable)",
    })
  const ov = demoNetOverrides.get(network) ?? new Map()
  ov.set(id, 'off')
  demoNetOverrides.set(network, ov)
  return { ok: true }
}
export function demoNetworkRemove(name: string) {
  const net = demoNetworks().find((n) => n.name === name)
  if (!net) throw createError({ statusCode: 400, statusMessage: `no network named "${name}"` })
  if (net.builtin) throw createError({ statusCode: 400, statusMessage: `"${name}" is a built-in docker network` })
  if (net.containers > 0)
    throw createError({ statusCode: 400, statusMessage: `network "${name}" is still used by ${net.containers} containers` })
  demoRemovedNetworks.add(name)
  return { ok: true }
}

// --- demo storage: volumes + images incl. the orphaned-leftovers case ---
const demoRemovedVolumes = new Set<string>()
const demoRemovedImages = new Set<string>()
export function demoStorage() {
  const svcEntry = (i: number) => ({ id: `demo-${i}`, name: seeds[i].name })
  const volumes = [
    { name: 'media_config', driver: 'local', createdAt: Date.now() - 40 * DAY, project: 'media', attached: [svcEntry(0)] },
    { name: 'web_ghost-content', driver: 'local', createdAt: Date.now() - 90 * DAY, project: 'web', attached: [svcEntry(3)] },
    { name: 'infra_vaultwarden-data', driver: 'local', createdAt: Date.now() - 120 * DAY, project: 'infra', attached: [svcEntry(8)] },
    // the pelican case: a deleted stack's data volumes, orphaned but intact
    { name: 'pelican_pelican-data', driver: 'local', createdAt: Date.now() - 200 * DAY, project: 'pelican', attached: [] },
    { name: 'pelican_pelican-logs', driver: 'local', createdAt: Date.now() - 200 * DAY, project: 'pelican', attached: [] },
  ].filter((v) => !demoRemovedVolumes.has(v.name))
  const images = [
    { id: 'sha256:demo-jellyfin', ref: 'jellyfin/jellyfin:10.9.6', dangling: false, size: 780 * 1024 ** 2, createdAt: Date.now() - 30 * DAY, attached: [svcEntry(0)] },
    { id: 'sha256:demo-ghost', ref: 'ghost:5-alpine', dangling: false, size: 420 * 1024 ** 2, createdAt: Date.now() - 60 * DAY, attached: [svcEntry(3)] },
    // leftover image of the deleted stack + a dangling build layer
    { id: 'sha256:demo-pelican', ref: 'ghcr.io/pelican-dev/panel:latest', dangling: false, size: 812 * 1024 ** 2, createdAt: Date.now() - 20 * DAY, attached: [] },
    { id: 'sha256:demo-dangling', ref: '4be2a1c3d5e6', dangling: true, size: 96 * 1024 ** 2, createdAt: Date.now() - 15 * DAY, attached: [] },
  ].filter((i) => !demoRemovedImages.has(i.id))
  const disks = [
    { id: 'main', name: 'Main disk', total: 238 * 1024 ** 3, free: 19 * 1024 ** 3, percent: 92 },
    { id: 'data', name: "homeport's data disk", total: 3.6 * 1024 ** 4, free: 1.5 * 1024 ** 4, percent: 59 },
  ]
  return { volumes, images, disks }
}
export function demoVolumeSizes(): Record<string, number> {
  return {
    media_config: 320 * 1024 ** 2,
    'web_ghost-content': 1.4 * 1024 ** 3,
    'infra_vaultwarden-data': 48 * 1024 ** 2,
    'pelican_pelican-data': 1.2 * 1024 ** 3,
    'pelican_pelican-logs': 220 * 1024 ** 2,
  }
}
export function demoVolumeRemove(name: string) {
  const vol = demoStorage().volumes.find((v) => v.name === name)
  if (!vol) throw createError({ statusCode: 400, statusMessage: `no volume named "${name}"` })
  if (vol.attached.length)
    throw createError({ statusCode: 400, statusMessage: `volume "${name}" is still used by ${vol.attached.map((c) => c.name).join(', ')} — delete those containers first` })
  demoRemovedVolumes.add(name)
  return { ok: true }
}
export function demoImageRemove(id: string) {
  const img = demoStorage().images.find((i) => i.id === id)
  if (!img) throw createError({ statusCode: 400, statusMessage: 'no such image' })
  if (img.attached.length)
    throw createError({ statusCode: 400, statusMessage: `image is still used by ${img.attached.map((c) => c.name).join(', ')} — delete those containers first` })
  demoRemovedImages.add(id)
  return { ok: true }
}

// --- demo file browser: an in-memory tree per stack ---
type DemoNode = { type: 'dir' } | { type: 'file'; content: string }
const demoFileTrees = new Map<string, Map<string, DemoNode>>()
function demoTree(name: string): Map<string, DemoNode> | null {
  if (!demoFileTrees.has(name)) {
    if (!demoStackRead(name)) return null
    const t = new Map<string, DemoNode>()
    t.set('.env', { type: 'file', content: `# environment for ${name}\nTZ=Europe/Amsterdam\nAPI_KEY=change-me\n` })
    t.set('config', { type: 'dir' })
    t.set('config/settings.json', { type: 'file', content: '{\n  "example": true\n}\n' })
    demoFileTrees.set(name, t)
  }
  return demoFileTrees.get(name)!
}
// compose.yaml reads live from the stack store so the editor + browser agree
function demoNode(name: string, rel: string): DemoNode | null {
  if (rel === 'compose.yaml') {
    const s = demoStackRead(name)
    return s ? { type: 'file', content: s.content } : null
  }
  return demoTree(name)?.get(rel) ?? null
}

export function demoFileList(name: string, path: string) {
  const rel = safeRelPath(path)
  const tree = demoTree(name)
  if (rel === null || !tree) throw createError({ statusCode: 404, statusMessage: 'Unknown stack or path' })
  if (rel !== '' && tree.get(rel)?.type !== 'dir') throw createError({ statusCode: 400, statusMessage: 'not a directory' })
  const names = new Set<string>()
  const entries: FileEntry[] = []
  const all: [string, DemoNode][] = [['compose.yaml', demoNode(name, 'compose.yaml')!], ...tree.entries()]
  for (const [p, node] of all) {
    if (rel === '' ? p.includes('/') : !(p.startsWith(rel + '/') && !p.slice(rel.length + 1).includes('/'))) continue
    const base = p.split('/').pop()!
    if (names.has(base)) continue
    names.add(base)
    entries.push({
      name: base,
      type: node.type,
      size: node.type === 'file' ? node.content.length : 0,
      mtime: Date.now() - 3600_000,
    })
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
  return { path: rel, entries }
}

export function demoFileRead(event: any, name: string, path: string, download: boolean) {
  const rel = safeRelPath(path)
  const node = rel !== null ? demoNode(name, rel) : null
  if (!node || node.type !== 'file') throw createError({ statusCode: 404, statusMessage: 'no such file' })
  if (download) {
    setHeader(event, 'content-type', 'application/octet-stream')
    setHeader(event, 'content-disposition', `attachment; filename="${rel!.split('/').pop()}"`)
    return Buffer.from(node.content)
  }
  return { path: rel, content: node.content }
}

export function demoFileWrite(name: string, path: string, content: string) {
  const rel = safeRelPath(path)
  const tree = demoTree(name)
  if (rel === null || rel === '' || !tree) throw createError({ statusCode: 400, statusMessage: 'invalid path' })
  if (rel === 'compose.yaml') demoStackSave(name, content, false)
  else tree.set(rel, { type: 'file', content })
  return { ok: true, path: rel }
}

export function demoFileAction(name: string, action: 'mkdir' | 'delete' | 'rename', path: string, to: string) {
  const rel = safeRelPath(path)
  const tree = demoTree(name)
  if (rel === null || rel === '' || !tree) throw createError({ statusCode: 400, statusMessage: 'invalid path' })
  if (rel === 'compose.yaml')
    throw createError({ statusCode: 400, statusMessage: "this is the stack's compose file — delete the whole stack instead" })
  if (action === 'mkdir') {
    if (demoNode(name, rel)) throw createError({ statusCode: 400, statusMessage: 'already exists' })
    tree.set(rel, { type: 'dir' })
  } else if (action === 'delete') {
    if (!demoNode(name, rel)) throw createError({ statusCode: 400, statusMessage: 'no such file or directory' })
    for (const k of [...tree.keys()]) if (k === rel || k.startsWith(rel + '/')) tree.delete(k)
  } else {
    const dest = safeRelPath(to)
    if (!dest || demoNode(name, dest)) throw createError({ statusCode: 400, statusMessage: 'invalid or existing target' })
    for (const k of [...tree.keys()]) {
      if (k === rel || k.startsWith(rel + '/')) {
        tree.set(dest + k.slice(rel.length), tree.get(k)!)
        tree.delete(k)
      }
    }
  }
  return { ok: true }
}

export function demoFileUpload(name: string, dir: string, files: { filename: string; size: number }[]) {
  const tree = demoTree(name)
  if (!tree) throw createError({ statusCode: 404, statusMessage: 'Unknown stack' })
  const saved: string[] = []
  for (const f of files) {
    const base = f.filename.split('/').pop()!
    const rel = dir ? `${dir}/${base}` : base
    tree.set(rel, { type: 'file', content: `(uploaded ${f.size} bytes in demo mode)\n` })
    saved.push(rel)
  }
  return { ok: true, saved }
}

/** Synthetic log lines so the logs panel works in demo mode. Deterministic per id+seed. */
export function demoLogLines(id: string, count: number, seed?: number): { s: 'stdout' | 'stderr'; t: string; line: string }[] {
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 9973
  const base = seed ?? Date.now() - count * 2000
  const verbs = ['GET', 'POST', 'GET', 'GET', 'HEAD']
  const paths = ['/', '/api/health', '/assets/app.js', '/favicon.ico', '/api/items', '/login']
  const out: { s: 'stdout' | 'stderr'; t: string; line: string }[] = []
  for (let i = 0; i < count; i++) {
    const n = h + i
    const t = new Date(base + i * 2000).toISOString()
    if (n % 11 === 0) {
      out.push({ s: 'stderr', t, line: `[warn] upstream slow: took ${120 + (n % 800)}ms` })
    } else if (n % 17 === 0) {
      out.push({ s: 'stdout', t, line: `[info] health check ok (uptime ${(n % 72) + 1}h)` })
    } else {
      out.push({
        s: 'stdout',
        t,
        line: `10.0.0.${(n % 250) + 1} - "${verbs[n % verbs.length]} ${paths[n % paths.length]} HTTP/1.1" ${n % 23 === 0 ? 404 : 200} ${100 + ((n * 37) % 4000)}`,
      })
    }
  }
  return out
}

export function demoPings(): PingMap {
  const out: PingMap = {}
  // apps the demo proxy can't reach (not on the `proxy` network) answer 502, as they would for real
  const onProxy = new Set((demoNetworks().find((n) => n.name === 'proxy')?.attached ?? []).map((c) => c.id))
  seeds.forEach((s, i) => {
    for (const d of s.domains || []) {
      const url = `${d.ssl ? 'https' : 'http'}://${d.domain}`
      out[url] = !onProxy.has(`demo-${i}`) ? { status: 502, ms: 9 } : i === 7 ? { status: 0, ms: 0 } : i % 5 === 0 ? { status: 502, ms: 140 } : { status: 200, ms: 18 + ((i * 17) % 160) }
    }
  })
  return out
}

const systemdSeeds: { name: string; state: string; statusText: string; desc: string }[] = [
  { name: 'nginx.service', state: 'running', statusText: 'active · running', desc: 'A high performance web server' },
  { name: 'postgresql.service', state: 'running', statusText: 'active · running', desc: 'PostgreSQL database server' },
  { name: 'tailscaled.service', state: 'running', statusText: 'active · running', desc: 'Tailscale node agent' },
  { name: 'fail2ban.service', state: 'failed', statusText: 'failed · failed', desc: 'Ban hosts that cause multiple auth errors' },
  { name: 'certbot.service', state: 'exited', statusText: 'inactive · dead', desc: 'Certbot renewal' },
]

function demoSystemd(): Service[] {
  return systemdSeeds.map((u) => ({
    id: `systemd:${u.name}`,
    kind: 'systemd',
    name: u.name,
    displayName: u.name.replace(/\.service$/, ''),
    image: u.desc,
    state: u.state,
    statusText: u.statusText,
    health: null,
    createdAt: 0,
    ports: [],
    group: 'systemd',
    project: 'systemd',
    icon: null,
    domains: [],
    hidden: false,
    noalert: false,
  }))
}

export function demoServices(): ServicesResponse {
  const hosts = getHosts()
  const multi = hosts.length > 1
  const containers = seeds
    .map((s, i) => {
      const sv = toService(s, i)
      if (multi) sv.host = hosts[i % hosts.length].name
      return sv
    })
    .filter((sv) => !demoRemoved.has(sv.id))
  const services = [...containers, ...(getConfig().systemdEnabled ? demoSystemd() : [])]
  return {
    services,
    unmatched: [{ domains: ['old.example.com'], upstream: '172.17.0.1:9000', ssl: true, source: 'Traefik (API)' }],
    stats: {
      running: services.filter((s) => s.state === 'running').length,
      total: services.length,
      groups: new Set(services.map((s) => s.group)).size,
    },
    domainProvider: 'Demo',
    controlEnabled: getConfig().allowControl,
    remoteIcons: getConfig().remoteIcons,
    hosts: hosts.map((h) => ({ id: h.id, name: h.name, online: true, error: null })),
    generatedAt: Date.now(),
  }
}

// Exposure report in demo mode: the same rules over the demo fleet, with canned
// probe answers (a sign-in portal, an app login, a page that opens for anyone).
export function demoExposure(opts: { probe: boolean; id?: string }) {
  const running = demoServices().services.filter((sv) => sv.kind === 'container' && sv.state === 'running')
  const services = opts.id ? running.filter((sv) => sv.id === opts.id) : running
  const probes: Record<string, DomainProbe> = {}
  if (opts.probe) {
    for (const seed of seeds) if (seed.probe && seed.domains?.[0]) probes[`${seed.domains[0].ssl ? 'https' : 'http'}://${seed.domains[0].domain}`] = seed.probe
  }
  const acks = readAcks()
  const list = sortExposure(services.map((sv) => exposureOf(exposureInput(sv, PROXY_IMAGES.includes(imageRepoOf(sv.image))), probes, acks)))
  return { services: list, summary: exposureSummary(list), probed: opts.probe, pingEnabled: true, at: Date.now() }
}

// Certificates in demo mode: mostly healthy, one critical, one warning and one
// self-signed, so the chips and their tooltips have something to show.
export function demoCerts() {
  const now = Date.now()
  const special: Record<string, { left: number; trusted?: boolean; error?: string; issuer?: string; life?: number }> = {
    'blog.example.com': { left: 5 },
    'qbit.example.com': { left: 11 },
    'portainer.example.com': { left: 300, trusted: false, error: 'DEPTH_ZERO_SELF_SIGNED_CERT', issuer: 'portainer', life: 365 },
  }
  const out: Record<string, { notAfter: number; notBefore: number; issuer?: string; names: string[]; trusted: boolean; error?: string; level: string; left: string; checkedAt: number }> = {}
  seeds.forEach((seed, i) => {
    for (const d of seed.domains ?? []) {
      if (!d.ssl) continue
      const sp = special[d.domain] ?? { left: 40 + ((i * 7) % 35) }
      const notAfter = now + sp.left * CERT_DAY + 3600_000
      const notBefore = notAfter - (sp.life ?? 90) * CERT_DAY
      out[`https://${d.domain}`] = {
        notAfter,
        notBefore,
        issuer: sp.issuer ?? "Let's Encrypt",
        names: [d.domain],
        trusted: sp.trusted ?? true,
        ...(sp.error ? { error: sp.error } : {}),
        level: certLevel({ notBefore, notAfter }, now),
        left: certLeftText({ notAfter }, now),
        checkedAt: now - 2 * 3600_000,
      }
    }
  })
  return out
}
