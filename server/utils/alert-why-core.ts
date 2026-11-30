import { exitText, type ContainerState } from './update-guard-core.ts'

// Why a container went down or unhealthy, for its alert. Pure, unit-tested.

export interface FailedState extends ContainerState {
  Health?: { Status?: string; FailingStreak?: number; Log?: { Output?: string }[] | null } | null
}

/** Docker's own explanation, or undefined when it has none (already running again, never started). */
export function failureWhy(s: FailedState, kind: 'down' | 'unhealthy'): string | undefined {
  if (kind === 'unhealthy') {
    const n = s.Health?.FailingStreak
    return n ? `its health check failed ${n} time${n === 1 ? '' : 's'} in a row` : undefined
  }
  // Docker's zero time: created but never started, so there is no exit to explain
  return s.Running || s.StartedAt?.startsWith('0001-') ? undefined : exitText(s)
}
