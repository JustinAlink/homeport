// How full a disk is. Pure, unit-tested; disk.ts reads the numbers.

export interface DiskInfo {
  id: 'main' | 'data'
  name: string
  total: number
  free: number
  percent: number
}

/** The same sums as `df`: blocks only root may use count as neither used nor free. */
export function diskInfo(id: DiskInfo['id'], name: string, s: { blocks: number; bfree: number; bavail: number; bsize: number }): DiskInfo | null {
  const used = (s.blocks - s.bfree) * s.bsize
  const free = s.bavail * s.bsize
  if (!(used + free > 0)) return null
  return { id, name, total: s.blocks * s.bsize, free, percent: Math.ceil((used / (used + free)) * 100) }
}

/**
 * homeport's data usually sits on the main disk: one entry then. Compared by
 * size and free space, as a container sees the same disk under different types.
 */
export function distinctDisks(disks: (DiskInfo | null)[]): DiskInfo[] {
  const out: DiskInfo[] = []
  for (const d of disks) {
    if (d && !out.some((o) => o.total === d.total && Math.abs(o.free - d.free) < d.total / 1000)) out.push(d)
  }
  return out
}

/**
 * Low on space? Once alerted it must drop 3 points under the limit, so it can't
 * flap around it. In between ("hold") the alert stays, but without reminders, as
 * it is under the limit.
 */
export function diskLevel(percent: number, limit: number, firing: boolean): 'low' | 'hold' | 'ok' {
  if (percent >= limit) return 'low'
  return firing && percent >= limit - 3 ? 'hold' : 'ok'
}
