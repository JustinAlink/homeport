import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exitText, judge, LOOP_MS, repoAndTag, STABLE_MS, waitBudgetMs, workedBefore, type ContainerState } from '../server/utils/update-guard-core.ts'

const started = '2026-12-01T10:00:00Z'
const up: ContainerState = { Running: true, ExitCode: 0, StartedAt: started }
const exited = (code: number, more: ContainerState = {}): ContainerState => ({ Running: false, ExitCode: code, StartedAt: started, ...more })
const restarting = (more: ContainerState = {}): ContainerState => ({ Running: true, Restarting: true, ExitCode: 1, StartedAt: started, ...more })

interface Options {
  restarts?: number
  policy?: string
  maxRetries?: number
  lastExit?: string
  upFor?: number
  elapsed?: number
  late?: boolean
  still?: boolean
}
const full = (state: ContainerState, o: Options = {}) =>
  judge(
    { state, restarts: o.restarts ?? 0, restartPolicy: o.policy ?? 'unless-stopped', maxRetries: o.maxRetries, lastExit: o.lastExit },
    { upForMs: o.upFor ?? 0, elapsedMs: o.elapsed ?? 0, outOfTime: o.late ?? false, stillStopped: o.still ?? false },
  )
const verdict = (state: ContainerState, o: Options = {}) => full(state, o).kind

test('no health check: fine only after staying up', () => {
  assert.equal(verdict(up, { upFor: STABLE_MS - 1 }), 'wait')
  assert.equal(verdict(up, { upFor: STABLE_MS }), 'fine')
  // Docker reports "none" for a disabled check
  assert.equal(verdict({ ...up, Health: { Status: 'none' } }, { upFor: STABLE_MS }), 'fine')
})

test('a health check decides, however long the container is up', () => {
  assert.equal(verdict({ ...up, Health: { Status: 'starting' } }, { upFor: 10 * STABLE_MS }), 'wait')
  assert.equal(verdict({ ...up, Health: { Status: 'healthy' } }), 'fine')
  assert.equal(verdict({ ...up, Health: { Status: 'unhealthy' } }), 'bad')
})

test('"unhealthy" only counts while it is up: Docker says it between restarts too', () => {
  assert.equal(verdict(restarting({ Health: { Status: 'unhealthy' } }), { restarts: 1 }), 'wait')
})

test('a slow start is left running: it may be migrating its database', () => {
  const starting = { ...up, Health: { Status: 'starting' } }
  assert.equal(verdict(starting, { late: true }), 'fine')
  // also after restarts early on, as long as it stays up now
  assert.equal(verdict(starting, { restarts: 1, upFor: 10 * STABLE_MS, late: true }), 'fine')
  assert.equal(verdict(starting, { restarts: 9, upFor: STABLE_MS, elapsed: 2 * LOOP_MS }), 'wait')
})

test('an app that worked before and ended is a failure, also with exit code 0', () => {
  assert.equal(verdict(exited(0), { policy: 'no' }), 'bad')
  assert.equal(verdict(exited(0), { policy: 'on-failure' }), 'bad')
  assert.equal(verdict(exited(1), { policy: 'no' }), 'bad')
})

test('on-failure with its retries used up is final, with retries left it is not', () => {
  assert.equal(verdict(exited(5), { policy: 'on-failure', maxRetries: 3, restarts: 3, still: true }), 'bad')
  assert.equal(verdict(exited(5), { policy: 'on-failure', maxRetries: 3, restarts: 2 }), 'wait')
})

test('stopped although Docker would restart it: someone did that, so it is left alone', () => {
  // one look isn't enough, a crash shows as stopped for a moment too
  assert.equal(verdict(exited(137)), 'wait')
  assert.equal(verdict(exited(137), { still: true }), 'fine')
  assert.equal(verdict(exited(137, { Health: { Status: 'unhealthy' } }), { still: true }), 'fine')
  // Docker could not start it: that is the new version's doing
  assert.equal(verdict(exited(127, { Error: 'exec: no such file' })), 'bad')
})

test('a container that never started is bad, not "stopped meanwhile"', () => {
  assert.equal(verdict({ Running: false, ExitCode: 0, StartedAt: '0001-01-01T00:00:00Z' }, { still: true }), 'bad')
})

test('restarts only count after a minute, as some apps exit until their database is ready', () => {
  assert.equal(verdict(restarting(), { restarts: 5, elapsed: LOOP_MS - 1 }), 'wait')
  assert.equal(verdict(up, { restarts: 8, elapsed: LOOP_MS - 1, upFor: STABLE_MS }), 'fine')
  assert.equal(verdict(restarting(), { restarts: 5, elapsed: LOOP_MS }), 'bad')
  assert.equal(verdict(restarting(), { restarts: 2, late: true }), 'bad')
  // up right now, but it restarted along the way and never stayed up
  assert.equal(verdict(up, { restarts: 2, upFor: 5_000, late: true }), 'bad')
})

test('only what Docker still retries may recover while other containers start', () => {
  const recover = (v: ReturnType<typeof full>) => v.kind === 'bad' && v.mayRecover
  assert.equal(recover(full(restarting(), { restarts: 5, elapsed: LOOP_MS })), true)
  assert.equal(recover(full({ ...up, Health: { Status: 'unhealthy' } })), true)
  assert.equal(recover(full(exited(1), { policy: 'no' })), false)
})

test('the reason of a crash loop survives the moment it is up again', () => {
  const loop = { restarts: 5, elapsed: LOOP_MS }
  assert.deepEqual(full(up, { ...loop, lastExit: 'exit code 4' }), { kind: 'bad', detail: 'it keeps restarting (exit code 4)', mayRecover: true })
  // never seen stopped: no made-up "exit code 0"
  assert.deepEqual(full(up, loop), { kind: 'bad', detail: 'it keeps restarting', mayRecover: true })
})

test('what it was like before decides whether a rollback makes sense', () => {
  assert.equal(workedBefore(up), true)
  assert.equal(workedBefore({ ...up, Health: { Status: 'starting' } }), true)
  assert.equal(workedBefore({ ...up, Health: { Status: 'unhealthy' } }), false)
  assert.equal(workedBefore({ Running: true, Restarting: true }), false)
  assert.equal(workedBefore(exited(0)), false)
})

test('the wait covers Docker\'s own verdict, between two and ten minutes', () => {
  const s = (n: number) => n * 1e9
  assert.equal(waitBudgetMs(null), 120_000)
  assert.equal(waitBudgetMs({ Interval: s(5), Timeout: s(3), Retries: 3 }), 120_000)
  assert.equal(waitBudgetMs({ Interval: s(30), Timeout: s(10), Retries: 5, StartPeriod: s(60) }), 290_000)
  assert.equal(waitBudgetMs({}), 210_000) // Docker's defaults: 30 s, 30 s, 3 tries
  assert.equal(waitBudgetMs({ Interval: s(300), Retries: 10 }), 600_000)
})

test('exit text names out of memory and Docker\'s own error', () => {
  assert.equal(exitText({ ExitCode: 1 }), 'exit code 1')
  assert.equal(exitText({ ExitCode: 137, OOMKilled: true }), 'out of memory, exit code 137')
  assert.equal(exitText({ ExitCode: 137 }), 'exit code 137 (killed)')
  assert.equal(exitText({ ExitCode: 127, Error: 'no such file' }), 'exit code 127: no such file')
})

test('a name is only re-tagged when it can move', () => {
  assert.deepEqual(repoAndTag('nginx'), { repo: 'nginx', tag: 'latest' })
  assert.deepEqual(repoAndTag('localhost:5000/team/app'), { repo: 'localhost:5000/team/app', tag: 'latest' })
  assert.deepEqual(repoAndTag('ghcr.io/a/b:1.2'), { repo: 'ghcr.io/a/b', tag: '1.2' })
  assert.equal(repoAndTag('nginx:1.2@sha256:' + 'a'.repeat(64)), null)
  assert.equal(repoAndTag('sha256:' + 'a'.repeat(64)), null)
  assert.equal(repoAndTag(''), null)
})
