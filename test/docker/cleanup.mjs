import { DOCKER_PORT } from './throwaway.mjs'
import { writeFileSync, rmSync, readFileSync } from 'node:fs'
import { d, tryD, sleep, HOME, check, results, startServer, inspect, REG, publish, point, startRegistry, PODMAN } from './rig.mjs'
for (const c of d(['ps', '-aq']).split('\n').filter(Boolean)) tryD(['rm', '-f', c])
tryD(['image', 'prune', '-f'])
startRegistry(); await sleep(2500)
rmSync(HOME + '/data', { recursive: true, force: true })
// (Podman prints the id without sha256:)
const build = (tag, text) => d(['build', '-q', ...(tag ? ['-t', tag] : []), '-'], `FROM busybox\nRUN echo ${text}-${Date.now()} > /f\n`, PODMAN && { DOCKER_BUILDKIT: '0' }).replace(/^(?!sha256:)/, 'sha256:')
const ids = () => d(['images', '-aq', '--no-trunc']).split('\n')
const cacheSize = () => d(['system', 'df', '--format', '{{.Type}}={{.Size}}']).split('\n').find((l) => l.startsWith('Build Cache'))
const oldId = build('', 'old'), freshId = build('', 'fresh'), usedId = build('', 'used'), stoppedId = build('', 'stopped'), newId = build('', 'new')
build('cl:latest', 'named')
d(['run', '-d', '--name', 'uses-unnamed', usedId, 'sleep', '100000'])
d(['create', '--name', 'stopped-unnamed', stoppedId, 'true'])
d(['volume', 'create', 'precious'])
const have = ids()
check('setup: every test image exists before anything runs', [oldId, freshId, usedId, stoppedId, newId].every((i) => have.includes(i)))
const before = cacheSize()
const DAY = 86_400_000
const file = HOME + '/data/cleanup.json'
const state = () => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} } }
let srv = await startServer({ copyFrom: process.cwd() + '/.output' })
await srv.stop()
const w = Date.now() - 7.5 * DAY
writeFileSync(file, JSON.stringify({ seen: { default: { [oldId]: w, [freshId]: Date.now() - 2 * DAY, [usedId]: w, [stoppedId]: w } } }))
srv = await startServer({})
await sleep(15000)
check('off by default: nothing ran, nothing removed', !state().lastDay && ids().includes(oldId))

// not while an update runs: the new version is checked for 30 s
publish('busy', 'v1', 'FROM busybox\nCMD ["sleep","100000"]'); publish('busy', 'v2', 'FROM busybox\nENV V=2\nCMD ["sleep","100000"]'); await point('busy', 'v1')
d(['pull', '-q', `${REG}/busy:latest`]); d(['run', '-d', '--name', 'busy', `${REG}/busy:latest`]); await sleep(1500); await point('busy', 'v2')
const upd = await srv.api('/api/updates/apply', { id: `default::${inspect('busy').Id}`, background: true })
const done = srv.follow(upd.body.opId)
await srv.api('/api/settings', { cleanupImages: true, cleanupBuildCache: true })
await sleep(22000) // at least two collector ticks
check('not while an update runs', !state().lastDay && ids().includes(oldId))
check('the update itself is fine', (await done).done.ok)
for (let i = 0; i < 60 && !state().lastDay; i++) await sleep(1000)
check('it runs once the update is done', !!state().lastDay)
await sleep(1000)
const now = ids()
check('the image unused for a week is gone', !now.includes(oldId))
check('one unused for 2 days stays, and a new one', now.includes(freshId) && now.includes(newId))
check('images in use stay, also by a stopped container', now.includes(usedId) && now.includes(stoppedId))
check('named images, containers and volumes stay', d(['images', '-q', 'cl:latest']) !== '' && inspect('uses-unnamed').State.Running && !!inspect('stopped-unnamed') && d(['volume', 'ls', '-q']).includes('precious'))
if (!PODMAN) check("today's build cache stays (the age filter reaches Docker)", cacheSize() === before && !/=0B/.test(before), `${before} -> ${cacheSize()}`) // Podman has none
const ev = (await srv.api('/api/activity')).body.events.filter((e) => e.kind === 'cleanup')
check('the result is in Activity', ev.length === 1 && /removed 1 image \(up to /.test(ev[0].to), JSON.stringify(ev))
const seen = state().seen.default
check('what is in use starts over, the removed one is forgotten', !seen[usedId] && !seen[stoppedId] && !seen[oldId] && !!seen[newId])

// the same call without the age filter would have emptied the cache: proof that the filter is what kept it
if (!PODMAN) { // it has no port, and no build cache of its own
  const r = await fetch(`http://127.0.0.1:${DOCKER_PORT}/build/prune`, { method: 'POST' }); const freed = (await r.json()).SpaceReclaimed
  check('(control) pruning WITHOUT the filter does free cache', freed > 0, `${freed} bytes`)
}
console.log(srv.log.join('').split('\n').filter((l) => /cleanup/i.test(l)).join('\n'))
await srv.stop()
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
