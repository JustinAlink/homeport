// After an update: does the new container work? Pure rules, unit-tested; the
// waiting itself is in update-guard.ts.
//
// Only a definite failure counts (its health check fails, it stopped, it keeps
// restarting), because the answer triggers a rollback. A slow start is not one:
// the app may be migrating its database, and stopping it halfway does more harm
// than a few slow minutes.

import { outsideText } from './outside-text-core.ts'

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

export type Verdict = { kind: 'fine'; detail: string } | { kind: 'wait' } | { kind: 'bad'; detail: string }

export function judge(
  /** lastExit: why it last stopped, as Docker resets the exit code once it runs again */
  c: { state: ContainerState; restarts: number; restartPolicy: string; lastExit?: string },
  /** how long it has been up without a restart, by homeport's own clock (another host's may differ) */
  upForMs: number,
  outOfTime: boolean,
): Verdict {
  const s = c.state
  const health = healthOf(s)
  const up = !!s.Running && !s.Restarting
  const why = up ? c.lastExit : exitText(s)
  const loop = `it keeps restarting${why ? ` (${why})` : ''}`

  if (health === 'unhealthy') return { kind: 'bad', detail: 'its health check fails' }
  if (c.restarts >= MAX_RESTARTS) return { kind: 'bad', detail: loop }
  if (!up && !s.Restarting) {
    const dockerRestartsIt = c.restartPolicy === 'always' || c.restartPolicy === 'unless-stopped' || (c.restartPolicy === 'on-failure' && s.ExitCode !== 0)
    // a job that runs once and exits cleanly has done its work
    if (!dockerRestartsIt) return s.ExitCode === 0 ? { kind: 'fine', detail: 'ran and finished' } : { kind: 'bad', detail: `it stopped (${exitText(s)})` }
  }
  if (up && health === 'healthy') return { kind: 'fine', detail: 'healthy' }
  if (up && !health && upForMs >= STABLE_MS) return { kind: 'fine', detail: `stayed up for ${STABLE_MS / 1000} seconds` }
  if (!outOfTime) return { kind: 'wait' }
  if (up && c.restarts === 0) return { kind: 'fine', detail: 'still starting, left running' }
  return { kind: 'bad', detail: loop }
}

/** An image name split for `docker tag`, or null when it can't be re-tagged (pinned to a digest, or a bare id). */
export function repoAndTag(image: string): { repo: string; tag: string } | null {
  if (!image || image.includes('@') || /^(sha256:)?[0-9a-f]{64}$/.test(image)) return null
  const colon = image.lastIndexOf(':')
  return colon > image.lastIndexOf('/') ? { repo: image.slice(0, colon), tag: image.slice(colon + 1) } : { repo: image, tag: 'latest' }
}
