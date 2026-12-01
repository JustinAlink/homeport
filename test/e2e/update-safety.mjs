import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boot } from './harness.mjs'
import { fakeDocker } from './fake-docker.mjs'

// Safer updates, alerts, disk space and Cloudflare Tunnels, in the browser and at
// the routes. The rollback runs against a fake Docker (fake-docker.mjs); stacks,
// the cleanup and out-of-memory kills were tried on a real daemon.
const wait = (p, ms) => p.waitForTimeout(ms)
const sse = (...events) => ({ status: 200, contentType: 'text/event-stream', body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') })
const FAILED = 'update failed: it keeps restarting (exit code 3) (rolled back: the previous version is running again)'

// A) the Updates page, with an update that fails
{
  const { BASE, page, check, done } = await boot({ port: 3250, allowErrors: [/ERR_FAILED/] }) // the dropped connection below is on purpose
  await page.request.post(BASE + '/api/settings', { data: { autoUpdateEnabled: true, autoUpdateTargets: ['infra', 'media', 'legacy-app'] } })
  await page.goto(BASE + '/updates', { waitUntil: 'load' })
  const card = (name) => page.locator('main section').filter({ has: page.getByText(name, { exact: true }) }).first()
  await card('legacy-app').waitFor()
  check('auto-update: a new image waits, with the day', await page.getByText(/^Auto-update waits until \w+/).first().waitFor().then(() => true))
  check('auto-update: a rolled-back stack is skipped until a newer image', await card('infra').getByText(/Auto-update skips this: it was rolled back/).isVisible())

  // On a real server the container gets a new id and its pending update can be
  // gone while the new version is checked: the row must stay, and say why it failed.
  await page.route('**/api/updates/apply', (r) => r.fulfill({ json: { opId: 'op-test' } }))
  let body = null
  page.on('request', (r) => { if (r.url().endsWith('/api/updates/apply')) body = r.postDataJSON() })
  await page.route('**/api/updates', async (r) => {
    const res = await r.fetch()
    const json = await res.json()
    for (const [k, e] of Object.entries(json.entries)) if (k.includes('legacy')) e.status = 'current'
    await r.fulfill({ json })
  })
  await page.route('**/api/services', async (r) => {
    const res = await r.fetch()
    const json = await res.json()
    for (const s of json.services) if (s.name === 'legacy-app') s.id = 'new-id'
    await r.fulfill({ json })
  })
  await page.route('**/api/ops/op-test', async (r) => {
    await wait(page, 1500)
    await r.fulfill(sse({ ping: true }, { line: 'Checking that it works…' }, { done: true, ok: false, result: { steps: [], error: FAILED } }))
  })
  await card('legacy-app').getByRole('button', { name: 'Update', exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  check('update: says up front that it can go back', /goes back to its current version/.test(await dialog.innerText()))
  await dialog.getByRole('button', { name: 'Update', exact: true }).click()
  await page.getByText('Starting…').waitFor()
  check('update: shows at once that it started, and the buttons wait', await page.getByRole('button', { name: 'Updating…' }).isDisabled())
  await page.getByText(FAILED).waitFor({ timeout: 8000 })
  check('update: runs in the background (a health check outlasts a proxy timeout)', body?.background === true, JSON.stringify(body))
  await wait(page, 1500)
  check('update: the failed row stays, though its update is gone from the list', await page.getByText(FAILED).isVisible() && await card('legacy-app').getByRole('button', { name: 'Update', exact: true }).isEnabled())

  // a dropped connection is not a failure: the update goes on at the server
  await page.unroute('**/api/ops/op-test')
  await page.route('**/api/ops/op-test', (r) => r.abort())
  await card('legacy-app').getByRole('button', { name: 'Update', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Update', exact: true }).click()
  check('update: a lost connection says it may still be running', await page.getByText(/Lost the connection\. The update may still be running/).first().waitFor().then(() => true))
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 }); await wait(page, 400)
    check(`updates: no sideways scroll at ${width}`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  await done()
}

// B) a real (demo) update end to end, the Activity page, the disks
{
  const { BASE, page, check, done } = await boot({ port: 3251 })
  const start = await (await page.request.post(BASE + '/api/updates/apply', { data: { id: 'demo-0', image: 'jellyfin/jellyfin:10.9.6', background: true } })).json()
  const stream = await (await page.request.get(`${BASE}/api/ops/${start.opId}`)).text()
  check('background update: the last event carries the steps', /"done":true,"ok":true,"result":\{"steps":\[.*"check it works"/.test(stream), stream.slice(-200))
  const plain = await (await page.request.post(BASE + '/api/updates/apply', { data: { id: 'demo-0', image: 'x' } })).json()
  check('without background, a script still gets the plain answer', plain.ok === true && plain.steps.some((s) => s.step === 'check it works') && !plain.opId)

  await page.goto(BASE + '/activity', { waitUntil: 'load' })
  await page.getByText('Main disk is 92% full').waitFor()
  const act = await page.locator('main').innerText()
  check('activity: disk, cleanup and container updates', /Main disk is 92% full, 19\.0 GiB free/.test(act) && /Cleanup: removed 3 images/.test(act) && /update container demo finished/.test(act))
  check('activity: a container update never links to a stack of that name', (await page.locator('main a[href="/stacks/demo"]').count()) === 0)

  await page.goto(BASE + '/storage', { waitUntil: 'load' })
  await page.getByRole('meter', { name: 'Main disk used' }).waitFor()
  check('storage: how full each disk is, in a unit that fits', await page.getByRole('meter', { name: 'Main disk used' }).getAttribute('aria-valuenow') === '92' && /1\.5 TiB free of 3\.6 TiB/.test(await page.locator('main').innerText()))
  await done()
}

// C) settings: what is refused, and the Cloudflare token
{
  const { BASE, page, check, done, dataDir } = await boot({ port: 3252 })
  const save = (data) => page.request.post(BASE + '/api/settings', { data })
  const stored = () => JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'))
  for (const v of ['', null, -1, 31, '3']) check(`wait for new images: ${JSON.stringify(v)} is refused (an empty field must not turn it off)`, (await save({ autoUpdateMinAgeDays: v })).status() === 400)
  for (const v of ['', 49, 100]) check(`disk alert: ${JSON.stringify(v)} is refused`, (await save({ alertDiskPercent: v })).status() === 400)
  const s0 = (await (await page.request.get(BASE + '/api/settings')).json()).settings
  check('defaults: 3 days, disk alert on at 90, everything that deletes or shares is off', s0.autoUpdateMinAgeDays === 3 && s0.alertDisk === true && s0.alertDiskPercent === 90 && !s0.cleanupImages && !s0.cleanupBuildCache && !s0.alertLogs, JSON.stringify([s0.autoUpdateMinAgeDays, s0.alertDisk, s0.alertDiskPercent]))

  await page.goto(BASE + '/settings?tab=proxy', { waitUntil: 'load' })
  await page.getByLabel('Account ID').fill('a'.repeat(32))
  await page.getByLabel('Tunnel ID').fill('f70ff985-a4ef-4643-bbbc-4a0ed4fc8415')
  await page.getByLabel('API token').fill('cf-secret-0123456789abcdef')
  await page.getByRole('button', { name: /^Save/ }).first().click()
  await page.getByText('Settings saved').first().waitFor()
  check('tunnel: the token is stored, and its field is empty again', stored().cloudflareApiToken === 'cf-secret-0123456789abcdef' && (await page.getByLabel('API token').inputValue()) === '')
  await page.reload({ waitUntil: 'load' })
  await page.getByText('A token is stored; leave empty to keep it.').waitFor()
  check('tunnel: the token never comes back to the browser', !(await (await page.request.get(BASE + '/api/settings')).text()).includes('cf-secret'))
  await save({ cloudflareAccountId: 'a'.repeat(32), cloudflareApiToken: '' })
  check('tunnel: a blank token keeps the stored one', stored().cloudflareApiToken === 'cf-secret-0123456789abcdef')
  await save({ cloudflareAccountId: 'b'.repeat(32), cloudflareApiToken: '' })
  check('tunnel: another account drops it', !stored().cloudflareApiToken)

  await page.goto(BASE + '/settings?tab=updates#cleanup', { waitUntil: 'load' })
  await page.getByRole('heading', { name: 'Disk cleanup' }).waitFor()
  check('cleanup: promises what it never removes', /never removes volumes, containers or images that still have a name/.test(await page.locator('#cleanup').innerText()))
  await done()
}

// D) every changed route, as nobody and as a read-only user
{
  const { BASE, page, ctx, check, done } = await boot({ port: 3253 })
  const op = (await (await page.request.post(BASE + '/api/updates/apply', { data: { id: 'demo-0', image: 'x', background: true } })).json()).opId
  await page.request.post(BASE + '/api/users', { data: { username: 'reader', password: 'viewer-pass-123' } })
  const writes = [
    ['/api/updates/apply', { id: 'demo-0', background: true }],
    ['/api/updates/switch', { id: 'demo-0', tag: '1.0', background: true }],
    ['/api/stacks/media/action', { op: 'pull' }],
    ['/api/stacks/media/delete', {}],
    ['/api/settings', { cleanupImages: true, alertLogs: true, autoUpdateMinAgeDays: 0 }],
    ['/api/test/provider', { cloudflaredConfigPath: '/etc/passwd' }],
    ['/api/updates/check', {}],
    ['/api/control', { id: 'demo-0', action: 'restart' }],
    ['/api/restart-policy', { id: 'demo-0', policy: 'always' }],
    ['/api/resources', { id: 'demo-0', cpus: 1 }],
    ['/api/env', { id: 'demo-0', env: [] }],
    ['/api/recreate', { id: 'demo-0' }],
    ['/api/networks/connect', { id: 'demo-0', network: 'bridge' }],
    ['/api/networks/disconnect', { id: 'demo-0', network: 'bridge' }],
    ['/api/containers/file', { id: 'demo-0', root: '/', path: 'x', content: 'x' }, 'PUT'],
  ]
  const reads = ['/api/updates', '/api/storage', '/api/activity', `/api/ops/${op}`]
  await ctx.clearCookies()
  const send = ([path, data, method = 'POST']) => page.request.fetch(BASE + path, { method, data })
  for (const w of writes) check(`signed out: writing ${w[0]} is refused`, (await send(w)).status() === 401)
  for (const path of [...reads, '/api/settings']) check(`signed out: GET ${path} is refused`, (await page.request.get(BASE + path)).status() === 401)

  const login = await page.request.post(BASE + '/api/auth/login', { data: { username: 'reader', password: 'viewer-pass-123' } })
  check('the read-only user signs in', login.status() === 200, String(login.status()))
  for (const w of writes) check(`read-only user: writing ${w[0]} is refused`, (await send(w)).status() === 403)
  check('read-only user: settings (with the token flags) stay closed', (await page.request.get(BASE + '/api/settings')).status() === 403)
  for (const path of reads) check(`read-only user: GET ${path} works, as before`, (await page.request.get(BASE + path)).status() === 200)
  await done()
}

// E) a container update that fails, on a fake Docker: the rollback itself, and
// that switching logs off also keeps the failed version's log from viewers
for (const logs of [true, false]) {
  const docker = fakeDocker(3259)
  const { BASE, page, ctx, check, done } = await boot({
    port: logs ? 3254 : 3255,
    env: { HOMEPORT_DEMO: 'false', DOCKER_HOST: 'tcp://127.0.0.1:3259', HOMEPORT_LOGS: String(logs), HOMEPORT_PING: 'false', HOMEPORT_ALLOW_STACKS: 'false', HOMEPORT_ALLOW_CONTROL: 'true', HOMEPORT_ALLOW_CONTAINER_FILES: 'true' },
  })
  const when = logs ? 'logs on' : 'logs off'
  await page.request.post(BASE + '/api/users', { data: { username: 'reader', password: 'viewer-pass-123' } })
  const started = await page.request.post(BASE + '/api/updates/apply', { data: { id: 'default::old1', background: true } })
  const { opId } = await started.json()
  for (let i = 0; i < 40 && !docker.log.some((l) => l.startsWith('POST /containers/new1/start')); i++) await wait(page, 250)
  if (logs) {
    // started again now, the old container would write to the same data as the new one
    const send = (path, data, method = 'POST') => page.request.fetch(BASE + path, { method, data })
    const attempts = [
      ...['start', 'restart', 'stop', 'remove'].map((action) => ['/api/control', { id: 'default::old1', action }]),
      ['/api/control', { id: `default::${docker.state().containers.find((c) => c.Id === 'old1').Name.slice(1)}`, action: 'start' }],
      ['/api/restart-policy', { id: 'default::old1', policy: 'always' }],
      ['/api/resources', { id: 'default::old1', cpus: 1 }],
      ['/api/containers/file', { id: 'default::old1', root: '/', path: 'x', content: 'x' }, 'PUT'],
      ['/api/updates/check', {}],
    ]
    const before = docker.log.length
    for (const a of attempts) {
      const r = await send(...a)
      check(`during an update: ${a[0]} ${a[1].action ?? ''} gets a 409 that says why`, r.status() === 409 && /being replaced|update is running/.test((await r.json()).statusMessage), `${r.status()} ${await r.text()}`)
    }
    check('during an update: none of that reached the old container', !docker.log.slice(before).some((l) => l.includes('old1')), docker.log.slice(before).join(' | '))
    await page.goto(`${BASE}/services/default::new1`, { waitUntil: 'load' })
    check('during an update: the new container can still be stopped or restarted', await page.getByRole('button', { name: 'Restart', exact: true }).waitFor().then(() => page.getByRole('button', { name: 'Restart', exact: true }).isEnabled()))
  }
  docker.fail()
  const admin = await (await page.request.get(`${BASE}/api/ops/${opId}`)).text()
  if (logs) {
    const { tag, containers } = docker.state()
    const i = (re) => docker.log.findIndex((l) => re.test(l))
    check('rollback: the old container is back under its name, running, with its restart policy', containers.length === 1 && containers[0].Id === 'old1' && containers[0].Name === '/app' && containers[0].running && containers[0].policy === 'unless-stopped', JSON.stringify(containers))
    check('rollback: Docker could not restart the old one meanwhile', i(/^POST \/containers\/old1\/update/) >= 0 && i(/^POST \/containers\/old1\/update/) < i(/^POST \/containers\/new1\/start/), docker.log.join(' | '))
    check('rollback: the failed one was stopped before it was removed', i(/^POST \/containers\/new1\/stop/) >= 0 && i(/^POST \/containers\/new1\/stop/) < i(/^DELETE \/containers\/new1/))
    check('rollback: the image name means the old version again', tag === 'sha256:v1', tag)
    check('rollback: reported, with the reason', /"ok":false/.test(admin) && /its health check fails \(rolled back: the previous version is running again\)/.test(admin), admin.slice(-300))
  }
  await ctx.clearCookies()
  check(`${when}: signed out, the operation is refused`, (await page.request.get(`${BASE}/api/ops/${opId}`)).status() === 401)
  await page.request.post(BASE + '/api/auth/login', { data: { username: 'reader', password: 'viewer-pass-123' } })
  const res = await page.request.get(`${BASE}/api/ops/${opId}`)
  const seen = await res.text()
  check(`${when}: a viewer ${logs ? 'sees the log of the failed version, as on its Logs tab' : 'gets the result without a line of the log'}`, res.status() === 200 && /rolled back/.test(seen) && seen.includes('secret-from-the-log') === logs && admin.includes('secret-from-the-log') === logs, seen.slice(-250))
  check(`${when}: the same rule as the logs route`, (await page.request.get(`${BASE}/api/logs?id=default::old1&format=text&follow=0`)).status() === (logs ? 200 : 403))
  await done()
  docker.close()
}

// F) what can happen during a long download
for (const [what, duringPull] of [
  ['a download that fails halfway', () => 'write /var/lib/docker/tmp: no space left on device'],
  ['an app stopped meanwhile, for a backup', (old) => { old.running = false }],
]) {
  const docker = fakeDocker(3260, { duringPull })
  const { BASE, page, check, done } = await boot({ port: 3257, env: { HOMEPORT_DEMO: 'false', DOCKER_HOST: 'tcp://127.0.0.1:3260', HOMEPORT_PING: 'false', HOMEPORT_UPDATE_CHECK: 'false', HOMEPORT_ALLOW_STACKS: 'false' } })
  const res = await page.request.post(BASE + '/api/updates/apply', { data: { id: 'default::old1' } })
  const text = await res.text()
  const { tag, containers } = docker.state()
  const started = docker.log.filter((l) => /\/start$/.test(l))
  if (what.startsWith('a download')) {
    check(`${what}: reported, and the app was never touched`, res.status() === 502 && text.includes('no space left on device') && tag === 'sha256:v1' && containers.length === 1 && containers[0].running && !docker.log.some((l) => l.includes('/containers/')), `${res.status()} ${text.slice(0, 200)} ${docker.log.join(' | ')}`)
  } else {
    check(`${what}: updated, and neither version is started`, res.status() === 200 && containers.length === 1 && containers[0].Id === 'new1' && !containers[0].running && !started.length, `${res.status()} ${JSON.stringify(containers)} ${docker.log.join(' | ')}`)
  }
  await done()
  docker.close()
}

// G) the Cloudflare account set by the environment: saving the page keeps the token
{
  const { BASE, page, check, done, dataDir } = await boot({ port: 3256, env: { HOMEPORT_CLOUDFLARE_ACCOUNT_ID: 'c'.repeat(32) } })
  await page.request.post(BASE + '/api/settings', { data: { cloudflareAccountId: '', cloudflareApiToken: 'cf-secret-0123456789abcdef' } })
  await page.request.post(BASE + '/api/settings', { data: { cloudflareAccountId: '', cloudflareApiToken: '' } })
  check('tunnel: with the account in the environment, a save keeps the token', JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')).cloudflareApiToken === 'cf-secret-0123456789abcdef')
  await done()
}
