import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAutoUpdateDue, planAutoUpdate, seenTimes, type AutoCandidate } from '../server/utils/auto-update-core.ts'
import { isHeld, readyAt, updateSignature } from '../shared/utils/auto-update.ts'

const c = (over: Partial<AutoCandidate>): AutoCandidate => ({
  id: 'abcdef123456',
  name: 'app',
  image: 'nginx:alpine',
  project: null,
  labels: {},
  digest: 'sha256:new',
  ready: true,
  running: true,
  ...over,
})

test('due: fires only in the configured hour, once per day', () => {
  assert.equal(isAutoUpdateDue(4, 4, undefined, '2026-07-05'), true)
  assert.equal(isAutoUpdateDue(4, 4, '2026-07-04', '2026-07-05'), true)
  assert.equal(isAutoUpdateDue(4, 4, '2026-07-05', '2026-07-05'), false) // already ran today
  assert.equal(isAutoUpdateDue(5, 4, undefined, '2026-07-05'), false) // wrong hour
})

test('plan: nothing opted in → empty plan', () => {
  const p = planAutoUpdate({ candidates: [c({})], targets: [], managedStacks: [] })
  assert.deepEqual(p, { stacks: [], directs: [], skipped: [] })
})

test('plan: container-name and project-name targets opt in', () => {
  const p = planAutoUpdate({
    candidates: [c({ name: 'web' }), c({ name: 'db', project: 'blog' })],
    targets: ['web', 'blog'],
    managedStacks: [],
  })
  assert.deepEqual(p.directs.map((d) => d.name), ['web', 'db'])
})

test('plan: managed-stack members roll up into one stack pull', () => {
  const p = planAutoUpdate({
    candidates: [c({ name: 'app', project: 'media' }), c({ name: 'db', project: 'media' })],
    targets: ['media'],
    managedStacks: ['media'],
  })
  assert.deepEqual(p.stacks, ['media'])
  assert.equal(p.directs.length, 0)
})

test('plan: unmanaged project members update directly', () => {
  const p = planAutoUpdate({
    candidates: [c({ name: 'app', project: 'legacy' })],
    targets: ['legacy'],
    managedStacks: ['media'],
  })
  assert.deepEqual(p.stacks, [])
  assert.equal(p.directs[0].name, 'app')
})

test('plan: hub.autoupdate=true opts in without a target', () => {
  const p = planAutoUpdate({
    candidates: [c({ labels: { 'hub.autoupdate': 'true' } })],
    targets: [],
    managedStacks: [],
  })
  assert.equal(p.directs.length, 1)
})

test('plan: hub.autoupdate=false wins over an explicit target', () => {
  const p = planAutoUpdate({
    candidates: [c({ name: 'web', labels: { 'hub.autoupdate': 'false' } })],
    targets: ['web'],
    managedStacks: [],
  })
  assert.equal(p.directs.length, 0)
  assert.deepEqual(p.skipped, [{ name: 'web', reason: 'label-optout' }])
})

test('plan: homeport itself is skipped even when opted in', () => {
  const p = planAutoUpdate({
    candidates: [c({ name: 'homeport', id: 'deadbeef1234full' })],
    targets: ['homeport'],
    managedStacks: [],
    selfIdPrefix: 'deadbeef1234',
  })
  assert.equal(p.directs.length, 0)
  assert.deepEqual(p.skipped, [{ name: 'homeport', reason: 'self' }])
})

// The rest of homeport's own project (the docker-socket-proxy in the standard
// deployment) must not be recreated unattended: compose and the swap both talk
// to the daemon THROUGH it, so recreating it cuts homeport off mid-run.
test('plan: siblings in homeport\'s own project are skipped, managed or not', () => {
  const proxy = c({ id: 'aaaaaaaaaaaa1', name: 'docker-socket-proxy', project: 'homeport', labels: { 'hub.autoupdate': 'true' } })
  const other = c({ id: 'bbbbbbbbbbbb1', name: 'jellyfin', project: 'media' })
  const managed = planAutoUpdate({
    candidates: [proxy, other],
    targets: ['media'],
    managedStacks: ['homeport', 'media'],
    selfIdPrefix: 'deadbeef1234',
    selfProject: 'homeport',
  })
  assert.deepEqual(managed.stacks, ['media'])
  assert.deepEqual(managed.skipped, [{ name: 'docker-socket-proxy', reason: 'self-project' }])
  const unmanaged = planAutoUpdate({ candidates: [proxy], targets: [], managedStacks: [], selfProject: 'homeport' })
  assert.equal(unmanaged.directs.length, 0)
  assert.deepEqual(unmanaged.skipped, [{ name: 'docker-socket-proxy', reason: 'self-project' }])
})

test('plan: a new image waits, and a stack waits for every pending image in it', () => {
  const p = planAutoUpdate({
    candidates: [
      c({ name: 'web', ready: false }),
      c({ name: 'app', project: 'media' }),
      // not opted in itself, but the stack's pull would take it too
      c({ name: 'db', project: 'media', ready: false, labels: { 'hub.autoupdate': 'false' } }),
      c({ name: 'blog', project: 'blog' }),
    ],
    targets: ['web', 'app', 'blog'],
    managedStacks: ['media', 'blog'],
  })
  assert.deepEqual(p.directs, [])
  assert.deepEqual(p.stacks, ['blog'])
  assert.deepEqual(p.skipped, [
    { name: 'web', reason: 'too-new' },
    { name: 'db', reason: 'label-optout' },
    { name: 'stack media', reason: 'too-new' },
  ])
})

test('plan: a stack with an image that could not be checked waits (its pull would take that one too)', () => {
  const candidates = [c({ name: 'app', project: 'media' }), c({ name: 'blog', project: 'blog' }), c({ name: 'solo', project: 'other' })]
  const p = planAutoUpdate({ candidates, targets: ['media', 'blog', 'other'], managedStacks: ['media', 'blog'], unchecked: new Set(['media', 'other']) })
  assert.deepEqual(p.stacks, ['blog'])
  assert.deepEqual(p.skipped, [{ name: 'stack media', reason: 'unchecked' }])
  assert.deepEqual(p.directs.map((d) => d.name), ['solo']) // updated on its own: nothing else comes along
})

test('plan: nothing that is stopped is updated, as that would start it', () => {
  const p = planAutoUpdate({
    // the first is what an update leaves behind when homeport restarts halfway: the
    // previous version, with the labels that opted it in
    candidates: [
      c({ name: 'db-old-1764590000000', running: false, labels: { 'hub.autoupdate': 'true' } }),
      c({ name: 'x', project: 'off', running: false }),
      c({ name: 'job', project: 'blog', running: false }),
    ],
    targets: ['off', 'blog'],
    managedStacks: ['off', 'blog'],
    stoppedProjects: new Set(['off']),
  })
  assert.deepEqual([p.stacks, p.directs], [['blog'], []]) // a finished job doesn't make its stack stopped
  assert.deepEqual(p.skipped, [{ name: 'db-old-1764590000000', reason: 'stopped' }, { name: 'stack off', reason: 'stopped' }])
})

test('plan: a rolled-back update is skipped until any newer image', () => {
  const opts = { targets: ['web', 'media'], managedStacks: ['media'], rolledBack: { web: 'sha256:bad', 'stack:media': 'sha256:a,sha256:b' } }
  const held = planAutoUpdate({
    ...opts,
    candidates: [c({ name: 'web', digest: 'sha256:bad' }), c({ name: 'x', project: 'media', digest: 'sha256:b' }), c({ name: 'y', project: 'media', digest: 'sha256:a' })],
  })
  assert.deepEqual([held.stacks, held.directs, held.skipped.map((s) => s.reason)], [[], [], ['rolled-back', 'rolled-back']])
  const newer = planAutoUpdate({
    ...opts,
    candidates: [c({ name: 'web', digest: 'sha256:fixed' }), c({ name: 'x', project: 'media', digest: 'sha256:fixed' }), c({ name: 'y', project: 'media', digest: 'sha256:a' })],
  })
  assert.deepEqual([newer.stacks, newer.directs.map((d) => d.name)], [['media'], ['web']])
})

test('held: also when other images came in since, until one of the rolled-back ones is newer', () => {
  const rolledBack = updateSignature(['sha256:a', 'sha256:b'])
  assert.equal(isHeld(rolledBack, ['sha256:b', 'sha256:a']), true)
  assert.equal(isHeld(rolledBack, ['sha256:a', 'sha256:b', 'sha256:other']), true)
  assert.equal(isHeld(rolledBack, ['sha256:a2', 'sha256:b']), false)
  assert.equal(isHeld(undefined, ['sha256:a']), false)
  assert.equal(isHeld('', []), false)
  const none: Record<string, string> = {}
  assert.equal(isHeld(none['constructor'], ['sha256:a']), false) // a container of that name ended the day's run
})

test('signature: order and repeats do not matter', () => {
  assert.equal(updateSignature(['b', 'a', 'b']), updateSignature(['a', 'b']))
})

const DAY = 86_400_000

test('seen times: kept across checks and errors, restarted by a new digest, cleared when current', () => {
  const first = seenTimes(undefined, { status: 'update', remoteDigest: 'sha256:1' }, 1000)
  assert.deepEqual(first, { seenDigest: 'sha256:1', seenAt: 1000, pendingSince: 1000 })
  assert.deepEqual(seenTimes(first, { status: 'update', remoteDigest: 'sha256:1' }, 2000), first)
  const failed = seenTimes(first, { status: 'error' }, 3000)
  assert.deepEqual(failed, first)
  assert.deepEqual(seenTimes(failed, { status: 'update', remoteDigest: 'sha256:2' }, 4000), { seenDigest: 'sha256:2', seenAt: 4000, pendingSince: 1000 })
  assert.deepEqual(seenTimes(first, { status: 'current', remoteDigest: 'sha256:1' }, 5000), {})
})

test('ready: after the wait, with room for a daily run that comes a little early', () => {
  const e = { seenAt: 0, pendingSince: 0 }
  assert.ok(readyAt(e, 3, 0) > 2.9 * DAY)
  assert.ok(readyAt(e, 3, 0) <= 3 * DAY - 10 * 60_000)
  assert.equal(readyAt(e, 0, 0), 0) // off
  assert.ok(readyAt({}, 3, 10 * DAY) > 10 * DAY) // never seen yet: counts from now
})

test('ready: an image rebuilt every day is still taken after four times the wait', () => {
  let seen = {}
  let taken = -1
  for (let day = 0; day < 30 && taken < 0; day++) {
    seen = seenTimes(seen, { status: 'update', remoteDigest: `sha256:${day}` }, day * DAY)
    if (readyAt(seen, 3, day * DAY) <= day * DAY) taken = day
  }
  assert.equal(taken, 12)
})
