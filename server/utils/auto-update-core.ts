// Pure planning/scheduling logic for automatic updates — unit-testable in isolation.
//
// Opt-in model: a container is auto-updated when its name or compose project is
// in the configured target list, or it carries the label `hub.autoupdate=true`.
// The label `hub.autoupdate=false` always opts out, even if targeted. homeport's
// own container is always skipped (recreating it would kill the updater — the
// self-update helper exists for that). So is the rest of homeport's own compose
// project: in the standard deployment that holds the docker-socket-proxy
// homeport and compose reach the daemon THROUGH, and recreating it mid-run
// severs that transport (the 2026-08-05 incident; see buildHelperPayload).

import type { UpdateEntry } from './registry-core.ts'
import { isHeld, type Seen } from '../../shared/utils/auto-update.ts'

export interface AutoCandidate {
  id: string
  name: string
  /** the name to pull (a container whose name moved is listed by bare id) */
  image: string
  project: string | null
  labels: Record<string, string>
  /** the pending image */
  digest: string
  /** known long enough (readyAt) */
  ready: boolean
  running: boolean
}

export interface AutoPlan {
  /** Managed stacks to update via `compose pull && up` (covers all their containers). */
  stacks: string[]
  /** Containers to update via direct pull + recreate. */
  directs: AutoCandidate[]
  skipped: { name: string; reason: 'self' | 'self-project' | 'label-optout' | 'too-new' | 'unchecked' | 'rolled-back' | 'stopped' }[]
}

/**
 * When the pending image was first seen. Counted by homeport rather than read
 * from the image, whose build date can be missing or made up. A failed check
 * keeps the times, a new digest restarts them, no pending update clears them.
 */
export function seenTimes(prev: Seen | undefined, entry: Pick<UpdateEntry, 'status' | 'remoteDigest'>, now: number): Seen {
  if (entry.status === 'error') return { seenDigest: prev?.seenDigest, seenAt: prev?.seenAt, pendingSince: prev?.pendingSince }
  if (entry.status !== 'update' || !entry.remoteDigest) return {}
  const same = prev?.seenDigest === entry.remoteDigest
  return { seenDigest: entry.remoteDigest, seenAt: (same ? prev?.seenAt : undefined) ?? now, pendingSince: prev?.pendingSince ?? now }
}

/** The local day, to run something once per day. */
export const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/** Fire once per local day, in the configured hour. */
export function isAutoUpdateDue(nowHour: number, cfgHour: number, lastDay: string | undefined, todayKey: string): boolean {
  return nowHour === cfgHour && lastDay !== todayKey
}

export function planAutoUpdate(opts: {
  candidates: AutoCandidate[] // containers that HAVE an update available
  targets: string[] // stack/project or container names
  managedStacks: string[]
  selfIdPrefix?: string
  /** homeport's own compose project: nothing in it is updated unattended */
  selfProject?: string | null
  /** container name or `stack:<name>` to the signature of the update that was rolled back */
  rolledBack?: Record<string, string>
  /** projects with an image whose last check failed: a stack's pull takes that one too, however new it is */
  unchecked?: Set<string>
  /** projects with nothing running: "up" would start them */
  stoppedProjects?: Set<string>
}): AutoPlan {
  const targets = new Set(opts.targets.map((t) => t.trim()).filter(Boolean))
  const plan: AutoPlan = { stacks: [], directs: [], skipped: [] }
  const stackSet = new Set<string>()

  for (const c of opts.candidates) {
    const label = (c.labels['hub.autoupdate'] || '').toLowerCase()
    if (label === 'false') {
      plan.skipped.push({ name: c.name, reason: 'label-optout' })
      continue
    }
    const opted = label === 'true' || targets.has(c.name) || (c.project !== null && targets.has(c.project))
    if (!opted) continue
    if (opts.selfIdPrefix && c.id.startsWith(opts.selfIdPrefix)) {
      plan.skipped.push({ name: c.name, reason: 'self' })
      continue
    }
    if (opts.selfProject && c.project === opts.selfProject) {
      plan.skipped.push({ name: c.name, reason: 'self-project' })
      continue
    }
    if (c.project && opts.managedStacks.includes(c.project)) stackSet.add(c.project)
    else if (!c.running) plan.skipped.push({ name: c.name, reason: 'stopped' })
    else if (!c.ready) plan.skipped.push({ name: c.name, reason: 'too-new' })
    else if (isHeld(opts.rolledBack?.[c.name], [c.digest])) plan.skipped.push({ name: c.name, reason: 'rolled-back' })
    else plan.directs.push(c)
  }

  // A stack's pull takes every pending image in it, so all of them must be ready
  // (the ones that didn't opt in too).
  for (const stack of [...stackSet].sort()) {
    const pending = opts.candidates.filter((c) => c.project === stack)
    if (opts.stoppedProjects?.has(stack)) plan.skipped.push({ name: `stack ${stack}`, reason: 'stopped' })
    else if (pending.some((c) => !c.ready)) plan.skipped.push({ name: `stack ${stack}`, reason: 'too-new' })
    else if (opts.unchecked?.has(stack)) plan.skipped.push({ name: `stack ${stack}`, reason: 'unchecked' })
    else if (isHeld(opts.rolledBack?.[`stack:${stack}`], pending.map((c) => c.digest))) plan.skipped.push({ name: `stack ${stack}`, reason: 'rolled-back' })
    else plan.stacks.push(stack)
  }
  return plan
}
