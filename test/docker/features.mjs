// The everyday features (logs, stats, terminal, files, networks, storage...), which
// the fake Docker in test/e2e answers the way we expect a daemon to. Here a real
// Docker answers, or a real Podman (npm run test:podman).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { HOME, PODMAN, REG, check, d, env, inspect, point, publish, reset, results, sleep, startRegistry, startServer, tryD } from './rig.mjs'

const idOf = (name) => `default::${inspect(name).Id}`
const wait = async (fn, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { const v = await fn().catch(() => null); if (v) return v } return null }
const short = (v) => JSON.stringify(v)?.slice(0, 260)
/** One feature: whatever goes wrong in it is its own failure, and the next ones still run. */
const feature = async (name, fn) => { try { await fn((what, ok, extra) => check(`${name}: ${what}`, !!ok, ok ? '' : short(extra))) } catch (e) { check(`${name}: ran to the end`, false, String(e.message).slice(0, 260)) } }

reset()
startRegistry(); await sleep(3000)
for (const dir of ['data', 'stacks']) rmSync(`${HOME}/${dir}`, { recursive: true, force: true })
const socket = PODMAN ? env.DOCKER_HOST.slice('unix://'.length) : '/var/run/docker.sock'
publish('app', 'v1', 'FROM busybox\nENV GREETING=hi\nEXPOSE 80\nCMD ["sh","-c","echo started; echo oops >&2; mkdir -p /www; echo hello > /www/index.html; exec httpd -f -p 80 -h /www"]')
publish('app', 'v2', 'FROM busybox\nENV GREETING=hi\nEXPOSE 80\nCMD ["sh","-c","mkdir -p /www; echo v2 > /www/index.html; exec httpd -f -p 80 -h /www"]')
await point('app', 'v1')
d(['pull', '-q', `${REG}/app:latest`])
d(['network', 'create', 'hp-front'])
d(['run', '-d', '--name', 'web', '--network', 'hp-front', '-p', '127.0.0.1:18099:80', '-v', 'hp-web:/data', '--restart', 'unless-stopped',
  '--health-cmd', 'wget -qO- http://127.0.0.1/ || exit 1', '--health-interval', '2s', `${REG}/app:latest`])
d(['run', '-d', '--name', 'boss', '-p', '18098:80', '-v', `${socket}:${PODMAN ? '/run/podman/podman.sock' : socket}`, `${REG}/app:latest`])
d(['run', '-d', '--name', 'idle', 'busybox', 'sleep', '100000'])
// writes a file when asked to stop: a restart that kills it at once (Podman before 2.42.0) leaves none
const SAVER = "trap 'echo saved > /data/f; exit 0' TERM; while :; do sleep 1; done"
d(['run', '-d', '--name', 'saver', '-v', 'hp-save:/data', 'busybox', 'sh', '-c', SAVER])
d(['volume', 'create', 'hp-unused'])

const srv = await startServer({ copyFrom: process.cwd() + '/.output', extraEnv: { HOMEPORT_ALLOW_TERMINAL: 'true', HOMEPORT_ALLOW_CONTAINER_FILES: 'true' } })
const { api, BASE, cookie } = srv
const service = async (name) => (await api('/api/services')).body.services.find((s) => s.name === name)
const text = async (path) => { const r = await fetch(BASE + path, { headers: { cookie } }); return r.text() }

await feature('connection', async (is) => {
  const r = await api('/api/test/docker', {}); is('the connection test passes', r.body?.hosts?.[0]?.ok, r.body)
  // Docker Hub's 403 for the made-up image counted as the proxy's no before 2.42.0
  const p = await api('/api/test/capabilities', {})
  is('every permission is found to be there', Object.entries(p.body?.hosts?.[0]?.probes ?? { x: 0 }).every(([, v]) => v === 'allowed'), p.body)
})
await feature('list', async (is) => {
  const s = await wait(async () => { const w = await service('web'); return w?.health === 'healthy' ? w : null }) ?? await service('web')
  is('healthy', s.health === 'healthy', [s.health, s.statusText])
  is('running, with how long', s.state === 'running' && /^Up /.test(s.statusText), [s.state, s.statusText])
  is('the image as it was named', s.image === `${REG}/app:latest`, s.image)
  is('the published port and its address', s.ports?.some((p) => p.hostPort === 18099 && p.containerPort === 80 && p.addrs?.includes('127.0.0.1')), s.ports)
  is('its network', s.networks?.includes('hp-front') ?? false, Object.keys(s).join())
  // Podman lists the full name: fine, just longer
  is('the image name as the engine lists it', (PODMAN ? /^docker\.io\/library\/busybox:latest$/ : /^busybox(:latest)?$/).test((await service('idle')).image), (await service('idle')).image)
})
await feature('exposure', async (is) => {
  const r = await api('/api/exposure'); const boss = JSON.stringify(r.body).match(/\{[^{}]*"name":"boss".*?"findings":\[.*?\]\s*\}/)?.[0] ?? JSON.stringify(r.body)
  is('an app that controls the daemon is found', (await service('boss')).dockerSocket === true || /socket/i.test(boss), boss)
})
await feature('logs', async (is) => {
  const t = await text(`/api/logs?id=${idOf('web')}&format=text`); is('both outputs, with times', /\d{4}-\d\d-\d\dT.*started/.test(t) && /oops/.test(t), t)
  const ctl = new AbortController(); const r = await fetch(`${BASE}/api/logs?id=${idOf('web')}&tail=10`, { headers: { cookie }, signal: ctl.signal })
  let got = ''; const timer = setTimeout(() => ctl.abort(), 8000)
  try { for await (const c of r.body) { got += new TextDecoder().decode(c); if (got.includes('started')) break } } catch {} finally { clearTimeout(timer); ctl.abort() }
  is('live', got.includes('started'), got)
})
await feature('stats', async (is) => {
  const r = (await api('/api/stats?live=1')).body; const s = r?.containers?.[idOf('web')] ?? Object.values(r?.containers ?? {}).find((c) => c.id === idOf('web') || c.name === 'web')
  is('memory in use', JSON.stringify(s ?? null).match(/"mem[a-zA-Z]*":(\d+)/)?.[1] > 0, s ?? r)
  is('the machine has its cores and memory', /"(cpus|ncpu|cores)":[1-9]/i.test(JSON.stringify(r?.host)), r?.host)
})
await feature('terminal', async (is) => {
  const ws = new WebSocket(`${BASE.replace('http', 'ws')}/api/terminal?id=${idOf('web')}&name=web`, { headers: { cookie, origin: BASE } })
  let out = ''; ws.binaryType = 'arraybuffer'
  ws.onmessage = (m) => { out += typeof m.data === 'string' ? m.data : new TextDecoder().decode(m.data) }
  await new Promise((r, no) => { ws.onopen = r; ws.onerror = () => no(new Error('no connection')) })
  await sleep(1500); ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }))
  ws.send(JSON.stringify({ type: 'input', data: 'echo sum-$((40+2)); stty size\n' }))
  await wait(async () => /sum-42/.test(out), 6000); await sleep(500); ws.close()
  is('a shell answers', /sum-42/.test(out), out); is('it has the size of the window', /30 100/.test(out), out)
})
await feature('files', async (is) => {
  const id = idOf('web')
  const list = await api(`/api/containers/files?id=${id}&root=/www`); is('listed', list.body?.entries?.some((e) => e.name === 'index.html'), list)
  const put = await api('/api/containers/file', { id, root: '/www', path: 'index.html', content: 'changed' }, 'PUT'); is('saved', put.status === 200, put)
  is('and changed in the container', tryD(['exec', 'web', 'cat', '/www/index.html']) === 'changed', tryD(['exec', 'web', 'cat', '/www/index.html']))
  const get = await api(`/api/containers/file?id=${id}&root=/www&path=index.html`); is('read back', get.body?.content === 'changed', get)
})
await feature('events', async (is) => {
  const ctl = new AbortController(); const r = await fetch(`${BASE}/api/events`, { headers: { cookie }, signal: ctl.signal })
  let got = ''; const reading = (async () => { try { for await (const c of r.body) got += new TextDecoder().decode(c) } catch {} })()
  await sleep(1500); d(['restart', '-t', '0', 'idle']); await wait(async () => got.includes('refresh'), 8000); ctl.abort(); await reading
  is('a change shows at once', got.includes('refresh'), got)
})
await feature('control', async (is) => {
  const id = idOf('idle')
  for (const [action, state] of [['stop', 'exited'], ['stop', 'exited'], ['start', 'running'], ['restart', 'running']]) {
    const r = await api('/api/control', { id, action }); const now = inspect('idle').State.Status
    is(`${action} (it is ${state} afterwards)`, now === state && [200, 304].includes(r.status), [r.status, r.body?.statusMessage, now])
  }
  const r = await api('/api/control', { id: idOf('saver'), action: 'restart' })
  is('a restart gives the app time to save', r.status === 200 && tryD(['exec', 'saver', 'cat', '/data/f']).trim() === 'saved', [r.status, tryD(['exec', 'saver', 'cat', '/data/f'])])
})
await feature('restart policy', async (is) => {
  const r = await api('/api/restart-policy', { id: idOf('idle'), policy: 'always' }); const now = inspect('idle').HostConfig.RestartPolicy
  is('changed', r.status === 200 && now.Name === 'always', [r, now])
  const g = await api(`/api/restart-policy?id=${idOf('idle')}`); is('read', g.body?.policy === 'always', g)
})
await feature('limits', async (is) => {
  const r = await api('/api/resources', { id: idOf('idle'), memory: '128m', cpus: 0.5 })
  const g = await api(`/api/resources?id=${idOf('idle')}`)
  is('changed', r.status === 200, r); is('read', g.body?.memory === 128 * 1048576 && g.body?.cpuQuota / g.body?.cpuPeriod === 0.5, g)
  is('in force', /^134217728/.test(tryD(['exec', 'idle', 'cat', '/sys/fs/cgroup/memory.max'])), tryD(['exec', 'idle', 'cat', '/sys/fs/cgroup/memory.max']))
})
await feature('networks', async (is) => {
  const name = 'hp-made'; const list = async () => (await api('/api/networks')).body?.networks ?? []
  const front = (await list()).find((n) => n.name === 'hp-front'); is('who is on it', JSON.stringify(front ?? null).includes('web'), front)
  const c = await api('/api/networks/create', { name, subnet: '10.213.77.0/24' }); is('created', c.status === 200 && JSON.stringify((await list()).find((n) => n.name === name) ?? null).includes('10.213.77.0/24'), [c, (await list()).find((n) => n.name === name)])
  const on = await api('/api/networks/connect', { network: name, id: idOf('web') }); is('connected', on.status === 200 && inspect('web').NetworkSettings.Networks[name], on)
  const off = await api('/api/networks/disconnect', { network: name, id: idOf('web') }); is('disconnected', off.status === 200 && !inspect('web').NetworkSettings.Networks[name], off)
  const rm = await api('/api/networks/remove', { name }); is('removed', rm.status === 200 && !(await list()).some((n) => n.name === name), rm)
})
await feature('storage', async (is) => {
  const s = (await api('/api/storage')).body; const vol = s?.volumes?.find((v) => v.name === 'hp-web')
  is('who uses a volume', vol?.attached?.some((a) => a.name === 'web'), vol ?? s)
  is('when it was made', vol?.createdAt > 0, vol)
  is('an unused one', s?.volumes?.find((v) => v.name === 'hp-unused')?.attached?.length === 0, s?.volumes)
  const img = s?.images?.find((i) => i.ref === `${REG}/app:latest`); is('who uses an image, and its size', img?.attached?.some((a) => a.name === 'web') && img.size > 0, img ?? s?.images)
  const sizes = await api('/api/storage/sizes'); is('how big the volumes are', typeof sizes.body?.sizes?.['hp-web'] === 'number', sizes)
  const used = await api('/api/storage/volumes/remove', { name: 'hp-web' }); is('one in use stays', used.status === 400 && tryD(['volume', 'ls', '-q']).includes('hp-web'), used)
  const rm = await api('/api/storage/volumes/remove', { name: 'hp-unused' }); is('an unused one is removed', rm.status === 200 && !tryD(['volume', 'ls', '-q']).includes('hp-unused'), rm)
})
await feature('updates', async (is) => {
  const of = async () => Object.entries((await api('/api/updates')).body.entries).find(([k]) => k.includes('/app:latest'))?.[1]
  await srv.checkNow(); is('up to date', (await of())?.status === 'current', await of())
  await point('app', 'v2'); await srv.checkNow(); is('a new version is found', (await of())?.status === 'update', await of())
  const before = inspect('web').Image; const r = await api('/api/updates/apply', { id: idOf('web') })
  is('installed', r.status === 200 && inspect('web').Image !== before, [r.status, r.body?.statusMessage, r.body?.data?.steps ?? r.body?.steps])
  is('with its volume, port, policy and network', (() => { const c = inspect('web'); return c.Mounts.some((m) => m.Name === 'hp-web') && c.HostConfig.PortBindings['80/tcp']?.[0]?.HostPort === '18099' && c.HostConfig.RestartPolicy.Name === 'unless-stopped' && !!c.NetworkSettings.Networks['hp-front'] })(), inspect('web').HostConfig)
  is('nothing left over', !d(['ps', '-a', '--format', '{{.Names}}']).includes('-old-'), d(['ps', '-a', '--format', '{{.Names}}']))
})
await feature('environment', async (is) => {
  const before = (await api(`/api/env?id=${idOf('web')}`)).body
  const r = await api('/api/env', { id: idOf('web'), env: [{ key: 'GREETING', value: 'hello' }] })
  is('changed', r.status === 200 && inspect('web').Config.Env.includes('GREETING=hello'), [before, r.status, r.body?.statusMessage, r.body?.data?.steps])
  const again = await api('/api/recreate', { id: idOf('web') }); is('kept when recreated', again.status === 200 && inspect('web').Config.Env.includes('GREETING=hello'), again)
})
await feature('stack', async (is) => {
  mkdirSync(`${HOME}/stacks/duo`, { recursive: true })
  writeFileSync(`${HOME}/stacks/duo/compose.yaml`, `services:\n  db:\n    image: busybox\n    command: sleep 100000\n    volumes: [dbdata:/data]\n    healthcheck: { test: ["CMD", "true"], interval: 1s }\n  app:\n    image: busybox\n    command: ${JSON.stringify(['sh', '-c', SAVER])}\n    depends_on: { db: { condition: service_healthy } }\n    volumes: [appdata:/data]\nvolumes: { dbdata: {}, appdata: {} }\n`)
  const act = async (op) => { const r = await api('/api/stacks/duo/action', { op }); return r.body?.opId ? srv.follow(r.body.opId) : { lines: [short(r)], done: null } }
  const names = () => d(['ps', '--filter', 'label=com.docker.compose.project=duo', '--format', '{{.Names}}']).split('\n').filter(Boolean).length
  const up = await act('up'); is('up, in order', names() === 2, up)
  is('its containers are grouped', (await service('duo-app-1'))?.stack === 'duo' || JSON.stringify(await service('duo-app-1') ?? null).includes('"duo"'), await service('duo-app-1'))
  // a service saved but never started: a restart that stops everything first couldn't start again
  writeFileSync(`${HOME}/stacks/duo/compose.yaml`, readFileSync(`${HOME}/stacks/duo/compose.yaml`, 'utf8').replace('\nvolumes:', '\n  later:\n    image: busybox\n    command: sleep 100000\nvolumes:'))
  const restart = await act('restart'); is('restarted, with a service that never ran in the file', names() === 2, restart)
  is('and its apps had time to save', tryD(['exec', 'duo-app-1', 'cat', '/data/f']).trim() === 'saved', tryD(['exec', 'duo-app-1', 'cat', '/data/f']))
  const down = await act('down'); is('down, and its data stays', names() === 0 && d(['volume', 'ls', '-q']).includes('duo_dbdata'), down)
})
await feature('remove', async (is) => {
  const r = await api('/api/control', { id: idOf('idle'), action: 'remove' }); is('removed', r.status === 200 && /ERR/.test(tryD(['inspect', 'idle'])), r)
})
console.log('--- warnings in the log:\n' + ([...new Set(srv.log.join('').split('\n').filter((l) => /WARN|ERROR/i.test(l)))].slice(0, 15).join('\n') || 'none'))
await srv.stop()
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
