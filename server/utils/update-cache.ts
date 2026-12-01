import { readFileSync, writeFileSync, mkdirSync, existsSync, accessSync, constants } from 'node:fs'
import { join, dirname } from 'node:path'
import type { UpdateEntry } from './registry-core'

// What the last update checks found, in <data>/updates.json. Apart from updates.ts
// because stack updates (stacks.ts, which updates.ts imports) change it as well.

const file = () => join(process.env.HOMEPORT_DATA_DIR || '/data', 'updates.json')

let cache: Record<string, UpdateEntry> | null = null
let writable: boolean | null = null

function canWrite(): boolean {
  if (writable !== null) return writable
  try {
    let p = dirname(file())
    while (!existsSync(p)) {
      const parent = dirname(p)
      if (parent === p) return (writable = false)
      p = parent
    }
    accessSync(p, constants.W_OK)
    writable = true
  } catch {
    writable = false
  }
  return writable
}

/** The update map, keyed `${hostId}|${image}`. Changes to it are kept with persist(). */
export function load(): Record<string, UpdateEntry> {
  if (cache) return cache
  try {
    cache = JSON.parse(readFileSync(file(), 'utf8'))
  } catch {
    cache = {}
  }
  return cache!
}

export function persist() {
  if (!canWrite()) return
  try {
    mkdirSync(dirname(file()), { recursive: true })
    writeFileSync(file(), JSON.stringify(cache ?? {}))
  } catch {
    // best-effort
  }
}

export const keyOf = (hostId: string, image: string) => `${hostId}|${image}`

/** What an update of this image (as Docker lists it) would install, as last checked. */
export function pendingDigest(hostId: string, image: string): string | undefined {
  const entry = load()[keyOf(hostId, image)]
  return entry?.status === 'update' ? entry.remoteDigest : undefined
}

/**
 * An update was applied: clear its badge now, not at the next daily check. False
 * when the image was never checked. The waiting times go with it, or the next
 * update would count as pending since this one.
 */
export function markUpdated(hostId: string, image: string): boolean {
  const key = keyOf(hostId, image)
  const entry = load()[key]
  if (!entry?.remoteDigest) return false
  load()[key] = { ...entry, status: 'current', localDigest: entry.remoteDigest, checkedAt: Date.now(), seenDigest: undefined, seenAt: undefined, pendingSince: undefined }
  persist()
  return true
}
