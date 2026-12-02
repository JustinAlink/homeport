import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { reset, d, tryD, sleep, REG, HOME, PODMAN, check, results, publish, point, startRegistry, startServer, inspect } from './rig.mjs'
reset(); startRegistry(); await sleep(2500)
rmSync(HOME + '/data', { recursive: true, force: true }); rmSync(HOME + '/stacks', { recursive: true, force: true })
const up = (v) => `FROM busybox\nENV V=${v}\nCMD ["sleep","100000"]`
const img = (n) => inspect(n).Image
for (const r of ['aaa', 'bbb', 'sone', 'off', 'away']) { for (const v of ['v1', 'v2', 'v3']) publish(r, v, up(v)); await point(r, 'v1') }
// aaa must be updated before bbb, and auto-update goes in the engine's order: Docker lists the newest first, Podman the oldest
for (const r of PODMAN ? ['aaa', 'bbb', 'off', 'away'] : ['bbb', 'aaa', 'off', 'away']) { d(['pull', '-q', `${REG}/${r}:latest`]); d(['run', '-d', '--name', r, '--restart', 'unless-stopped', `${REG}/${r}:latest`]) }
// a stack with one normal image and one from a registry that never answers
d(['tag', 'busybox', 'localhost:5999/nowhere/app:latest'])
mkdirSync(HOME + '/stacks/mixed', { recursive: true })
writeFileSync(HOME + '/stacks/mixed/compose.yaml', `services:\n  good:\n    image: ${REG}/sone:latest\n  unknown:\n    image: localhost:5999/nowhere/app:latest\n    pull_policy: never\n    command: sleep 100000\n`)
d(['compose', '-p', 'mixed', '-f', HOME + '/stacks/mixed/compose.yaml', 'up', '-d'])
d(['stop', '-t', '1', 'off'])
const was = { aaa: img('aaa'), bbb: img('bbb'), good: img('mixed-good-1'), off: img('off'), away: img('away') }
for (const r of ['aaa', 'bbb', 'sone', 'off', 'away']) await point(r, 'v2')

let srv = await startServer({ copyFrom: process.cwd() + '/.output' })
await srv.checkNow()
const entries = (await srv.api('/api/updates')).body.entries
check('setup: three updates found, one image that could not be checked', ['aaa', 'bbb', 'sone'].every((r) => entries[`default|${REG}/${r}:latest`]?.status === 'update') && entries['default|localhost:5999/nowhere/app:latest']?.status === 'error', JSON.stringify(Object.entries(entries).map(([k, e]) => [k.slice(8, 50), e.status])))
await srv.api('/api/settings', { autoUpdateEnabled: true, autoUpdateHour: (new Date().getHours() + 12) % 24, autoUpdateTargets: ['aaa', 'bbb', 'mixed', 'off', 'away'], autoUpdateMinAgeDays: 3 })
await srv.stop()
// pretend homeport first saw all of them four days ago
const file = HOME + '/data/updates.json'
const old = Date.now() - 4 * 86_400_000
const m = JSON.parse(readFileSync(file, 'utf8'))
for (const e of Object.values(m)) if (e.status === 'update') Object.assign(e, { seenAt: old, pendingSince: old })
// and that "away" was gone for most of the 20 days an update was pending. It is
// back now, with a brand-new image: that one waits like any other
Object.assign(m[`default|${REG}/away:latest`], { seenAt: Date.now() - 20 * 86_400_000, pendingSince: Date.now() - 20 * 86_400_000, goneAt: Date.now() - 19 * 86_400_000 })
await point('away', 'v3')
writeFileSync(file, JSON.stringify(m))

srv = await startServer({})
const logged = async (re, sec = 120) => { for (let i = 0; i < sec; i++) { if (re.test(srv.log.join(''))) return true; await sleep(1000) } return false }
await srv.api('/api/settings', { autoUpdateHour: new Date().getHours() })
// aaa is being checked for 30 s: exactly then, a brand-new image of bbb appears
for (let i = 0; i < 60 && !d(['ps', '-a', '--format', '{{.Names}}']).includes('aaa-old-'); i++) await sleep(500)
check('aaa (waited long enough) is being updated', d(['ps', '-a', '--format', '{{.Names}}']).includes('aaa-old-'))
await point('bbb', 'v3')
check('bbb: an image pushed mid-run is not installed', await logged(/skipped "bbb" .*its image changed since the check/), srv.log.join('').match(/\[auto-update\].*/g)?.join(' / '))
check('aaa: updated', /updated "aaa" on/.test(srv.log.join('')) && img('aaa') !== was.aaa)
check('bbb: still on its old image', img('bbb') === was.bbb && inspect('bbb').State.Running)
check('mixed: the stack waits for the image that could not be checked', /skipped "stack mixed" .*could not be checked/.test(srv.log.join('')) && img('mixed-good-1') === was.good, srv.log.join('').match(/skipped "stack.*/g)?.join(' / '))
check('off: what is stopped is not updated, which would start it', /skipped "off" .*it is stopped/.test(srv.log.join('')) && img('off') === was.off && !inspect('off').State.Running, srv.log.join('').match(/skipped "off.*/g)?.join(' / '))
check('away: the time away does not count, so the new image waits', /skipped "away" .*waits 3 days first/.test(srv.log.join('')) && img('away') === was.away, srv.log.join('').match(/.*"away".*/g)?.join(' / '))
check('nothing counts as rolled back', !JSON.stringify(JSON.parse(readFileSync(HOME + '/data/auto-update.json', 'utf8')).rolledBack ?? {}).includes('sha256'))
await srv.checkNow()
const b = (await srv.api('/api/updates')).body.entries[`default|${REG}/bbb:latest`]
check('bbb: the new image starts its own wait, the total wait keeps counting', b.status === 'update' && Date.now() - b.seenAt < 5 * 60_000 && b.pendingSince === old, JSON.stringify({ seen: Date.now() - b.seenAt, pend: b.pendingSince === old }))

console.log(`${results.filter(Boolean).length}/${results.length} passed`)
await srv.stop()
process.exit(results.every(Boolean) ? 0 : 1)
