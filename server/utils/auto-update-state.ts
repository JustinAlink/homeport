import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'

// What auto-update remembers, in <data>/auto-update.json. Apart from
// auto-update.ts because updates by hand (updates.ts, stacks.ts) change it too.

const stateFile = () => join(process.env.HOMEPORT_DATA_DIR || '/data', 'auto-update.json')

interface AutoState {
  lastDay?: string
  /** host id → container name or `stack:<name>` → the update that was rolled back (updateSignature) */
  rolledBack?: Record<string, Record<string, string>>
}

let state: AutoState | null = null // also what counts when the state file isn't writable

export function loadState(): AutoState {
  if (!state) {
    try {
      state = JSON.parse(readFileSync(stateFile(), 'utf8')) as AutoState
    } catch {
      state = {}
    }
  }
  return state
}

export function saveState() {
  try {
    mkdirSync(dirname(stateFile()), { recursive: true })
    writeFileSync(stateFile(), JSON.stringify(loadState()))
  } catch {
    // read-only data dir: the copy in memory still counts until a restart
  }
}

/** Rolled-back updates by host, for the Updates page. */
export const rolledBackUpdates = () => loadState().rolledBack ?? {}

/** Remember (or, after a success, forget) the update that was rolled back, so auto-update doesn't try it again. */
export function holdUpdate(hostId: string, name: string, signature: string | null) {
  const held = rolledBackUpdates()[hostId]?.[name]
  if (signature ? held === signature : !held) return
  const host = ((loadState().rolledBack ??= {})[hostId] ??= {})
  if (signature) host[name] = signature
  else delete host[name]
  saveState()
}
