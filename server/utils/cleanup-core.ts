// Scheduled cleanup: which images may go. Pure, unit-tested.

const DAY = 86_400_000
export const KEEP_DAYS = 7

/**
 * Images without a name that no container has used for a week. Docker's own
 * prune goes by the date an image was BUILT, so it would remove the version an
 * update replaced a minute ago if that was old: the one to go back to. `seen`
 * holds since when each image has been unused; a use or a name restarts it.
 */
export function planCleanup<T extends { id: string; dangling: boolean; attached: unknown[] }>(
  images: T[],
  seen: Record<string, number>,
  now: number,
): { seen: Record<string, number>; remove: T[] } {
  const unused = images.filter((i) => i.dangling && !i.attached.length)
  const next = Object.fromEntries(unused.map((i) => [i.id, Math.min(seen[i.id] ?? now, now)]))
  return { seen: next, remove: unused.filter((i) => now - next[i.id]! >= KEEP_DAYS * DAY) }
}
