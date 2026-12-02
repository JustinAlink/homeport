// Pure builder for recreating a container from its inspect data with a fresh image
// (watchtower-style update). No Docker imports — fixture-unit-tested.

import { posix } from 'node:path'

export interface CreatePlan {
  name: string
  config: Record<string, any>
  /** Networks beyond the first — must be connected after create (API limit). */
  extraNetworks: Record<string, any>
}

/**
 * Map a full `docker inspect` payload onto a /containers/create payload that
 * preserves the container's configuration. The HostConfig is carried over as-is
 * (binds, ports, restart policy, resources…); network endpoints keep their
 * aliases minus the auto-generated short-id one.
 */
export function buildCreatePayload(
  inspect: any,
  image: string,
  overrides?: { env?: string[]; oldImageConfig?: Record<string, any>; podman?: boolean },
): CreatePlan {
  const name = String(inspect?.Name || '').replace(/^\//, '')
  if (!name) throw new Error('inspect data has no container name')

  const shortId = String(inspect?.Id || '').slice(0, 12)
  const cfg = overrides?.oldImageConfig
    ? stripImageDefaults(inspect?.Config || {}, overrides.oldImageConfig)
    : { ...(inspect?.Config || {}) }
  if (overrides?.env) cfg.Env = overrides.env

  const endpoints: Record<string, any> = {}
  const networks = inspect?.NetworkSettings?.Networks || {}
  for (const [net, ep] of Object.entries<any>(networks)) {
    const aliases = (ep?.Aliases || []).filter((a: string) => a !== shortId)
    endpoints[net] = {
      ...(aliases.length ? { Aliases: aliases } : {}),
      ...(ep?.IPAMConfig ? { IPAMConfig: ep.IPAMConfig } : {}),
    }
  }

  // The default hostname is the container's short id — recreating with the OLD
  // id as hostname would be wrong. Keep it only if the user pinned a custom one.
  if (cfg.Hostname === shortId) delete cfg.Hostname

  const config: Record<string, any> = {
    ...cfg,
    Image: image,
    HostConfig: withSameVolumes(inspect),
  }
  // Podman shows "not set" as 0, which its runtime refuses on cgroup v2: every update failed.
  // shortcut: a 0 set on purpose (cgroup v1 only) is dropped too, fine while nobody runs Podman on v1
  if (overrides?.podman && config.HostConfig.MemorySwappiness === 0) delete config.HostConfig.MemorySwappiness

  const netNames = Object.keys(endpoints)
  const extraNetworks: Record<string, any> = {}
  if (netNames.length) {
    // /containers/create accepts ONE network in NetworkingConfig; the rest are
    // connected after create.
    config.NetworkingConfig = { EndpointsConfig: { [netNames[0]]: endpoints[netNames[0]] } }
    for (const n of netNames.slice(1)) extraNetworks[n] = endpoints[n]
  }

  return { name, config, extraNetworks }
}

const cleanPath = (p: string) => posix.join('/', p).replace(/(.)\/$/, '$1')

/**
 * The HostConfig, plus the volumes that have no name of their own (an image's
 * VOLUME, `-v /data`, `--mount` without a source). Only the container knows
 * those: a new one would get new, empty volumes, and the app would have lost its
 * data. Compose carries them over too.
 */
function withSameVolumes(inspect: any): Record<string, any> {
  const host = { ...(inspect?.HostConfig || {}) }
  const volumes = new Map<string, any>(
    (inspect?.Mounts || []).filter((m: any) => m.Type === 'volume' && m.Name).map((m: any) => [cleanPath(m.Destination), m]),
  )
  // Docker refuses two mounts on one path
  for (const path of Object.keys(host.Tmpfs || {})) volumes.delete(cleanPath(path))
  const binds: string[] = (host.Binds || []).map(String)
  for (const bind of binds) if (bind.includes(':')) volumes.delete(cleanPath(bind.split(':')[1]!))
  // just a path is an unnamed volume too
  const unnamed = binds.filter((b) => !b.includes(':') && volumes.has(cleanPath(b)))
  if (unnamed.length) host.Binds = binds.filter((b) => !unnamed.includes(b))
  const mounts = (host.Mounts || []).map((m: any) => {
    const target = cleanPath(m.Target || '')
    const volume = volumes.get(target)
    volumes.delete(target)
    return volume && m.Type === 'volume' && !m.Source ? { ...m, Source: volume.Name } : m
  })
  for (const [Target, v] of volumes) mounts.push({ Type: 'volume', Source: v.Name, Target, ...(v.RW === false ? { ReadOnly: true } : {}) })
  if (mounts.length) host.Mounts = mounts
  return host
}

// key order differs between Docker, Podman and Podman's own API
const sorted = (v: unknown): unknown =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a ?? null)) === JSON.stringify(sorted(b ?? null))

/**
 * A container's inspect Config mixes what the user set with what its IMAGE set
 * (ENV like PATH or PG_MAJOR, CMD, labels, exposed ports). Copied wholesale onto a
 * newer image, the old image's values would override the new one's: postgres 17
 * started with postgres 16's PATH. So everything still equal to the old image's
 * default is dropped and the new image supplies its own; values the user changed
 * are kept. (Watchtower does the same.)
 */
export function stripImageDefaults(config: Record<string, any>, imageConfig: Record<string, any>): Record<string, any> {
  const out = { ...config }
  const imageEnv = new Set<string>(imageConfig?.Env || [])
  if (Array.isArray(out.Env)) out.Env = out.Env.filter((e: string) => !imageEnv.has(e))
  if (out.Labels && imageConfig?.Labels) {
    out.Labels = Object.fromEntries(Object.entries(out.Labels).filter(([k, v]) => imageConfig.Labels[k] !== v))
  }
  for (const k of ['ExposedPorts', 'Volumes'] as const) {
    if (out[k] && imageConfig?.[k]) {
      out[k] = Object.fromEntries(Object.entries(out[k]).filter(([p]) => !(p in imageConfig[k])))
    }
  }
  for (const k of ['Cmd', 'Entrypoint', 'WorkingDir', 'User', 'Healthcheck', 'StopSignal', 'Shell'] as const) {
    if (k in out && same(out[k], imageConfig?.[k])) delete out[k]
  }
  return out
}

/** Steps of an apply, for loud progress reporting. */
export interface ApplyStep {
  step: string
  ok: boolean
  detail?: string
}

/**
 * Why a container can't be swapped for a new one (stop, rename, create, and
 * back when that fails), or null. `others` is every container on its host.
 */
export function swapBlocker(
  inspect: { Id: string; Name?: string; HostConfig?: { AutoRemove?: boolean; NetworkMode?: string; VolumesFrom?: string[] | null } },
  others: { Id: string; Names?: string[]; HostConfig?: { NetworkMode?: string } }[],
): string | null {
  const name = String(inspect.Name || '').replace(/^\//, '')
  if (inspect.HostConfig?.AutoRemove) return 'Docker deletes it, with its unnamed volumes, as soon as it stops (it was started with --rm)'
  if (inspect.HostConfig?.NetworkMode?.startsWith('container:')) return "it uses another container's network"
  // its mounts can be just one folder of the other's volume, which inspect doesn't tell
  if (inspect.HostConfig?.VolumesFrom?.length) return 'it uses the volumes of another container (--volumes-from)'
  if (others.some((c) => !c.HostConfig)) return "homeport can't see which containers share its network" // Podman's list: see listForSwap
  const users = others.filter((c) => {
    const [kind, target = ''] = (c.HostConfig?.NetworkMode ?? '').split(':')
    return kind === 'container' && target && (target === name || inspect.Id.startsWith(target))
  })
  if (users.length) return `its network is also used by ${users.map((c) => (c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, '')).join(', ')}, which would lose it`
  return null
}

/**
 * Is this the socket proxy homeport reaches Docker through (`apiHost`)? Once it
 * stops, homeport can neither finish a swap nor undo it. In a container, homeport
 * only knows the names on its own networks: another app can have a proxy of the
 * same name on another one.
 * shortcut: one reached through a published port isn't recognised.
 */
export function isDockerProxy(inspect: any, apiHost: string, ownNetworks?: Record<string, unknown>): boolean {
  const name = String(inspect?.Name || '').replace(/^\//, '')
  return Object.entries<any>(inspect?.NetworkSettings?.Networks || {})
    .filter(([network]) => !ownNetworks || network in ownNetworks)
    .some(([, n]) => [name, n?.IPAddress, ...(n?.Aliases || []), ...(n?.DNSNames || [])].includes(apiHost))
}
