// Pure, dependency-free alerting core: transition detection + a debounce/cooldown
// reducer + template rendering. No fs/Docker imports, so it's unit-testable in isolation.

export type AlertKind =
  | 'down'
  | 'unhealthy'
  | 'recovered'
  | 'update'
  | 'updated'
  | 'domain-down'
  | 'domain-recovered'
  | 'cert-expiring'
  | 'cert-renewed'
  | 'cert-invalid'
  | 'disk-low'
  | 'disk-ok'
  /** a scheduled cleanup's result: logged to Activity, never sent */
  | 'cleanup'
  /** a snooze, pause or resume: logged to Activity, never sent */
  | 'silence'

export interface ServiceState {
  id: string
  name: string
  host?: string
  state: string // running | exited | restarting | …
  health: string | null // healthy | unhealthy | starting | null
  noalert?: boolean
}

export interface Transition {
  id: string
  name: string
  host?: string
  kind: AlertKind
  from: string
  to: string
}

const isDown = (s: ServiceState) => s.state !== 'running' && s.state !== 'restarting'
const isUnhealthy = (s: ServiceState) => s.health === 'unhealthy'
const isBad = (s: ServiceState) => isDown(s) || isUnhealthy(s)

const label = (s: ServiceState) => {
  if (isDown(s)) return s.state
  if (isUnhealthy(s)) return 'unhealthy'
  return s.health || s.state
}

/**
 * Compare two snapshots and emit a transition per service whose good/bad status
 * flipped. New and vanished services emit nothing (avoids deploy noise). Services
 * marked noalert (in either snapshot) are skipped.
 */
export function detectTransitions(prev: ServiceState[], next: ServiceState[]): Transition[] {
  const prevById = new Map(prev.map((s) => [s.id, s]))
  const out: Transition[] = []
  for (const s of next) {
    if (s.noalert) continue
    const p = prevById.get(s.id)
    if (!p || p.noalert) continue // newly appeared (or was excluded) — no event
    const wasBad = isBad(p)
    const nowBad = isBad(s)
    if (!wasBad && nowBad) {
      out.push({ id: s.id, name: s.name, host: s.host, kind: isDown(s) ? 'down' : 'unhealthy', from: label(p), to: label(s) })
    } else if (wasBad && !nowBad) {
      out.push({ id: s.id, name: s.name, host: s.host, kind: 'recovered', from: label(p), to: label(s) })
    } else if (wasBad && nowBad && label(p) !== label(s)) {
      // bad→bad but the nature changed (e.g. unhealthy → exited): re-classify
      out.push({ id: s.id, name: s.name, host: s.host, kind: isDown(s) ? 'down' : 'unhealthy', from: label(p), to: label(s) })
    }
  }
  return out
}

export interface AlertState {
  consecutiveBad: number
  firing: boolean
  firedAt: number
  lastNotifiedAt: number
  /** A down alert went out before a silence reset this state: owed a "recovered" if it comes back. */
  heldOpen?: boolean
  /** Disks: the limit this state goes by. */
  limit?: number
}

export const emptyAlertState = (): AlertState => ({ consecutiveBad: 0, firing: false, firedAt: 0, lastNotifiedAt: 0 })

export interface AlertRuleConfig {
  debounceSamples: number // consecutive bad samples before firing
  cooldownSec: number // min seconds between repeat notifications while still bad
  transitions: { down: boolean; unhealthy: boolean; recovered: boolean }
}

/** Current bad classification for a service ('down' | 'unhealthy' | null when good). */
export function badKind(s: ServiceState): 'down' | 'unhealthy' | null {
  if (isDown(s)) return 'down'
  if (isUnhealthy(s)) return 'unhealthy'
  return null
}

/**
 * Advance one service's alert state for the current tick. Driven by the live
 * bad/good status (so debounce counts up even when nothing "transitions" between
 * ticks) — emits at most one event per call. Pure: `now` is passed in.
 */
export function reduceAlertState(
  state: AlertState,
  kind: 'down' | 'unhealthy' | null,
  cfg: AlertRuleConfig,
  now: number,
): { state: AlertState; emit: AlertKind | null } {
  const next = { ...state }

  // Good now → recovery if we were firing
  if (kind === null) {
    const wasFiring = next.firing
    next.consecutiveBad = 0
    next.firing = false
    next.firedAt = 0
    const emit = wasFiring && cfg.transitions.recovered ? 'recovered' : null
    if (emit) next.lastNotifiedAt = now
    return { state: next, emit }
  }

  // Bad now
  next.consecutiveBad = state.consecutiveBad + 1
  const wanted = kind === 'down' ? cfg.transitions.down : cfg.transitions.unhealthy

  // First crossing of the debounce threshold → fire
  if (!next.firing && next.consecutiveBad >= cfg.debounceSamples) {
    next.firing = true
    next.firedAt = now
    if (wanted) {
      next.lastNotifiedAt = now
      return { state: next, emit: kind }
    }
    return { state: next, emit: null }
  }

  // Still bad & already firing → re-notify only after the cooldown elapses
  if (next.firing && wanted && cfg.cooldownSec > 0 && now - next.lastNotifiedAt >= cfg.cooldownSec * 1000) {
    next.lastNotifiedAt = now
    return { state: next, emit: kind }
  }

  return { state: next, emit: null }
}

/**
 * Per-service labels remembered across ticks so an alert can say what it moved
 * between: `before` is the label a service had before it went bad ("running" in
 * "running → exited"), `during` its latest bad label ("exited" in
 * "recovered (exited → running)").
 */
export interface LabelMemory {
  before: Map<string, string>
  during: Map<string, string>
}

export const emptyLabelMemory = (): LabelMemory => ({ before: new Map(), during: new Map() })

/**
 * The from/to an emitted container alert reports. Call once per service per
 * tick with that tick's transition (if any) and reducer output; it updates
 * `memory` and returns null when nothing was emitted. A recovery reports the
 * label the service recovered FROM: it used to reuse `before`, so a stopped and
 * restarted container announced "recovered (running → running)".
 */
export function eventLabels(
  memory: LabelMemory,
  s: ServiceState,
  tr: Transition | undefined,
  emit: AlertKind | null,
): { from: string; to: string } | null {
  if (tr && (tr.kind === 'down' || tr.kind === 'unhealthy')) memory.before.set(s.id, tr.from)
  const bad = isBad(s)
  if (bad) memory.during.set(s.id, label(s))

  let out: { from: string; to: string } | null = null
  if (emit === 'recovered') {
    // nothing remembered (homeport restarted mid-outage and the first tick it
    // saw was already good): fall back to the generic word
    out = { from: memory.during.get(s.id) || 'down', to: label(s) }
    memory.before.delete(s.id)
  } else if (emit) {
    out = { from: memory.before.get(s.id) || '', to: label(s) }
  }
  if (!bad) memory.during.delete(s.id)
  return out
}

/**
 * The domains worth watching: those of running containers that aren't excluded
 * (a stopped container already alerts on its own, its domain failing too would
 * just repeat that). One entry per URL.
 */
export function domainTargets(
  services: { id: string; name?: string; displayName: string; host?: string; state: string; noalert?: boolean; domains: { domain: string; url: string }[] }[],
): { url: string; domain: string; service: string; host?: string; key: string }[] {
  const out = new Map<string, { url: string; domain: string; service: string; host?: string; key: string }>()
  for (const s of services) {
    if (s.noalert || s.state !== 'running') continue
    // the owning app's stable key, so snoozing the app silences its domains too
    const sep = s.id.indexOf('::')
    const key = `${sep >= 0 ? s.id.slice(0, sep) : 'default'}|${s.name ?? s.displayName}`
    for (const d of s.domains) if (!out.has(d.url)) out.set(d.url, { url: d.url, domain: d.domain, service: s.displayName, host: s.host, key })
  }
  return [...out.values()]
}

/** A domain is down when it answers 5xx or nothing; a 4xx is the app answering (a login wall is fine). */
export const domainDown = (p: { status: number }) => p.status === 0 || p.status >= 500
export const domainLabel = (p: { status: number }) => (p.status === 0 ? 'no answer' : `HTTP ${p.status}`)

/** Render a webhook body template. Placeholders: {{name}} {{kind}} {{host}} {{from}} {{to}} {{id}}. */
export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (k in vars ? vars[k] : ''))
}

/** Host part of a service id ("hostId::cid"); a bare id belongs to the default host. */
const hostOfId = (id: string) => {
  const i = id.indexOf('::')
  return i >= 0 ? id.slice(0, i) : 'default'
}

/**
 * Drop alert state for services that are gone. An unreachable host contributes no
 * services to the snapshot, so its containers looked "gone" too: their state was
 * wiped while it was down and, back online, they counted as brand new, so neither
 * the outage nor anything that failed to come back with it was ever reported. They
 * are kept while their host is offline. host:<id> keys go when the host is removed
 * from the config; domain:<url> and disk:<id> keys belong to their own evaluators
 * (a disk key dropped here would alert again on every tick).
 */
export function pruneServiceStates(state: Record<string, unknown>, liveIds: Set<string>, hostsOnline: Record<string, boolean>): void {
  for (const id of Object.keys(state)) {
    if (id.startsWith('domain:') || id.startsWith('disk:')) continue
    if (id.startsWith('host:')) {
      if (!(id.slice(5) in hostsOnline)) delete state[id]
      continue
    }
    if (liveIds.has(id)) continue
    if (hostsOnline[hostOfId(id)] === false) continue
    delete state[id]
  }
}

/** Ids of the hosts the collector could not reach this tick. */
export const offlineHosts = (hostsOnline: Record<string, boolean>) =>
  new Set(Object.entries(hostsOnline).filter(([, on]) => !on).map(([id]) => id))

/** Whether a service id lives on one of the given hosts. */
export const onHost = (id: string, hosts: Set<string>) => hosts.has(hostOfId(id))
