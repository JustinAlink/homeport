import { mkdirSync, writeFileSync } from 'node:fs'
import { HOME, PODMAN, d, tryD, sleep, REG, check, results, publish, point, startRegistry, startServer, inspect } from './rig.mjs'
for (const c of d(['ps', '-aq']).split('\n').filter(Boolean)) tryD(['rm', '-f', c])
startRegistry(); await sleep(2500)
const base = 'FROM busybox\n'
const srv = await startServer({ copyFrom: process.cwd() + '/.output', extraEnv: { HOMEPORT_ALLOW_CONTAINER_FILES: 'true', HOMEPORT_COMPOSE_ROOTS: HOME + '/roots' } })
const listNames = async () => (await srv.api('/api/services')).body.services.map((s) => s.name)
const idOf = (name) => `default::${inspect(name).Id}`

async function setup(repo, v1, v2, run = ['--restart', 'unless-stopped']) {
  tryD(['rm', '-f', repo])
  publish(repo, 'v1', base + v1); publish(repo, 'v2', base + v2)
  await point(repo, 'v1')
  d(['pull', '-q', `${REG}/${repo}:latest`])
  d(['run', '-d', '--name', repo, ...run, `${REG}/${repo}:latest`])
  await sleep(2500)
  await point(repo, 'v2')
  return { id: inspect(repo).Id, image: inspect(repo).Image }
}
const leftovers = (repo) => d(['ps', '-a', '--format', '{{.Names}}']).split('\n').filter((n) => n.startsWith(repo + '-old'))

// 1. a good update, through the plain (script) request
{
  const was = await setup('good', 'CMD ["sleep","100000"]', 'ENV V=2\nCMD ["sleep","100000"]')
  const t = Date.now()
  const r = await srv.api('/api/updates/apply', { id: idOf('good') })
  const now = inspect('good')
  check('good: ok, waited about 30 s', r.status === 200 && r.body.ok && Date.now() - t > 28000, `${r.status} ${Math.round((Date.now() - t) / 1000)}s ${JSON.stringify(r.body?.steps?.map((s) => s.step + ':' + s.ok + ':' + (s.detail || '')))}`)
  check('good: new container, new image, newId returned', now.Id !== was.id && now.Image !== was.image && r.body.newId === now.Id)
  check('good: restart policy kept, nothing left over', now.HostConfig.RestartPolicy.Name === 'unless-stopped' && !leftovers('good').length)
}
// 2. crashes after it started, with the list checked halfway
{
  const was = await setup('crash', 'CMD ["sleep","100000"]', 'CMD ["sh","-c","sleep 2; echo FATAL: config missing; exit 3"]', ['--restart', 'always'])
  const before = new Set(await listNames())
  await srv.checkNow()
  const status = async () => (await srv.api('/api/updates')).body.entries[`default|${REG}/crash:latest`]?.status
  check('crash: the update is found first', (await status()) === 'update')
  const start = await srv.api('/api/updates/apply', { id: idOf('crash'), background: true })
  check('crash: background answers at once with an operation', start.status === 200 && !!start.body.opId, JSON.stringify(start.body))
  const followed = srv.follow(start.body.opId)
  let sawOld = false, policy = null, dockerOld = []
  for (let i = 0; i < 14; i++) {
    await sleep(1000)
    const names = await listNames()
    if (names.some((n) => n.includes('-old-'))) sawOld = true
    const left = leftovers('crash')
    if (left.length) { dockerOld = left; policy = inspect(left[0]).HostConfig.RestartPolicy.Name }
  }
  // a second update on the same container is refused, and must not un-hide the old one
  const oldId = dockerOld.length ? `default::${inspect(dockerOld[0]).Id}` : idOf('crash')
  const second = await srv.api('/api/updates/apply', { id: idOf('crash') })
  check('crash: a second update meanwhile is refused', second.status === 409, `${second.status} ${second.body?.statusMessage}`)
  const third = await srv.api('/api/updates/apply', { id: oldId })
  check('crash: also when asked for the old container', third.status === 409, `${third.status} ${third.body?.statusMessage}`)
  check('crash: the old container is still hidden after the refusals', leftovers('crash').length === 1 && !(await listNames()).some((n) => n.includes('-old-')))
  check('crash: while checking, the old one exists in Docker, is hidden in homeport, and Docker will not restart it', dockerOld.length === 1 && !sawOld && policy === 'no', `${dockerOld} policy=${policy} seen=${sawOld}`)
  // nothing may start or change the old container now: it shares its data with the new one
  const old = inspect(dockerOld[0])
  tryD(['network', 'create', 'extra'])
  const attempts = [
    ...['start', 'restart', 'stop', 'remove'].map((action) => ['/api/control', { id: `default::${old.Id}`, action }]),
    ['/api/control', { id: `default::${old.Id.slice(0, 12)}`, action: 'start' }],
    ['/api/control', { id: `default::${dockerOld[0]}`, action: 'start' }],
    ['/api/restart-policy', { id: `default::${old.Id}`, policy: 'always' }],
    ['/api/resources', { id: `default::${old.Id}`, cpus: 1 }],
    ['/api/networks/connect', { network: 'extra', id: `default::${old.Id}` }],
    ['/api/containers/file', { id: `default::${old.Id}`, root: '/', path: 'x', content: 'x' }, 'PUT'],
  ]
  for (const [path, body, method] of attempts) {
    const r = await srv.api(path, body, method)
    check(`crash: ${path} ${body.action ?? ''} on the old container is refused (${body.id.length} characters)`, r.status === 409, `${r.status} ${r.body?.statusMessage}`)
  }
  const after = inspect(dockerOld[0])
  check('crash: the old container is still there, stopped, with its policy paused', after.Id === old.Id && !after.State.Running && after.HostConfig.RestartPolicy.Name === 'no')
  const sweep = await srv.api('/api/updates/check', {})
  check('crash: "Check now" says an update is running', sweep.status === 409 && /update is running/.test(sweep.body.statusMessage), `${sweep.status}`)
  const { lines, done } = await followed
  const now = inspect('crash')
  check('crash: reported as rolled back', done.ok === false && /rolled back/.test(done.result.error) && /keeps restarting \(exit code 3\)/.test(done.result.error), done.result?.error)
  check('crash: last log lines are in the steps, not in the message', done.result.steps.some((s) => /FATAL: config missing/.test(s.detail || '')) && !/FATAL/.test(done.result.error))
  check('crash: the old container is back, running, with its policy', now.Id === was.id && now.State.Running && now.HostConfig.RestartPolicy.Name === 'always', `${now.HostConfig.RestartPolicy.Name} running=${now.State.Running}`)
  check('crash: the image name means the old image again', inspect(`${REG}/crash:latest`).Id === was.image, `${inspect(`${REG}/crash:latest`).Id.slice(0, 20)} vs ${was.image.slice(0, 20)}`)
  check('crash: nothing left over, name set unchanged', !leftovers('crash').length && JSON.stringify([...before].sort()) === JSON.stringify((await listNames()).sort()))
  console.log('   op lines:', JSON.stringify(lines))
  check('crash: after the rollback an update is still available', (await status()) === 'update', String(await status()))
  // an environment edit after the rollback must not bring the bad version back
  const env = await srv.api('/api/env', { id: idOf('crash'), env: [{ key: 'X', value: '1' }] })
  await sleep(1500)
  check('crash: an environment edit afterwards keeps the old image', env.status === 200 && inspect('crash').Image === was.image && inspect('crash').State.Running, `${env.status} ${env.body?.statusMessage || ''}`)
}
// 3. never healthy
{
  const hc = (cmd) => `HEALTHCHECK --interval=2s --timeout=2s --retries=3 CMD ${cmd}\n`
  const was = await setup('sick', hc('true') + 'CMD ["sleep","100000"]', hc('false') + 'CMD ["sleep","100000"]')
  const r = await srv.api('/api/updates/apply', { id: idOf('sick') })
  check('sick: rolled back because its health check fails', r.status === 502 && /its health check fails.*rolled back/.test(r.body?.statusMessage || ''), `${r.status} ${r.body?.statusMessage}`)
  check('sick: the old one runs', inspect('sick').Id === was.id && inspect('sick').State.Running)
}
// 4. healthy only after a while
{
  const hc = 'HEALTHCHECK --interval=2s --timeout=2s --retries=3 --start-period=60s CMD test -f /ready\n'
  await setup('slow', hc + 'CMD ["sh","-c","touch /ready; sleep 100000"]', hc + 'CMD ["sh","-c","sleep 20; touch /ready; sleep 100000"]')
  const r = await srv.api('/api/updates/apply', { id: idOf('slow') })
  const step = r.body?.steps?.find((s) => s.step === 'check it works')
  check('slow: waited until healthy', r.status === 200 && step?.detail === 'healthy', JSON.stringify(step))
}
// 5. worked before, now ends at once, with exit code 0
{
  const was = await setup('quits', 'CMD ["sleep","100000"]', 'CMD ["true"]', ['--restart', 'no'])
  const r = await srv.api('/api/updates/apply', { id: idOf('quits') })
  check('quits: exit code 0 is a failure too', r.status === 502 && /it stopped \(exit code 0\).*rolled back/.test(r.body?.statusMessage || ''), `${r.status} ${r.body?.statusMessage}`)
  check('quits: the old one runs', inspect('quits').Id === was.id && inspect('quits').State.Running)
}
// 6. already broken before: nothing to roll back to
{
  await setup('broken', 'CMD ["false"]', 'CMD ["false"]', ['--restart', 'always'])
  await sleep(3000)
  const t = Date.now()
  const r = await srv.api('/api/updates/apply', { id: idOf('broken') })
  check('broken before: updated without the check', r.status === 200 && !r.body.steps.some((s) => s.step === 'check it works') && Date.now() - t < 25000, `${r.status} ${r.body?.statusMessage || ''}`)
}
// 7. exits six times first (as an app does until its database is ready), then works
for (const [name, health] of [['late', ''], ['late-hc', 'HEALTHCHECK --interval=2s --timeout=2s --retries=2 --start-period=60s CMD true\n']]) {
  const flaky = 'CMD ["sh","-c","n=$(cat /state/n 2>/dev/null || echo 0); echo $((n+1)) > /state/n; [ $n -lt 6 ] && exit 1; sleep 100000"]'
  const was = await setup(name, 'CMD ["sleep","100000"]', health + flaky, ['--restart', 'unless-stopped', '-v', `${name}-${Date.now()}:/state`])
  const r = await srv.api('/api/updates/apply', { id: idOf(name) })
  const now = inspect(name)
  check(`${name}: six early restarts are no reason to roll back`, r.status === 200 && now.Image !== was.image && now.State.Running && now.RestartCount === 6, `${r.status} restarts=${now.RestartCount} ${r.body?.statusMessage || JSON.stringify(r.body?.steps?.find((s) => s.step === 'check it works'))}`)
}
// 8. on-failure with its retries used up
{
  const was = await setup('gaveup', 'CMD ["sleep","100000"]', 'CMD ["sh","-c","exit 5"]', ['--restart', 'on-failure:3'])
  const t = Date.now()
  const r = await srv.api('/api/updates/apply', { id: idOf('gaveup') })
  check('gaveup: rolled back as soon as Docker gives up', r.status === 502 && /it stopped \(exit code 5\).*rolled back/.test(r.body?.statusMessage || '') && Date.now() - t < 40000, `${r.status} ${Math.round((Date.now() - t) / 1000)}s ${r.body?.statusMessage}`)
  check('gaveup: the old one runs', inspect('gaveup').Id === was.id && inspect('gaveup').State.Running)
}
// 9. stopped by hand during the check
{
  const was = await setup('byhand', 'CMD ["sleep","100000"]', 'ENV V=2\nCMD ["sleep","100000"]')
  const start = await srv.api('/api/updates/apply', { id: idOf('byhand'), background: true })
  const followed = srv.follow(start.body.opId)
  for (let i = 0; i < 60 && !(leftovers('byhand').length && tryD(['inspect', '-f', '{{.State.Running}}', 'byhand']) === 'true'); i++) await sleep(250)
  d(['stop', '-t', '1', 'byhand'])
  const { done } = await followed
  const now = inspect('byhand')
  check('byhand: stopping it is not a failed update, and it stays stopped', done.ok && now.Id !== was.id && !now.State.Running && done.result.steps.some((s) => /stopped meanwhile/.test(s.detail || '')), JSON.stringify(done.result?.steps?.slice(-2) ?? done))
}
// 10. volumes without a name keep their data
{
  await setup('unnamed', 'VOLUME /data\nCMD ["sleep","100000"]', 'VOLUME /data\nENV V=2\nCMD ["sleep","100000"]', ['-v', '/extra', '--mount', 'type=volume,target=/third'])
  const paths = ['/data', '/extra', '/third']
  for (const p of paths) d(['exec', 'unnamed', 'sh', '-c', `echo precious > ${p}/file`])
  const kept = () => paths.every((p) => tryD(['exec', 'unnamed', 'cat', `${p}/file`]) === 'precious')
  const was = inspect('unnamed').Id
  const update = await srv.api('/api/updates/apply', { id: idOf('unnamed') })
  check('unnamed: an update keeps the data in all three', update.status === 200 && inspect('unnamed').Id !== was && kept(), `${update.status} ${update.body?.statusMessage || ''}`)
  for (const [what, path, body] of [['an environment change', '/api/env', { env: [{ key: 'X', value: '1' }] }], ['a recreate', '/api/recreate', {}]]) {
    const before = inspect('unnamed').Id
    const r = await srv.api(path, { id: idOf('unnamed'), ...body })
    check(`unnamed: so does ${what}`, r.status === 200 && inspect('unnamed').Id !== before && kept(), `${r.status} ${r.body?.statusMessage || ''}`)
  }
}
// 11. containers that can't be swapped are refused before anything is pulled or stopped
{
  const up = 'CMD ["sleep","100000"]'
  await setup('temp', up, 'ENV V=2\n' + up, ['--rm'])
  await setup('vpn', up, 'ENV V=2\n' + up)
  await setup('torrent', up, 'ENV V=2\n' + up, ['--network', 'container:vpn'])
  await setup('borrows', up, 'ENV V=2\n' + up, ['--volumes-from', 'vpn'])
  for (const [name, reason] of [['temp', /--rm/], ['vpn', /also used by torrent/], ['torrent', /another container's network/], ['borrows', /--volumes-from/]]) {
    const was = inspect(name)
    const named = inspect(`${REG}/${name}:latest`).Id
    for (const [path, body] of [['/api/updates/apply', {}], ['/api/env', { env: [{ key: 'X', value: '1' }] }], ['/api/recreate', {}]]) {
      const r = await srv.api(path, { id: idOf(name), ...body })
      check(`${name}: ${path} is refused and says why`, r.status >= 400 && reason.test(r.body?.statusMessage || ''), `${r.status} ${r.body?.statusMessage}`)
    }
    const now = inspect(name)
    check(`${name}: untouched, nothing pulled`, now.Id === was.Id && now.State.StartedAt === was.State.StartedAt && inspect(`${REG}/${name}:latest`).Id === named)
  }
}
// 12. a restart that is still stopping the container when the update wants to replace it
{
  const was = await setup('busy', 'CMD ["sleep","100000"]', 'ENV V=2\nCMD ["sleep","100000"]')
  const restart = srv.api('/api/control', { id: idOf('busy'), action: 'restart' }) // takes 10 s: sleep ignores the stop signal
  await sleep(500)
  const r = await srv.api('/api/updates/apply', { id: `default::${was.id}` })
  check('busy: the update waits its turn', r.status >= 400 && /another action on this container is still running/.test(r.body?.statusMessage || ''), `${r.status} ${r.body?.statusMessage}`)
  check('busy: the restart still works', (await restart).status === 200 && inspect('busy').State.Running && inspect('busy').Id === was.id)
  check('busy: no second container, and the name still means the old image', !leftovers('busy').length && inspect(`${REG}/busy:latest`).Id === was.image)
}
// 13. someone else runs the new image by the same name: a rollback leaves that name alone
{
  const v2 = 'CMD ["sh","-c","[ -n \\"$OK\\" ] && exec sleep 100000; exit 3"]'
  const was = await setup('shared', 'CMD ["sleep","100000"]', v2, ['--restart', 'no'])
  d(['run', '-d', '--name', 'shared-other', '-e', 'OK=1', '--pull', 'always', `${REG}/shared:latest`])
  const newId = inspect('shared-other').Image
  d(['tag', was.image, `${REG}/shared:latest`]) // as if the other one's update comes in during this one
  const r = await srv.api('/api/updates/apply', { id: idOf('shared') })
  check('shared: rolled back', r.status === 502 && /rolled back/.test(r.body?.statusMessage || '') && inspect('shared').Id === was.id && inspect('shared').State.Running, `${r.status} ${r.body?.statusMessage}`)
  check('shared: the name still means the version the other one runs, and the steps say so', inspect(`${REG}/shared:latest`).Id === newId && JSON.stringify(r.body?.data ?? r.body).includes('also used by shared-other'), JSON.stringify(r.body?.data ?? {}).slice(-300))
}
// 14. an environment change or recreate keeps the version, also when the name means a newer one
{
  const up = 'CMD ["sleep","100000"]'
  const was = await setup('keeps', up, 'ENV V=2\n' + up)
  d(['pull', '-q', `${REG}/keeps:latest`]) // by hand, or another app's update
  const newer = inspect(`${REG}/keeps:latest`).Id
  for (const [path, body] of [['/api/env', { env: [{ key: 'X', value: '1' }] }], ['/api/recreate', {}]]) {
    const before = inspect('keeps').Id
    const r = await srv.api(path, { id: idOf('keeps'), ...body })
    const now = inspect('keeps')
    check(`keeps: ${path} keeps the version it runs, and the name as it was`, r.status === 200 && now.Id !== before && now.Image === was.image && now.Config.Image === `${REG}/keeps:latest` && newer !== was.image && inspect(`${REG}/keeps:latest`).Id === newer, `${r.status} ${r.body?.statusMessage || ''}`)
  }
}
// 15. a stopped container is updated and changed, but not started
{
  const up = 'CMD ["sleep","100000"]'
  const was = await setup('off', up, 'ENV V=2\n' + up)
  d(['stop', '-t', '1', 'off'])
  const r = await srv.api('/api/updates/apply', { id: idOf('off') })
  check('off: updated, still stopped', r.status === 200 && inspect('off').Image !== was.image && !inspect('off').State.Running && inspect('off').State.StartedAt.startsWith('0001-'), `${r.status} ${JSON.stringify(r.body?.steps?.slice(-2))}`)
  const env = await srv.api('/api/env', { id: idOf('off'), env: [{ key: 'X', value: '1' }] })
  check('off: the same after an environment change', env.status === 200 && !inspect('off').State.Running, String(env.status))
}
// 16. a tmpfs where the image has a volume: two mounts on one path would be refused
{
  const up = 'VOLUME /data\nCMD ["sleep","100000"]'
  const was = await setup('tmp', up, 'ENV V=2\n' + up, ['--tmpfs', '/data'])
  const r = await srv.api('/api/updates/apply', { id: idOf('tmp') })
  check('tmp: updated, with its tmpfs', r.status === 200 && inspect('tmp').Image !== was.image && '/data' in inspect('tmp').HostConfig.Tmpfs, `${r.status} ${r.body?.statusMessage || ''}`)
}
// 17. the container homeport reaches Docker through (this server uses 127.0.0.1, which can be a name).
// On Podman it uses a socket: there is no such container
if (!PODMAN) {
  tryD(['rm', '-f', '127.0.0.1'])
  d(['run', '-d', '--name', '127.0.0.1', 'busybox', 'sleep', '100000'])
  const was = inspect('127.0.0.1').Id
  const r = await srv.api('/api/env', { id: idOf('127.0.0.1'), env: [{ key: 'X', value: '1' }] })
  check('docker proxy: refused, and untouched', r.status >= 400 && /reaches Docker through it/.test(r.body?.statusMessage || '') && inspect('127.0.0.1').Id === was && inspect('127.0.0.1').State.Running, `${r.status} ${r.body?.statusMessage}`)
  d(['rm', '-f', '127.0.0.1'])
}
// 18. a container of a compose project in another folder: no stack action meanwhile. "restart"
// would start the old one beside the new one, and "up" can remove the new one
{
  const up = 'CMD ["sleep","100000"]'
  publish('rooted', 'v1', base + up); publish('rooted', 'v2', base + 'ENV V=2\n' + up); await point('rooted', 'v1')
  mkdirSync(`${HOME}/roots/rooted`, { recursive: true })
  writeFileSync(`${HOME}/roots/rooted/compose.yaml`, `services:\n  db:\n    image: ${REG}/rooted:latest\n`)
  d(['compose', '-p', 'rooted', '-f', `${HOME}/roots/rooted/compose.yaml`, 'up', '-d', '--pull', 'always'])
  await point('rooted', 'v2')
  const was = inspect('rooted-db-1').Image
  const start = await srv.api('/api/updates/apply', { id: idOf('rooted-db-1'), background: true })
  const followed = srv.follow(start.body.opId)
  for (let i = 0; i < 60 && !leftovers('rooted-db-1').length; i++) await sleep(250)
  for (const op of ['restart', 'up', 'pull', 'down']) {
    const r = await srv.api('/api/stacks/rooted/action', { op })
    check(`rooted: "${op}" of its stack is refused during the update`, r.status === 409 && /busy/.test(r.body?.statusMessage || ''), `${r.status} ${r.body?.statusMessage}`)
  }
  const { done } = await followed
  check('rooted: updated, only the new one is left', done.ok && inspect('rooted-db-1').Image !== was && inspect('rooted-db-1').State.Running && !leftovers('rooted-db-1').length, done.result?.error)
  const restart = await srv.api('/api/stacks/rooted/action', { op: 'restart' })
  const during = await srv.api('/api/recreate', { id: idOf('rooted-db-1') })
  check('rooted: and no update during a stack action', restart.status === 200 && during.status === 409, `${restart.status} ${during.status} ${during.body?.statusMessage || ''}`)
  await srv.follow(restart.body.opId)
}
// 19. two containers with one image: the second update waits for the first, or the name
// could end up older than what one of them already runs
{
  const up = 'CMD ["sleep","100000"]'
  const was = await setup('twin', up, 'ENV V=2\n' + up)
  tryD(['rm', '-f', 'twin-b']); d(['run', '-d', '--name', 'twin-b', `${REG}/twin:latest`])
  const start = await srv.api('/api/updates/apply', { id: idOf('twin'), background: true })
  const followed = srv.follow(start.body.opId)
  for (let i = 0; i < 60 && !leftovers('twin').length; i++) await sleep(250)
  for (const [path, body] of [['/api/updates/apply', {}], ['/api/recreate', {}]]) {
    const r = await srv.api(path, { id: idOf('twin-b'), ...body })
    check(`twin: ${path} of the other container with this image is refused meanwhile`, r.status === 409 && /hptest\/twin:latest" is busy/.test(r.body?.statusMessage || ''), `${r.status} ${r.body?.statusMessage}`)
  }
  check('twin: both end up on the new version', (await followed).done.ok && (await srv.api('/api/updates/apply', { id: idOf('twin-b') })).status === 200 && inspect('twin').Image === inspect('twin-b').Image && inspect('twin').Image !== was.image)
}
// 20. guards on the request itself
{
  for (const id of ['../images/x', 'default::../../x', { a: 1 }, 'x'.repeat(400)]) {
    const r = await srv.api('/api/updates/apply', { id, background: true })
    check(`bad id ${JSON.stringify(id).slice(0, 30)} is refused`, r.status === 400, String(r.status))
  }
  const anon = await fetch(srv.BASE + '/api/updates/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"x","background":true}' })
  check('signed out: refused', anon.status === 401, String(anon.status))
}
console.log('--- server log'); console.log(srv.log.join('').split('\n').filter((l) => /update|error|warn/i.test(l)).slice(-15).join('\n'))
await srv.stop()
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
