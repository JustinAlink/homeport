import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exitText, judge, repoAndTag, STABLE_MS, waitBudgetMs, workedBefore, type ContainerState } from '../server/utils/update-guard-core.ts'

const up: ContainerState = { Running: true, ExitCode: 0 }
const exited = (code: number): ContainerState => ({ Running: false, ExitCode: code })
const verdict = (state: ContainerState, o: { restarts?: number; policy?: string; upFor?: number; late?: boolean } = {}) =>
  judge({ state, restarts: o.restarts ?? 0, restartPolicy: o.policy ?? 'unless-stopped' }, o.upFor ?? 0, o.late ?? false).kind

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

test('a slow start is left running: it may be migrating its database', () => {
  assert.equal(verdict({ ...up, Health: { Status: 'starting' } }, { late: true }), 'fine')
})

test('a one-shot job that finished cleanly is fine, a crash is not', () => {
  assert.equal(verdict(exited(0), { policy: 'no' }), 'fine')
  assert.equal(verdict(exited(0), { policy: 'on-failure' }), 'fine')
  assert.equal(verdict(exited(1), { policy: 'no' }), 'bad')
})

test('a crash loop is bad, at once after enough restarts or when time runs out', () => {
  const looping = { Running: true, Restarting: true, ExitCode: 1 }
  assert.equal(verdict(looping, { restarts: 1 }), 'wait')
  assert.equal(verdict(looping, { restarts: 5 }), 'bad')
  assert.equal(verdict(looping, { restarts: 2, late: true }), 'bad')
  // up right now, but it restarted along the way and never stayed up
  assert.equal(verdict(up, { restarts: 2, upFor: 5_000, late: true }), 'bad')
})

test('the reason of a crash loop survives the moment it is up again', () => {
  const c = { state: up, restarts: 5, restartPolicy: 'always' }
  assert.deepEqual(judge({ ...c, lastExit: 'exit code 4' }, 0, false), { kind: 'bad', detail: 'it keeps restarting (exit code 4)' })
  // never seen stopped: no made-up "exit code 0"
  assert.deepEqual(judge(c, 0, false), { kind: 'bad', detail: 'it keeps restarting' })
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
