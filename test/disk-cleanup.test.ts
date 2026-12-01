import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diskInfo, diskLevel, distinctDisks } from '../server/utils/disk-core.ts'
import { planCleanup } from '../server/utils/cleanup-core.ts'
import { pruneServiceStates } from '../server/utils/alerts-core.ts'
import { eventText } from '../server/utils/notifiers/format.ts'
import { formatBytes } from '../shared/utils/bytes.ts'

test('disk: the same percentage as df, reserved blocks left out', () => {
  // 100 blocks, 10 free of which 5 for root only: 90 used of the 95 anyone can use
  const d = diskInfo('main', 'Main disk', { blocks: 100, bfree: 10, bavail: 5, bsize: 4096 })!
  assert.deepEqual([d.percent, d.free, d.total], [95, 5 * 4096, 100 * 4096])
  assert.equal(diskInfo('main', 'x', { blocks: 0, bfree: 0, bavail: 0, bsize: 4096 }), null) // /proc and the like
})

test('disk: one entry per disk, two disks of the same size stay apart', () => {
  const at = (id: 'main' | 'data', free: number) => ({ id, name: id, total: 1_000_000, free, percent: 50 })
  assert.deepEqual(distinctDisks([at('main', 500_000), at('data', 500_010)]).map((d) => d.id), ['main'])
  assert.deepEqual(distinctDisks([at('main', 500_000), at('data', 100_000)]).map((d) => d.id), ['main', 'data'])
  assert.deepEqual(distinctDisks([null, at('data', 1)]).map((d) => d.id), ['data'])
})

test('disk: alerts at the limit, recovers three points under it', () => {
  assert.equal(diskLevel(89, 90, false), 'ok')
  assert.equal(diskLevel(90, 90, false), 'low')
  assert.equal(diskLevel(86, 90, true), 'ok')
  // under the limit: the alert stays, without "88% full" reminders for a limit of 90%
  assert.equal(diskLevel(88, 90, true), 'hold')
  assert.equal(diskLevel(90, 90, true), 'low')
})

test('disk: the alert state survives the container clean-up (or it would alert every tick)', () => {
  const state = { 'disk:main': {}, gone: {} }
  pruneServiceStates(state, new Set(), { default: true })
  assert.deepEqual(Object.keys(state), ['disk:main'])
})

test('bytes: big disks read in TiB', () => {
  assert.equal(formatBytes(3.6 * 1024 ** 4), '3.6 TiB')
  assert.equal(formatBytes(19 * 1024 ** 3), '19.0 GiB')
})

test('disk: the alert text', () => {
  const e = { id: 'disk:main', name: 'Main disk', host: "homeport's machine", from: '90%', to: '92% full, 19.0 GiB free', at: 0 }
  assert.equal(eventText({ ...e, kind: 'disk-low' }), '🟠 Main disk on homeport\'s machine is 92% full, 19.0 GiB free')
})

const DAY = 86_400_000
const img = (id: string, dangling: boolean, used = false) => ({ id, dangling, attached: used ? [{}] : [] })

test('cleanup: only images without a name that nothing used for a week', () => {
  const images = [img('old', true), img('fresh', true), img('in-use', true, true), img('named', false), img('new', true)]
  const seen = { old: 0, fresh: 2 * DAY, 'in-use': 0, named: 0, vanished: 0 }
  const plan = planCleanup(images, seen, 7 * DAY)
  assert.deepEqual(plan.remove.map((i) => i.id), ['old'])
  // used and named ones start over, vanished ones are forgotten, new ones start now
  assert.deepEqual(plan.seen, { old: 0, fresh: 2 * DAY, new: 7 * DAY })
})

test('cleanup: a use in between gives an image its full week again', () => {
  let { seen } = planCleanup([img('a', true)], {}, 0)
  ;({ seen } = planCleanup([img('a', true, true)], seen, 5 * DAY))
  ;({ seen } = planCleanup([img('a', true)], seen, 6 * DAY))
  assert.deepEqual(planCleanup([img('a', true)], seen, 8 * DAY).remove, [])
  assert.equal(planCleanup([img('a', true)], seen, 13 * DAY).remove.length, 1)
})

test('cleanup: a clock that was ahead does not keep an image forever', () => {
  const { seen } = planCleanup([img('a', true)], { a: 999 * DAY }, 1 * DAY)
  assert.equal(planCleanup([img('a', true)], seen, 8 * DAY).remove.length, 1)
})
