// After an update: does the new container work? Pure rules, unit-tested; the
// waiting itself is in update-guard.ts.
//
// Only a definite failure counts (its health check fails, it stopped, it keeps
// restarting), because the answer triggers a rollback. A slow start is not one:
// the app may be migrating its database, and stopping it halfway does more harm
// than a few slow minutes.

import { outsideText } from './outside-text-core.ts'
import { parseImageRef } from './registry-core.ts'

/** The parts of Docker's container State these rules read. */
export interface ContainerState {
  Running?: boolean
  Restarting?: boolean
  ExitCode?: number
  OOMKilled?: boolean
  Error?: string
  StartedAt?: string
  Health?: { Status?: string } | null
}

/** Docker's healthcheck settings (durations in nanoseconds, 0 or missing = Docker's default). */
export interface HealthSettings {
  Interval?: number
  Timeout?: number
  StartPeriod?: number
  Retries?: number
}

/** Without a health check, an app that has stayed up this long counts as working. */
export const STABLE_MS = 30_000
const NO_CHECK_BUDGET_MS = 120_000
const MAX_BUDGET_MS = 600_000
const MAX_RESTARTS = 5
/** Restarts don't count against an app before this. */
export const LOOP_MS = 60_000
/** When apps are checked together, how long one that may recover gets after the last other one works. */
export const SETTLE_MS = 60_000

/** How long to wait: as long as Docker itself needs to call it unhealthy, at most ten minutes. */
export function waitBudgetMs(check: HealthSettings | null | undefined): number {
  if (!check) return NO_CHECK_BUDGET_MS
  const ms = (ns: number | undefined, fallback: number) => (ns ? ns / 1e6 : fallback)
  const failing = (ms(check.Interval, 30_000) + ms(check.Timeout, 30_000)) * (check.Retries || 3)
  return Math.min(MAX_BUDGET_MS, Math.max(NO_CHECK_BUDGET_MS, ms(check.StartPeriod, 0) + failing + 30_000))
}

const healthOf = (s: ContainerState) => (s.Health?.Status && s.Health.Status !== 'none' ? s.Health.Status : null)

const EXIT_MEANING: Record<number, string> = { 126: 'not executable', 127: 'command not found', 137: 'killed', 139: 'crashed', 143: 'stopped' }

/** Why a container stopped, in a few words: "out of memory, exit code 137". */
export function exitText(s: ContainerState): string {
  const code = `exit code ${s.ExitCode ?? 'unknown'}`
  if (s.OOMKilled) return `out of memory, ${code}`
  // Docker's error can quote the image or a mount's options, and ends up in alerts
  if (s.Error) return `${code}: ${outsideText([s.Error.replace(/\s+/g, ' ')])}`
  const meaning = EXIT_MEANING[s.ExitCode ?? -1]
  return meaning ? `${code} (${meaning})` : code
}

/** Was it working before the update? If not, there is nothing better to go back to. */
export function workedBefore(s: ContainerState): boolean {
  return !!s.Running && !s.Restarting && healthOf(s) !== 'unhealthy'
}

export type Verdict =
  | { kind: 'fine'; detail: string }
  | { kind: 'wait' }
  /** mayRecover: Docker is still trying, e.g. an app that exits until its database is ready */
  | { kind: 'bad'; detail: string; mayRecover: boolean }

export interface Watched {
  state: ContainerState
  restarts: number
  restartPolicy: string
  /** on-failure's limit, 0 = none */
  maxRetries?: number
  /** why it last stopped, as Docker resets the exit code once it runs again */
  lastExit?: string
}

export interface Timing {
  /** how long it has been up without a restart, by homeport's own clock (another host's may differ) */
  upForMs: number
  /** since the check began */
  elapsedMs: number
  outOfTime: boolean
  /** it was also stopped, and not restarting, at the previous look */
  stillStopped: boolean
}

export function judge(c: Watched, t: Timing): Verdict {
  const s = c.state
  const up = !!s.Running && !s.Restarting
  const stopped = !s.Running && !s.Restarting
  const steady = up && t.upForMs >= STABLE_MS
  const health = healthOf(s)
  const why = up ? c.lastExit : exitText(s)
  const bad = (detail: string, mayRecover = false): Verdict => ({ kind: 'bad', detail, mayRecover })

  if (stopped && s.StartedAt?.startsWith('0001-')) return bad('it never started')
  if (stopped) {
    const gaveUp = c.restartPolicy === 'on-failure' && !!c.maxRetries && c.restarts >= c.maxRetries
    const dockerRestartsIt = c.restartPolicy === 'always' || c.restartPolicy === 'unless-stopped' || (c.restartPolicy === 'on-failure' && s.ExitCode !== 0 && !gaveUp)
    // It worked before the update, so ending is a failure, also with exit code 0:
    // an app that prints its usage and quits does that.
    if (!dockerRestartsIt || s.Error) return bad(`it stopped (${exitText(s)})`)
    // Docker would have restarted it, so someone stopped it (a person, a backup).
    // Two looks, as a crash also shows as stopped for a moment.
    if (t.stillStopped) return { kind: 'fine', detail: 'not checked: it was stopped meanwhile' }
    return { kind: 'wait' }
  }
  if (up && health === 'healthy') return { kind: 'fine', detail: 'healthy' }
  if (steady && !health) return { kind: 'fine', detail: `stayed up for ${STABLE_MS / 1000} seconds` }
  // Only while it is up: Docker also says "unhealthy" between two restarts.
  if (up && health === 'unhealthy') return bad('its health check fails', true)
  // Not at once: an app that needs its database exits until that is ready.
  if (!steady && c.restarts >= MAX_RESTARTS && t.elapsedMs >= LOOP_MS) return bad(`it keeps restarting${why ? ` (${why})` : ''}`, true)
  if (!t.outOfTime) return { kind: 'wait' }
  // One early restart doesn't make a long start a failure: it may be migrating its data.
  if (steady || (up && c.restarts === 0)) return { kind: 'fine', detail: 'still starting, left running' }
  return bad(`it keeps restarting${why ? ` (${why})` : ''}`, true)
}

/** An image name in full, as one name can be written in several ways. */
export function fullName(image: string): string {
  const { registry, repo, tag } = parseImageRef(image)
  return `${registry}/${repo}:${tag}`
}

/** An image name split for `docker tag`, or null when it can't be re-tagged (pinned to a digest, or a bare id). */
export function repoAndTag(image: string): { repo: string; tag: string } | null {
  if (!image || image.includes('@') || /^(sha256:)?[0-9a-f]{64}$/.test(image)) return null
  const colon = image.lastIndexOf(':')
  return colon > image.lastIndexOf('/') ? { repo: image.slice(0, colon), tag: image.slice(colon + 1) } : { repo: image, tag: 'latest' }
}
