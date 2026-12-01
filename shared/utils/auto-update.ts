// Which pending updates auto-update may take, shared by the scheduler and the
// Updates page, so the page names the same day the scheduler uses. Pure.

/** When homeport first saw the pending image, and since when any update has been pending. */
export interface Seen {
  seenDigest?: string
  seenAt?: number
  pendingSince?: number
}

const DAY = 86_400_000
// the run comes round once a day, a few minutes earlier or later than last time
const SLACK = 2 * 3_600_000

/**
 * When auto-update may take the pending image. Every new digest restarts the
 * wait, so an image rebuilt daily would never be old enough: after four times
 * the wait it is taken anyway.
 */
export function readyAt(e: Seen, minDays: number, now: number): number {
  if (!minDays) return 0
  const min = minDays * DAY
  return Math.min((e.seenAt ?? now) + min, (e.pendingSince ?? now) + 4 * min) - SLACK
}

/** What an update would install, to recognise one that was rolled back before. */
export const updateSignature = (digests: string[]) => [...new Set(digests)].sort().join(',')

/**
 * Would this update install what was rolled back? Also when other images came in
 * since: only a newer one of those that were rolled back is worth another try.
 */
export const isHeld = (signature: unknown, digests: string[]) =>
  // a container can be called "constructor", which every object has
  typeof signature === 'string' && !!signature && signature.split(',').every((d) => digests.includes(d))
