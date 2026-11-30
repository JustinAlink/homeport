import { EventEmitter } from 'node:events'
import { log } from './log'
import { pushLine, type LineBuffer } from './ops-core'

// Tiny in-memory registry for long-running server operations (compose up/pull,
// image updates). POST endpoints start an op and return its id; the client then
// streams the buffered + live output over SSE (/api/ops/[id]). Single process —
// fits homeport's node-server model. Finished ops are kept briefly for late readers.

export interface Op extends LineBuffer {
  id: string
  title: string
  done: boolean
  ok: boolean | null
  /** Last failure message (survives even after the line buffer is trimmed). */
  error?: string
  /** What the operation returned besides ok, sent with the final event. */
  result?: unknown
  startedAt: number
  finishedAt: number
  emitter: EventEmitter
}

const ops = new Map<string, Op>()
const KEEP_DONE_MS = 10 * 60 * 1000
let counter = 0

function prune() {
  const now = Date.now()
  for (const [id, op] of ops) {
    // keep finished ops around briefly for late readers — measured from FINISH,
    // so a slow op is never evicted while it (or a fresh result) is still wanted.
    if (op.done && now - op.finishedAt > KEEP_DONE_MS) ops.delete(id)
  }
}

/** Start an operation; `run` reports progress via emit() and resolves ok/fail, or both with a result. */
export function startOp(title: string, run: (emit: (line: string) => void) => Promise<boolean | { ok: boolean; result: unknown }>): string {
  prune()
  const id = `op${++counter}-${Date.now().toString(36)}`
  const op: Op = { id, title, lines: [], trimmed: 0, done: false, ok: null, startedAt: Date.now(), finishedAt: 0, emitter: new EventEmitter() }
  op.emitter.setMaxListeners(20)
  ops.set(id, op)

  const emit = (line: string) => {
    pushLine(op, line)
    op.emitter.emit('line', line)
  }

  run(emit)
    .then((r) => {
      const ok = typeof r === 'boolean' ? r : r.ok
      if (typeof r !== 'boolean') op.result = r.result
      op.ok = ok
      if (!ok) op.error = op.lines.at(-1) || 'operation failed'
    })
    .catch((e) => {
      // Match the in-band ✗ convention the client styles as failure (was `error:`).
      const msg = e?.message || String(e)
      emit(`✗ ${msg}`)
      op.ok = false
      op.error = msg
      // The op buffer is pruned after 10 min — a durable log line survives for forensics.
      log.error('ops', `"${title}" threw`, e)
    })
    .finally(() => {
      op.done = true
      op.finishedAt = Date.now()
      op.emitter.emit('done')
    })

  return id
}

/** Recent operations (running + briefly-kept finished), newest first — for the activity view. */
export function listOps(): { id: string; title: string; done: boolean; ok: boolean | null; error?: string; startedAt: number; finishedAt: number }[] {
  prune()
  return [...ops.values()]
    .map(({ id, title, done, ok, error, startedAt, finishedAt }) => ({ id, title, done, ok, error, startedAt, finishedAt }))
    .sort((a, b) => b.startedAt - a.startedAt)
}

export function getOp(id: string): Op | undefined {
  return ops.get(id)
}
