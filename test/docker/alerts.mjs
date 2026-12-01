import { createServer } from 'node:http'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { reset, d, tryD, sleep, HOME, check, results, startServer, inspect } from './rig.mjs'
rmSync(HOME + '/data', { recursive: true, force: true })
reset()

// a webhook receiver that keeps what each channel got
const got = []
const sink = createServer((q, r) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { got.push({ path: q.url, body: b }); r.end('ok') }) }).listen(3399, '127.0.0.1')
const waitFor = async (f, sec = 60) => { for (let i = 0; i < sec * 2; i++) { const v = f(); if (v) return v; await sleep(500) } return null }

mkdirSync(HOME + '/cf', { recursive: true })
writeFileSync(HOME + '/cf/live.yml', 'tunnel: x\ningress:\n  - hostname: tv.example.com\n    service: http://localhost:8096\n  - hostname: app.example.com\n    service: http://byname:80\n  - hostname: labelled.example.com\n    service: http://byname:80\n  - service: http_status:404\n')
let srv = await startServer({ copyFrom: process.cwd() + '/.output', extraEnv: { HOMEPORT_CLOUDFLARED_CONFIG: HOME + '/cf/live.yml' } })
const set = async (o) => { const r = await srv.api('/api/settings', o); if (r.status !== 200) console.log('settings', r.status, r.body?.statusMessage); return r }

// ---- Cloudflare Tunnel from a config file
{
  d(['run', '-d', '--name', 'jellyfin', '-p', '8096:80', 'busybox', 'sleep', '100000'])
  d(['run', '-d', '--name', 'byname', 'busybox', 'sleep', '100000'])
  d(['run', '-d', '--name', 'labelled', '--label', 'traefik.http.routers.l.rule=Host(`labelled.example.com`)', '--label', 'traefik.http.services.l.loadbalancer.server.port=80', 'busybox', 'sleep', '100000'])
  await sleep(1500)
  const r = (await srv.api('/api/services')).body
  const of = (n) => r.services.find((s) => s.name === n)?.domains.map((x) => `${x.domain}|${x.source}|${x.ssl}`).join(',') || ''
  check('tunnel: localhost goes to the container that publishes the port', of('jellyfin') === 'tv.example.com|Cloudflare Tunnel|true', of('jellyfin'))
  check('tunnel: a container name is matched', of('byname') === 'app.example.com|Cloudflare Tunnel|true', of('byname'))
  check('tunnel: the Traefik label keeps its domain', /^labelled\.example\.com\|Traefik\|/.test(of('labelled')), of('labelled'))
  check('tunnel: named as a source', /Cloudflare Tunnel/.test(r.domainProvider || ''), r.domainProvider)
  const t = await srv.api('/api/test/provider', {})
  check('tunnel: the test reports it', t.body.ok && /Cloudflare Tunnel: 2 route/.test(t.body.message), t.body.message)
  // the path is locked by the environment: a typed one is ignored
  const t2 = await srv.api('/api/test/provider', { cloudflaredConfigPath: '/etc/passwd' })
  check('tunnel: a typed path cannot replace the locked one', /Cloudflare Tunnel: 2 route/.test(t2.body.message), t2.body.message)
  await srv.stop()
  srv = await startServer({})
  const t3 = await srv.api('/api/test/provider', { cloudflaredConfigPath: HOME + '/cf/missing.yml' })
  check('tunnel: a missing file says so', !t3.body.ok && /ENOENT/.test(t3.body.message), t3.body.message)
  const t4 = await srv.api('/api/test/provider', { cloudflareAccountId: '0'.repeat(32), cloudflareTunnelId: 'f70ff985-a4ef-4643-bbbc-4a0ed4fc8415', cloudflareApiToken: 'not-a-real-token-0123456789abcdef' })
  check('tunnel: the REAL Cloudflare API refuses a made-up token, with a clear reason', !t4.body.ok && /Cloudflare/.test(t4.body.message) && !/not-a-real-token/.test(t4.body.message), t4.body.message)
  // save + mask + keep + drop
  await set({ cloudflareAccountId: 'a'.repeat(32), cloudflareTunnelId: 't', cloudflareApiToken: 'stored-token-0123456789' })
  const stored = () => JSON.parse(readFileSync(HOME + '/data/settings.json', 'utf8'))
  const view = (await srv.api('/api/settings')).body
  check('tunnel: the token is stored and never sent back', stored().cloudflareApiToken === 'stored-token-0123456789' && view.settings.cloudflareApiToken === '' && view.settings.cloudflareApiTokenSet && !JSON.stringify(view).includes('stored-token'))
  await set({ cloudflareAccountId: 'a'.repeat(32), cloudflareApiToken: '' })
  check('tunnel: a blank token keeps it', stored().cloudflareApiToken === 'stored-token-0123456789')
  await set({ cloudflareAccountId: 'b'.repeat(32), cloudflareApiToken: '' })
  check('tunnel: another account drops it', !stored().cloudflareApiToken)
  await set({ cloudflareAccountId: '', cloudflareTunnelId: '' })
}

// ---- alerts
{
  const chan = (n, preset) => ({ name: n, url: `http://127.0.0.1:3399/${n}`, preset })
  await set({ alertsEnabled: true, alertDebounceSamples: 1, alertCooldownSec: 0, alertTransitions: { down: true, unhealthy: true, recovered: true }, alertChannels: [chan('discord', 'discord'), chan('slack', 'slack'), chan('ntfy', 'ntfy')], alertDisk: false })
  d(['run', '-d', '--name', 'crasher', 'busybox', 'sh', '-c', 'echo "boot ok"; echo "DB_PASSWORD=hunter2 @everyone <!channel>"; sleep 18; echo "FATAL: gave up"; exit 7'])
  // a memory limit it goes over: the kernel kills it
  d(['run', '-d', '--name', 'hungry', '--memory', '20m', '--memory-swap', '20m', 'busybox', 'sh', '-c', 'sleep 18; tail /dev/zero'])
  d(['run', '-d', '--name', 'sick', '--health-cmd', 'test ! -f /bad || (echo "token=abc123 check says no"; exit 1)', '--health-interval', '2s', '--health-retries', '2', 'busybox', 'sh', '-c', 'sleep 18; touch /bad; sleep 100000'])
  const text = (n, chan = 'discord') => got.find((g) => g.path === '/' + chan && g.body.includes(n))?.body
  const crash = await waitFor(() => text('crasher'))
  check('alert: exit code', /crasher is down: exit code 7 \(running → exited\)/.test(crash || ''), crash)
  const oom = await waitFor(() => text('hungry'))
  check('alert: out of memory', /hungry is down: out of memory, exit code 137/.test(oom || ''), oom)
  const sick = await waitFor(() => text('sick'))
  check('alert: health check', /sick is unhealthy: its health check failed \d+ times? in a row/.test(sick || ''), sick)
  check('alert: no app output by default', !got.some((g) => /FATAL|hunter2|says no/.test(g.body)))
  const log1 = (await srv.api('/api/alerts')).body
  check('alert: Activity has the reason', JSON.stringify(log1).includes('out of memory, exit code 137'))

  // with log lines
  got.length = 0
  await set({ alertLogs: true })
  for (const c of ['crasher', 'sick']) tryD(['rm', '-f', c])
  d(['run', '-d', '--name', 'crasher2', 'busybox', 'sh', '-c', 'echo "boot ok"; echo "DB_PASSWORD=hunter2 @everyone <!channel>"; sleep 18; echo "FATAL: gave up"; exit 7'])
  d(['run', '-d', '--name', 'sick2', '--health-cmd', 'test ! -f /bad || (echo "token=abc123 check says no"; echo "connection refused"; exit 1)', '--health-interval', '2s', '--health-retries', '2', 'busybox', 'sh', '-c', 'sleep 18; touch /bad; sleep 100000'])
  const c2 = await waitFor(() => text('crasher2', 'slack') && text('crasher2', 'ntfy') && text('crasher2'))
  check('logs: the lines arrive', /boot ok/.test(c2 || '') && /FATAL: gave up/.test(c2 || ''), c2)
  const all = got.filter((g) => g.body.includes('crasher2')).map((g) => g.body)
  check('logs: the password is masked on every channel', all.length >= 3 && all.every((b) => /DB_PASSWORD=\*\*\*/.test(b) && !/hunter2/.test(b)))
  check('logs: nobody can be pinged', all.every((b) => !/@everyone|<!channel>/.test(b)) && JSON.parse(text('crasher2')).allowed_mentions.parse.length === 0)
  const s2 = await waitFor(() => text('sick2'))
  check('logs: the health check output, masked too', /Health check output:/.test(s2 || '') && /connection refused/.test(s2 || '') && !/abc123/.test(s2 || ''), s2)
  const disk = readFileSync(HOME + '/data/alerts/log.json', 'utf8')
  check('logs: never stored', !/FATAL|boot ok|says no|connection refused/.test(disk) && !/FATAL|boot ok/.test(JSON.stringify((await srv.api('/api/activity')).body)))
  await set({ alertLogs: false })
}

// ---- disk alert
{
  const st = (await srv.api('/api/storage')).body.disks
  console.log('   disks:', JSON.stringify(st))
  check('disk: the Storage page gets the disks', st.length >= 1 && st[0].percent > 0 && st[0].free > 0)
  const pct = st[0].percent
  for (const bad of [49, 100, '', null, 'x']) { const r = await srv.api('/api/settings', { alertDiskPercent: bad }); check(`disk: limit ${JSON.stringify(bad)} is refused`, r.status === 400, String(r.status)) }
  got.length = 0
  if (pct >= 50) {
    await set({ alertDisk: true, alertDiskPercent: Math.min(99, pct) })
    const low = await waitFor(() => got.find((g) => g.path === '/ntfy' && /Main disk/.test(g.body)), 40)
    check('disk: alerts at the limit', /Main disk on homeport's machine is \d+% full, [\d.]+ [GTM]iB free/.test(low?.body || ''), low?.body)
    await sleep(25000)
    check('disk: once, not on every tick', got.filter((g) => g.path === '/ntfy' && /Main disk/.test(g.body)).length === 1, String(got.filter((g) => g.path === '/ntfy' && /Main disk/.test(g.body)).length))
    if (pct + 4 <= 99) {
      const spaceAgain = () => got.find((g) => g.path === '/ntfy' && /has space again/.test(g.body))
      const file = HOME + '/data/alerts/state.json'
      await set({ alertDiskPercent: pct + 4 })
      await sleep(25000)
      check('disk: a higher limit ends the alert, but that is no space', !spaceAgain(), spaceAgain()?.body)
      // an alert for this same limit, with the disk under it by now: that is space again
      await srv.stop()
      const state = JSON.parse(readFileSync(file, 'utf8'))
      check('disk: and it is no longer active', state['disk:main']?.firing === false, JSON.stringify(state['disk:main']))
      state['disk:main'] = { consecutiveBad: 9, firing: true, firedAt: Date.now() - 60_000, lastNotifiedAt: Date.now() - 60_000, limit: pct + 4 }
      writeFileSync(file, JSON.stringify(state))
      srv = await startServer({})
      const okMsg = await waitFor(spaceAgain, 40)
      check('disk: says when there is space again', !!okMsg, okMsg?.body)
    }
  } else console.log(`   SKIPPED: this disk is only ${pct}% full, below the lowest limit (50)`)
  await set({ alertDisk: false })
}

console.log('--- server log'); console.log(srv.log.join('').split('\n').filter((l) => /ERROR|WARN/i.test(l)).slice(-8).join('\n'))
await srv.stop(); sink.close()
console.log(`${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
