import { getOp } from '../../utils/ops'
import { readLines } from '../../utils/ops-core'

// SSE stream of an operation's output: replays buffered lines, follows live ones,
// then sends a final `done` event with the ok flag and closes.
export default defineEventHandler((event) => {
  const id = String(getRouterParam(event, 'id') || '')
  const op = getOp(id)
  if (!op) throw createError({ statusCode: 404, statusMessage: 'Unknown operation' })

  setHeader(event, 'X-Accel-Buffering', 'no') // don't let nginx/NPM buffer the SSE stream
  const stream = createEventStream(event)
  let cursor = 0 // absolute line number: the buffer drops lines from the front

  const flush = () => {
    const { lines, skipped, next } = readLines(op, cursor)
    if (skipped) stream.push(JSON.stringify({ line: `(${skipped} earlier line${skipped === 1 ? '' : 's'} no longer kept)` }))
    for (const line of lines) stream.push(JSON.stringify({ line }))
    cursor = next
  }

  const onLine = () => flush()
  // a health check or a big pull can be silent for minutes, and reverse proxies
  // cut a silent connection after about one
  const heartbeat = setInterval(() => stream.push(JSON.stringify({ ping: true })), 25_000)
  stream.onClosed(() => clearInterval(heartbeat))
  const onDone = () => {
    flush()
    stream.push(JSON.stringify({ done: true, ok: op.ok, result: op.result }))
    op.emitter.off('line', onLine)
    op.emitter.off('done', onDone)
    stream.close() // let the client know it's over instead of holding the SSE open
  }

  flush()
  if (op.done) {
    stream.push(JSON.stringify({ done: true, ok: op.ok, result: op.result }))
    stream.close()
  } else {
    op.emitter.on('line', onLine)
    op.emitter.on('done', onDone)
    stream.onClosed(() => {
      op.emitter.off('line', onLine)
      op.emitter.off('done', onDone)
    })
  }

  return stream.send()
})
