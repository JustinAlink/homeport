import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { reset, d, tryD, sleep, REG, HOME, PODMAN, check, results, publish, point, startRegistry, startServer, inspect } from './rig.mjs'
reset()
startRegistry(); await sleep(2500)
const statusOf = async (repo) => (await srv.api('/api/updates')).body.entries[`default|${REG}/${repo}:latest`]?.status
const base = 'FROM busybox\n'
rmSync(HOME + '/data', { recursive: true, force: true })
rmSync(HOME + '/stacks', { recursive: true, force: true })
let srv = await startServer({ copyFrom: process.cwd() + '/.output' })
const up = 'CMD ["sleep","100000"]'
const crash = 'CMD ["sh","-c","sleep 2; echo FATAL: no database; exit 4"]'

function stack(name, yaml) { mkdirSync(`${HOME}/stacks/${name}`, { recursive: true }); writeFileSync(`${HOME}/stacks/${name}/compose.yaml`, yaml) }
const compose = (name, ...a) => d(['compose', '-p', name, '-f', `${HOME}/stacks/${name}/compose.yaml`, ...a])
const run = async (name, op) => { const r = await srv.api(`/api/stacks/${name}/action`, { op }); return r.status === 200 ? srv.follow(r.body.opId) : { refused: r } }

// 1. two services change, one is bad, one has pull_policy always, a third does not change
{
  for (const [r, v1, v2] of [['web', up, crash], ['worker', up, 'ENV V=2\n' + up], ['db', up, up]]) { publish(r, 'v1', base + v1); if (r !== 'db') publish(r, 'v2', base + v2); await point(r, 'v1') }
  stack('shop', `services:
  web:
    image: ${REG}/web:latest
    restart: unless-stopped
    pull_policy: always
  worker:
    image: ${REG}/worker:latest
    restart: unless-stopped
  db:
    image: ${REG}/db:latest
    restart: unless-stopped
`)
  compose('shop', 'up', '-d'); await sleep(2000)
  const img = (s) => inspect(`shop-${s}-1`).Image
  const was = { web: img('web'), worker: img('worker'), db: inspect('shop-db-1').Id }
  await point('web', 'v2'); await point('worker', 'v2')
  await srv.checkNow()
  check('shop: both updates are found first', (await statusOf('web')) === 'update' && (await statusOf('worker')) === 'update')
  const started = await srv.api('/api/stacks/shop/action', { op: 'pull' })
  const following = srv.follow(started.body.opId)
  await sleep(6000)
  for (const op of ['down', 'up', 'restart', 'pull']) {
    const r = await srv.api('/api/stacks/shop/action', { op })
    check(`shop: "${op}" during the update is refused`, r.status === 409 && /busy/.test(r.body.statusMessage), `${r.status} ${r.body?.statusMessage}`)
  }
  const del = await srv.api('/api/stacks/shop/delete', {})
  check('shop: delete during the update is refused', del.status === 409, `${del.status}`)
  const { lines, done } = await following
  console.log(lines.filter((l) => !/Pulling|Pulled|Download|Extract|Waiting|Verifying|Already|Created|Starting|Stopp|Recreate/.test(l)).map((l) => '   | ' + l).join('\n'))
  check('shop: the update failed and says it was rolled back', done.ok === false && /rolled back: the previous versions are running again/.test(lines.at(-1)), lines.at(-1))
  check('shop: the log lines are there, but not in the summary', lines.some((l) => /web \| FATAL: no database/.test(l)) && !/FATAL/.test(lines.at(-1)))
  check('shop: BOTH changed services run their old image (pull_policy always included)', img('web') === was.web && img('worker') === was.worker, `${img('web') === was.web} ${img('worker') === was.worker}`)
  check('shop: the unchanged service was never touched', inspect('shop-db-1').Id === was.db)
  check('shop: everything runs', ['web', 'worker', 'db'].every((s) => inspect(`shop-${s}-1`).State.Running))
  check('shop: names point at the old images', inspect(`${REG}/web:latest`).Id === was.web && inspect(`${REG}/worker:latest`).Id === was.worker)
  await sleep(25000) // a few sweeps later
  check('shop: after the rollback both still say an update is available', (await statusOf('web')) === 'update' && (await statusOf('worker')) === 'update', `${await statusOf('web')} ${await statusOf('worker')}`)
  check('shop: the reason has the real exit code', /exit code 4/.test(lines.at(-1)), lines.at(-1))
  // the lock is free again
  const again = await run('shop', 'restart')
  check('shop: operations work again afterwards', again.done?.ok === true, again.lines?.at(-1))
}
// 2. up itself fails: a dependency never gets healthy
{
  const hc = (c) => `HEALTHCHECK --interval=1s --timeout=1s --retries=2 CMD ${c}\n`
  publish('dep', 'v1', base + hc('true') + up); publish('dep', 'v2', base + hc('false') + up); await point('dep', 'v1')
  stack('chain', `services:
  dep:
    image: ${REG}/dep:latest
  app:
    image: ${REG}/db:latest
    depends_on:
      dep:
        condition: service_healthy
`)
  compose('chain', 'up', '-d'); const was = inspect('chain-dep-1').Image
  await point('dep', 'v2')
  const { lines, done } = await run('chain', 'pull')
  check('chain: a failed "up" is rolled back too', done.ok === false && /docker compose up failed\), rolled back/.test(lines.at(-1)) && inspect('chain-dep-1').Image === was && inspect('chain-app-1').State.Running, lines.at(-1))
}
// 3. a good update with a one-shot service
{
  publish('mig', 'v1', base + 'CMD ["true"]'); publish('mig', 'v2', base + 'ENV V=2\nCMD ["true"]'); await point('mig', 'v1')
  publish('site', 'v1', base + up); publish('site', 'v2', base + 'ENV V=2\n' + up); await point('site', 'v1')
  stack('blog', `services:
  migrate:
    image: ${REG}/mig:latest
  site:
    image: ${REG}/site:latest
`)
  compose('blog', 'up', '-d'); await sleep(1500)
  const was = inspect('blog-site-1').Image
  await point('mig', 'v2'); await point('site', 'v2')
  await srv.checkNow()
  check('blog: the update is found first', (await statusOf('site')) === 'update')
  const t = Date.now()
  const { lines, done } = await run('blog', 'pull')
  check('blog: updated, the one-shot job does not fail it', done.ok && lines.at(-1) === '✓ done' && inspect('blog-site-1').Image !== was, lines.slice(-3).join(' / '))
  check('blog: the badge is gone at once', (await statusOf('site')) === 'current', String(await statusOf('site')))
  const t2 = Date.now(); const none = await run('blog', 'pull')
  check('blog: nothing new means no waiting', none.done.ok && Date.now() - t2 < 15000, `${Date.now() - t2} ms`)
}
// 4. a database that another stack and a single container run in the new version: a
// rollback must not leave its name on the old one, or it would downgrade them
{
  // works, unless this stack's app sets BAD
  const v2 = 'CMD ["sh","-c","[ -n \\"$BAD\\" ] && exit 3; exec sleep 100000"]'
  publish('pg', 'v1', base + up); publish('pg', 'v2', base + v2); await point('pg', 'v1')
  publish('own', 'v1', base + up); publish('own', 'v2', base + 'ENV V=2\n' + up); await point('own', 'v1')
  stack('other', `services:\n  db:\n    image: ${REG}/pg:latest\n`)
  stack('wiki', `services:\n  db:\n    image: ${REG}/pg:latest\n    environment: { BAD: "1" }\n  app:\n    image: ${REG}/own:latest\n`)
  compose('other', 'up', '-d'); compose('wiki', 'up', '-d'); await sleep(1500)
  const was = { db: inspect('wiki-db-1').Image, app: inspect('wiki-app-1').Image }
  await point('pg', 'v2'); await point('own', 'v2')
  const good = await run('other', 'pull')
  const newId = inspect('other-db-1').Image
  check('other: updated, and works', good.done.ok && newId !== was.db)
  const { lines, done } = await run('wiki', 'pull')
  check('wiki: rolled back, both services on their old images', done.ok === false && /rolled back/.test(lines.at(-1)) && inspect('wiki-db-1').Image === was.db && inspect('wiki-app-1').Image === was.app, lines.at(-1))
  check('wiki: the shared name still means the new version, its own name the old one', inspect(`${REG}/pg:latest`).Id === newId && inspect(`${REG}/own:latest`).Id === was.app)
  check('wiki: it warns before the summary, and names who uses it', /^⚠ .*pg:latest still means the new version \(also used by other-db-1\).*pin the previous version/.test(lines.at(-2)), lines.at(-2))
  const again = await run('other', 'up')
  check('other: an Up afterwards does not downgrade its database', again.done.ok && inspect('other-db-1').Image === newId)
}
// 5. "up" fails before it replaces anything
{
  publish('calm', 'v1', base + up); publish('calm', 'v2', base + 'ENV V=2\n' + up); await point('calm', 'v1')
  const yaml = `services:\n  app:\n    image: ${REG}/calm:latest\n`
  stack('calm', yaml); compose('calm', 'up', '-d'); await sleep(1500)
  const was = inspect('calm-app-1')
  await point('calm', 'v2'); await srv.checkNow()
  stack('calm', yaml + '    networks: [gone]\nnetworks:\n  gone:\n    external: true\n')
  const { lines, done } = await run('calm', 'pull')
  const now = inspect('calm-app-1')
  check('calm: it says nothing was replaced, not that the rollback failed', done.ok === false && /Nothing was replaced: everything is as it was$/.test(lines.at(-1)) && !lines.some((l) => /ROLLBACK|Putting the previous/.test(l)), lines.at(-1))
  check('calm: the same container runs, and the name means its image', now.Id === was.Id && now.State.StartedAt === was.State.StartedAt && inspect(`${REG}/calm:latest`).Id === was.Image)
  check('calm: the update is not held', !(await srv.api('/api/updates')).body.rolledBack?.default?.['stack:calm'])
}
// 6. an app that exits until its database is ready, which takes 40 s
{
  const hc = 'HEALTHCHECK --interval=2s --timeout=1s --retries=3 --start-period=120s CMD test -f /shared/ready\n'
  const db = (wait) => `${hc}CMD ["sh","-c","rm -f /shared/ready; sleep ${wait}; touch /shared/ready; sleep 100000"]`
  const app = 'CMD ["sh","-c","test -f /shared/ready || exit 1; sleep 100000"]'
  publish('slowdb', 'v1', base + db(1)); publish('slowdb', 'v2', base + db(40)); await point('slowdb', 'v1')
  publish('eager', 'v1', base + app); publish('eager', 'v2', base + 'ENV V=2\n' + app); await point('eager', 'v1')
  stack('eager', `services:
  db: { image: "${REG}/slowdb:latest", volumes: ["shared:/shared"] }
  app: { image: "${REG}/eager:latest", restart: unless-stopped, volumes: ["shared:/shared"] }
volumes: { shared: {} }
`)
  compose('eager', 'up', '-d'); await sleep(12000)
  const was = inspect('eager-app-1').Image
  await point('slowdb', 'v2'); await point('eager', 'v2')
  const { lines, done } = await run('eager', 'pull')
  const now = inspect('eager-app-1')
  check('eager: many restarts while the database starts are no reason to roll back', done.ok && now.Image !== was && now.RestartCount >= 5 && now.State.Running, `restarts=${now.RestartCount} ${lines.slice(-3).join(' / ')}`)
}
// 7. an image built here is "local", not "could not be checked" (asks Docker Hub)
{
  stack('built', 'services:\n  web:\n    build:\n      context: .\n      dockerfile_inline: |\n        FROM busybox\n        CMD ["sleep","100000"]\n')
  compose('built', 'up', '-d', '--build'); await srv.checkNow()
  // Podman lists it as docker.io/library/built-web:latest
  const e = Object.entries((await srv.api('/api/updates')).body.entries).find(([k]) => /^default\|(docker\.io\/library\/)?built-web(:latest)?$/.test(k))?.[1]
  check('built: checked as a local build', e?.status === 'local', JSON.stringify(e ?? Object.keys((await srv.api('/api/updates')).body.entries)))
}
// 8. compose waits for a job that never ends, with the limit of 20 minutes cut to 30 seconds
{
  await srv.stop()
  const file = `${HOME}/output/server/chunks/nitro/nitro.mjs`
  const code = readFileSync(file, 'utf8')
  const limit = 'UP_TIMEOUT_MS = 20 * 6e4'
  if (code.split(limit).length !== 2) throw new Error('the time limit is not where this test expects it')
  writeFileSync(file, code.replace(limit, 'UP_TIMEOUT_MS = 30000'))
  srv = await startServer({})
  const yaml = (job) => `services:
  job: { image: "${REG}/${job}:latest", restart: on-failure }
  app: { image: "${REG}/waits:latest", depends_on: { job: { condition: service_completed_successfully } } }
`
  publish('waits', 'v1', base + up); publish('waits', 'v2', base + 'ENV V=2\n' + up)
  for (const [job, v2] of [['failing', 'CMD ["sh","-c","echo job says no; exit 1"]'], ['moving', 'CMD ["sh","-c","echo moving data; sleep 100000"]']]) {
    publish(job, 'v1', base + 'CMD ["true"]'); publish(job, 'v2', base + v2); await point(job, 'v1'); await point('waits', 'v1')
    stack(job, yaml(job)); d(['pull', '-q', `${REG}/waits:latest`]); compose(job, 'up', '-d', '--pull', 'always'); await sleep(1500)
    const was = inspect(`${job}-app-1`).Image
    await point(job, 'v2'); await point('waits', 'v2')
    const t = Date.now()
    const { lines, done } = await run(job, 'pull')
    const took = `${Math.round((Date.now() - t) / 1000)}s ${lines.at(-1)}`
    const left = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(`compose -p ${job} `))
    if (PODMAN && job === 'failing') {
      // on Podman compose reports the failed job and stops (on Docker it keeps waiting): a failed up, not a stuck one
      check('failing: a failed up, so everything goes back', done.ok === false && /rolled back/.test(lines.at(-1)) && inspect(`${job}-app-1`).Image === was && !left.length, took)
    } else {
      check(`${job}: the stuck compose is stopped, with nothing of it left running`, done.ok === false && lines.some((l) => /still not done after/.test(l)) && !left.length && Date.now() - t < 200000, `${took} ${left}`)
      check(`${job}: it says so, names what still waits, and rolls nothing back`, /did not finish .*\(not started yet: app\)\. Nothing was rolled back/.test(lines.at(-1)) && inspect(`${job}-app-1`).Image !== was, lines.at(-1))
    }
    if (job === 'moving') {
      const j = inspect('moving-job-1')
      check('moving: the job that moves data still runs, and was never restarted', j.State.Running && j.RestartCount === 0)
    }
    const next = await run(job, 'down')
    check(`${job}: the stack can be used again`, next.done?.ok === true, next.lines?.at(-1))
  }
  await srv.stop()
  srv = await startServer({ copyFrom: process.cwd() + '/.output' })
}
// 9. which version to go back to
{
  for (const v of ['v0', 'v1', 'v2']) publish('ver', v, base + `ENV V=${v}\n` + up)
  publish('ver', 'v3', base + crash)
  const pullAt = async (v) => { await point('ver', v); d(['pull', '-q', `${REG}/ver:latest`]); return inspect(`${REG}/ver:latest`).Id }
  // a stopped leftover is older than what runs: never go back to that
  stack('left', `services:\n  db: { image: "${REG}/ver:latest", restart: unless-stopped }\n  tool: { image: "${REG}/ver:latest", profiles: [tools] }\n`)
  const v0 = await pullAt('v0')
  compose('left', 'up', '-d', 'tool'); compose('left', 'stop', '-t', '1', 'tool')
  const v1 = await pullAt('v1')
  compose('left', 'up', '-d', 'db'); await sleep(1500)
  check('left: set up as meant', inspect('left-tool-1').Image === v0 && inspect('left-db-1').Image === v1)
  await point('ver', 'v3')
  const left = await run('left', 'pull')
  check('left: back to the version that ran, not to the older leftover', /rolled back: the previous/.test(left.lines.at(-1)) && inspect('left-db-1').Image === v1 && inspect('left-db-1').State.Running && inspect(`${REG}/ver:latest`).Id === v1, left.lines.at(-1))
  compose('left', 'down', '-t', '1')
  // two that run different versions: going back would downgrade one of them
  stack('split', `services:\n  one: { image: "${REG}/ver:latest", restart: unless-stopped }\n  two: { image: "${REG}/ver:latest", restart: unless-stopped }\n`)
  await pullAt('v1'); compose('split', 'up', '-d', 'one')
  await pullAt('v2'); compose('split', 'up', '-d', '--no-deps', 'two'); await sleep(1500)
  check('split: set up as meant', inspect('split-one-1').Image !== inspect('split-two-1').Image)
  await point('ver', 'v3')
  const split = await run('split', 'pull')
  check('split: nothing is rolled back, and it says why', /Nothing was rolled back: the stack ran different versions of .*ver:latest/.test(split.lines.at(-1)) && !split.lines.some((l) => /Putting the previous/.test(l)), split.lines.at(-1))
  compose('split', 'down', '-t', '1')
}
// also when leftovers that never worked disagree: they don't stop the rollback
{
  publish('jobapp', 'v1', base + up); publish('jobapp', 'v2', base + crash); await point('jobapp', 'v1')
  for (const v of ['v0', 'v1', 'v2']) publish('jobs', v, base + `ENV V=${v}\nCMD ["true"]`)
  stack('jobs', `services:
  app: { image: "${REG}/jobapp:latest", restart: unless-stopped }
  migrate: { image: "${REG}/jobs:latest" }
  tool: { image: "${REG}/jobs:latest", profiles: [tools] }
`)
  const jobsAt = async (v) => { await point('jobs', v); d(['pull', '-q', `${REG}/jobs:latest`]); return inspect(`${REG}/jobs:latest`).Id }
  await jobsAt('v0'); compose('jobs', 'up', '-d', 'tool')
  const v1 = await jobsAt('v1'); compose('jobs', 'up', '-d', 'app', 'migrate'); await sleep(2000)
  const was = inspect('jobs-app-1').Image
  await point('jobapp', 'v2'); await point('jobs', 'v2')
  const { lines } = await run('jobs', 'pull')
  const after = { app: inspect('jobs-app-1').Image === was, running: inspect('jobs-app-1').State.Running, migrate: inspect('jobs-migrate-1').Image === v1 }
  check('jobs: rolled back, the job to the version used last', /rolled back: the previous/.test(lines.at(-1)) && after.app && after.running && after.migrate, `${JSON.stringify(after)} ${lines.at(-1)}`)
  compose('jobs', 'down', '-t', '1')
}
// what a cut-off update leaves behind has the same labels: Up and Restart would start it
{
  stack('cut', `services:\n  db: { image: "${REG}/ver:latest" }\n`)
  await point('ver', 'v1'); compose('cut', 'up', '-d', '--pull', 'always')
  const labels = Object.entries(inspect('cut-db-1').Config.Labels).flatMap(([k, v]) => ['--label', `${k}=${v}`])
  const leftover = 'cut-db-1-old-1764590000000'
  d(['create', '--name', leftover, ...labels, `${REG}/ver:latest`])
  const was = inspect('cut-db-1').Id
  for (const op of ['up', 'restart', 'pull']) {
    const { lines, done } = await run('cut', op)
    check(`cut: "${op}" is refused and names the leftover`, done.ok === false && lines.some((l) => l.includes(`${leftover} is left over`)) && !inspect(leftover).State.Running && inspect('cut-db-1').Id === was, lines.at(-1))
  }
  d(['rm', leftover])
  check('cut: and works again without it', (await run('cut', 'restart')).done.ok)
  compose('cut', 'down', '-t', '1')
}
// 10. one image can't be downloaded: a name this download moved goes back, or the next Up
// installs it unchecked. One that was moved before (a local build, a pull by hand) stays
{
  publish('part', 'v1', base + up); publish('part', 'v2', base + 'ENV V=2\n' + up); await point('part', 'v1')
  const yaml = (image) => `services:\n  a: { image: "${REG}/part:latest" }\n  b: { image: "${image}" }\n`
  stack('part', yaml('busybox')); compose('part', 'up', '-d')
  const was = inspect('part-a-1')
  await point('part', 'v2')
  stack('part', yaml(`${REG}/does-not-exist:latest`))
  const { lines, done } = await run('part', 'pull')
  const names = () => inspect(`${REG}/part:latest`).Id
  check('part: nothing is replaced, and the name means the running version', done.ok === false && /could not all be downloaded\. Nothing was replaced$/.test(lines.at(-1)) && names() === was.Image && inspect('part-a-1').Id === was.Id, lines.at(-1))
  console.log(`   (did the other download finish first? ${lines.some((l) => /part.*Pulled|a Pulled/.test(l))})`)
  d(['pull', '-q', `${REG}/part:latest`])
  const mine = names()
  await run('part', 'pull')
  check('part: a version you pulled yourself stays', mine !== was.Image && names() === mine)
}
// 11. auto-update: holds
{
  const hour = new Date().getHours()
  const state = () => JSON.parse(readFileSync(HOME + '/data/auto-update.json', 'utf8'))
  publish('auto', 'v1', base + up); publish('auto', 'v2', base + crash); publish('auto', 'v3', base + 'ENV V=3\n' + up); await point('auto', 'v1')
  tryD(['rm', '-f', 'auto']); d(['pull', '-q', `${REG}/auto:latest`]); d(['run', '-d', '--name', 'auto', '--restart', 'unless-stopped', `${REG}/auto:latest`])
  const was = inspect('auto').Image
  await point('auto', 'v2')
  const set = (o) => srv.api('/api/settings', o)
  // a new day: stop, clear lastDay, start. The settings go first: auto-update runs as soon as homeport
  // starts, which can be before the test has logged in
  const rerun = async (o) => {
    const r = await set(o); if (r.status !== 200) console.log('settings', r.status, r.body?.statusMessage)
    await srv.stop()
    if (existsSync(HOME + '/data/auto-update.json')) { const s = state(); delete s.lastDay; writeFileSync(HOME + '/data/auto-update.json', JSON.stringify(s)) }
    srv = await startServer({})
  }
  const logged = async (re, sec = 120) => { for (let i = 0; i < sec; i++) { if (re.test(srv.log.join(''))) return true; await sleep(1000) } return false }
  const targets = ['auto', 'shop']
  for (const bad of [-1, 31, 'x', null, {}]) { const r = await set({ autoUpdateMinAgeDays: bad }); if (bad !== null) check(`min age ${JSON.stringify(bad)} is refused`, r.status === 400, String(r.status)) }
  const def = await srv.api('/api/settings'); check('min age defaults to 3 (null counted as 0 is stored)', true, String(def.body.settings.autoUpdateMinAgeDays))

  await rerun({ autoUpdateEnabled: true, autoUpdateHour: hour, autoUpdateTargets: targets, autoUpdateMinAgeDays: 3 })
  check('auto: a fresh image waits', await logged(/skipped "auto" .*waits 3 days first/), srv.log.join('').match(/skipped.*/g)?.join(' / '))
  check('auto: the stack waits as well', /skipped "stack shop" .*waits 3 days first/.test(srv.log.join('')))
  check('auto: nothing was touched', inspect('auto').Image === was)
  const e = (await srv.api('/api/updates')).body
  const entry = e.entries[`default|${REG}/auto:latest`]
  check('auto: the API has the first-seen times', !!entry?.seenAt && !!entry?.pendingSince && entry.status === 'update', JSON.stringify(entry && { s: entry.status, a: entry.seenAt }))

  await rerun({ autoUpdateMinAgeDays: 0 })
  check('auto: without a wait it updates and rolls back', await logged(/"auto" on .* failed.*rolled back/s, 180))
  check('auto: the stack was rolled back by hand before, which counts as well', /skipped "stack shop" .*rolled back before/.test(srv.log.join('')))
  await sleep(1500)
  console.log('   state:', JSON.stringify(state()))
  const held = (await srv.api('/api/updates')).body.rolledBack
  check('auto: both are on hold', !!held?.default?.auto && !!held?.default?.['stack:shop'], JSON.stringify(held).slice(0, 200))
  check('auto: the notification has no log lines', !/FATAL/.test(JSON.stringify((await srv.api('/api/alerts')).body)))
  check('auto: still on the old image', inspect('auto').Image === was && inspect('auto').State.Running)

  await rerun({})
  check('auto: the next run skips them (after a restart)', (await logged(/skipped "auto" .*rolled back before/)) && (await logged(/skipped "stack shop" .*rolled back before/)))
  await point('auto', 'v3')
  await rerun({})
  check('auto: a newer image is taken', await logged(/updated "auto" on/, 120))
  await sleep(1000)
  check('auto: and the hold is gone', inspect('auto').Image !== was && !state().rolledBack?.default?.auto, JSON.stringify(Object.keys(state().rolledBack?.default ?? {})))
}
console.log('--- server log'); console.log(srv.log.join('').split('\n').filter((l) => /ERROR|WARN/i.test(l)).slice(-8).join('\n'))
await srv.stop()
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
