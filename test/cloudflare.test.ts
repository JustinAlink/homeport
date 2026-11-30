import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchTunnelRoutes, parseIngress, readTunnelFile, readTunnelRoutes, tunnelConfigured, withoutKnown } from '../server/utils/providers/cloudflare.ts'
import { joinRoutes } from '../server/utils/providers/join-core.ts'
import { keptToken } from '../server/utils/host-secrets-core.ts'
import { routeAccess } from '../shared/utils/exposure.ts'

const api = { configPath: '', accountId: '023e105f4ecef8ad9ca31a8372d0c353', tunnelId: 'f70ff985-a4ef-4643-bbbc-4a0ed4fc8415', token: 'cf-test-token-0123456789abcdef' }
const reply = (status: number, body: unknown) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const ok = (ingress: unknown, source = 'cloudflare') => ({ success: true, errors: [], result: { source, config: { ingress } } })
const brief = (routes: ReturnType<typeof parseIngress>) => routes.map((r) => `${r.domains[0]} ${r.upstreamHost}:${r.upstreamPort}`)

test('ingress: websites only, one route per hostname', () => {
  const routes = parseIngress([
    { hostname: 'App.Example.com', service: 'http://app:8080' },
    { hostname: 'secure.example.com', service: 'https://secure' },
    { hostname: 'local.example.com', service: 'http://localhost:8096' },
    { hostname: 'host.example.com', service: 'http://host.docker.internal:9000' },
    { hostname: 'ssh.example.com', service: 'ssh://localhost:22' },
    { hostname: 'sock.example.com', service: 'unix:/run/app.sock' },
    { hostname: 'hello.example.com', service: 'hello_world' },
    { hostname: 'gone.example.com', service: 'http_status:404' },
    { hostname: 'bare.example.com', service: 'localhost:8000' }, // cloudflared refuses a service without a scheme
    { hostname: 'bad host/<x>', service: 'http://app:1' },
    { hostname: '*.example.com', service: 'http://traefik:80' }, // no address to open
    { service: 'http_status:404' },
    null,
  ])
  assert.deepEqual(brief(routes), ['app.example.com app:8080', 'secure.example.com secure:443', 'local.example.com 127.0.0.1:8096', 'host.example.com 127.0.0.1:9000'])
  assert.ok(routes.every((r) => r.ssl && r.source === 'Cloudflare Tunnel'))
  for (const junk of [undefined, null, {}, 'x']) assert.deepEqual(parseIngress(junk), [])
})

test('ingress: the rule without a path is the site, otherwise the first rule counts', () => {
  const site = (...rules: [string | undefined, string][]) => brief(parseIngress(rules.map(([path, service]) => ({ hostname: 'a.example.com', path, service }))))
  assert.deepEqual(site(['/api', 'http://api:1'], [undefined, 'http://web:2'], ['', 'http://later:3']), ['a.example.com web:2'])
  assert.deepEqual(site(['/api', 'http://api:1'], ['/img', 'http://img:2']), ['a.example.com api:1'])
})

// each expectation checked against cloudflared 2026.11.2 (tunnel ingress rule <url>)
test('ingress: a wildcard above a hostname takes its traffic, one below it does not', () => {
  const app = { hostname: 'app.example.com', service: 'http://app:1' }
  const wild = { hostname: '*.example.com', service: 'http://traefik:80' }
  assert.deepEqual(brief(parseIngress([wild, app])), ['app.example.com traefik:80'])
  assert.deepEqual(brief(parseIngress([app, wild])), ['app.example.com app:1'])
  // deeper names match too, the bare domain does not
  assert.deepEqual(brief(parseIngress([wild, { ...app, hostname: 'a.b.example.com' }])), ['a.b.example.com traefik:80'])
  assert.deepEqual(brief(parseIngress([wild, { ...app, hostname: 'example.com' }])), ['example.com app:1'])
  // the hostname only has a path of its own: the site is whatever answers the rest
  assert.deepEqual(brief(parseIngress([{ ...app, path: '/api' }, { service: 'http://web:2' }])), ['app.example.com web:2'])
  // the first match is not a website: a later website rule never gets the traffic
  assert.deepEqual(brief(parseIngress([{ ...app, service: 'ssh://localhost:22' }, app])), [])
})

test('a localhost service lands on the container that publishes the port', () => {
  const routes = parseIngress([{ hostname: 'tv.example.com', service: 'http://localhost:8096' }])
  const { domainsById, unmatched } = joinRoutes(routes, [{ id: 'x', name: 'other', ports: [{ hostPort: 80 }] }, { id: 'j', name: 'jellyfin', ports: [{ hostPort: 8096 }] }])
  assert.deepEqual([...domainsById.keys()], ['j'])
  assert.equal(unmatched.length, 0)
})

test('another source that knows a domain wins: a tunnel often just points at the proxy', () => {
  const tunnel = parseIngress([{ hostname: 'app.example.com', service: 'http://npm:80' }, { hostname: 'only.example.com', service: 'http://app:1' }])
  const npm = [{ domains: ['App.example.com'], upstreamHost: 'app', upstreamPort: 8080, ssl: true }]
  assert.deepEqual(brief(withoutKnown(tunnel, npm)), ['only.example.com app:1'])
})

test('config file: readable reasons when it gives nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hp-cf-'))
  const file = join(dir, 'config.yml')
  try {
    writeFileSync(file, 'tunnel: abc\ningress:\n  - hostname: "app.example.com"\n    service: http://app:80\n  - service: http_status:404\n')
    assert.deepEqual(brief(readTunnelFile(file)), ['app.example.com app:80'])
    writeFileSync(file, 'tunnel: abc\ncredentials-file: /x.json\n')
    assert.throws(() => readTunnelFile(file), /has no ingress rules.*use the API/)
    writeFileSync(file, 'a: [')
    assert.throws(() => readTunnelFile(file), /not valid YAML/)
    assert.throws(() => readTunnelFile(join(dir, 'missing.yml')), /ENOENT.*mounted/)
    assert.throws(() => readTunnelFile('/dev/zero'), /not a config file/)
    assert.throws(() => readTunnelFile(dir), /not a config file/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('API: asks Cloudflare only, with the token in the header and no redirects', async () => {
  let call: { url: string; init: RequestInit } | null = null
  const routes = await fetchTunnelRoutes(api, async (url, init) => {
    call = { url, init }
    return new Response(JSON.stringify(ok([{ hostname: 'app.example.com', service: 'http://app:80' }, { service: 'http_status:404' }])))
  })
  assert.deepEqual(brief(routes), ['app.example.com app:80'])
  assert.equal(call!.url, `https://api.cloudflare.com/client/v4/accounts/${api.accountId}/cfd_tunnel/${api.tunnelId}/configurations`)
  assert.equal((call!.init.headers as Record<string, string>).authorization, `Bearer ${api.token}`)
  assert.equal(call!.init.redirect, 'manual')
})

test('API: bad IDs and tokens never reach the network, and no error holds the token', async () => {
  const never = async () => assert.fail('must not send a request')
  const bad = [{ accountId: '../../user' }, { accountId: '' }, { tunnelId: 'x/../y' }, { token: '' }, { token: 'secret-with-newline-0123456789\r\nx: y' }, { token: 'secret with spaces 0123456789' }]
  for (const over of bad) {
    await assert.rejects(fetchTunnelRoutes({ ...api, ...over }, never), (e: Error) => !e.message.includes('secret') && /Cloudflare/.test(e.message))
  }
  const answers: [number, unknown, RegExp][] = [
    [401, {}, /refused the API token.*Cloudflare Tunnel: Read/],
    [403, '<html>', /refused the API token/],
    [404, {}, /no such tunnel/],
    [302, '', /HTTP 302/],
    [400, { success: false, errors: [{ message: 'Invalid request' }] }, /HTTP 400: Invalid request/],
    [200, 'not json', /HTTP 200/],
    [200, ok(null, 'local'), /managed by a config file/],
  ]
  for (const [status, body, re] of answers) {
    await assert.rejects(fetchTunnelRoutes(api, reply(status, body)), (e: Error) => re.test(e.message) && !e.message.includes(api.token), String(status))
  }
  await assert.rejects(fetchTunnelRoutes(api, async () => { throw new TypeError('fetch failed') }), /could not reach Cloudflare/)
  // a new tunnel has no config yet: no routes, not an error
  assert.deepEqual(await fetchTunnelRoutes(api, reply(200, { success: true, result: { source: 'cloudflare', config: null } })), [])
})

test('API: cached, keeps the last known routes through an outage, and a test run stays out of it', async () => {
  const t = { ...api, tunnelId: 'aaaaaaaa-a4ef-4643-bbbc-4a0ed4fc8415' }
  const MIN = 60_000
  let calls = 0
  let answer = reply(200, ok([{ hostname: 'a.example.com', service: 'http://a:1' }]))
  const f = async () => (calls++, answer())
  assert.deepEqual(brief((await readTunnelRoutes(t, false, f, 0)).routes), ['a.example.com a:1'])
  await Promise.all([readTunnelRoutes(t, false, f, MIN), readTunnelRoutes(t, false, f, 4 * MIN)])
  assert.equal(calls, 1)

  answer = reply(500, 'down')
  const during = await readTunnelRoutes(t, false, f, 6 * MIN)
  assert.deepEqual([brief(during.routes), /HTTP 500/.test(during.error!)], [['a.example.com a:1'], true])
  await readTunnelRoutes(t, false, f, 6.5 * MIN)
  assert.equal(calls, 2) // not hammered while it is down
  await readTunnelRoutes(t, false, f, 7.5 * MIN)
  assert.equal(calls, 3) // but tried again sooner than after a good answer

  const tested = await readTunnelRoutes(t, true, f, 7.6 * MIN)
  assert.deepEqual([tested.routes, calls], [[], 4]) // a test shows what really happens now
  const other = await readTunnelRoutes({ ...t, tunnelId: api.tunnelId }, false, f, 7.7 * MIN)
  assert.deepEqual(other.routes, []) // another tunnel's routes are never borrowed
})

test('settings: half-filled settings count as set up, so they say what is missing', async () => {
  assert.equal(tunnelConfigured({ configPath: '', accountId: '', tunnelId: '', token: '' }), false)
  const half = { configPath: '', accountId: api.accountId, tunnelId: '', token: '' }
  assert.equal(tunnelConfigured(half), true)
  assert.match((await readTunnelRoutes(half, true)).error!, /tunnel ID must look like/)
})

test('settings: a stored token stays with its account', () => {
  assert.equal(keptToken('new', 'old', 'a', 'b'), 'new')
  assert.equal(keptToken('', 'old', 'a', 'a'), 'old')
  assert.equal(keptToken('', 'old', 'b', 'a'), '')
  assert.equal(keptToken('', 'old', '', ''), '')
})

test('exposure: a Cloudflare Access login counts as a login, not as open', () => {
  const p = { status: 302, location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/app.example.com?kid=x' }
  assert.deepEqual(routeAccess(p as any, 'app.example.com'), { access: 'sso', signIn: 'team.cloudflareaccess.com' })
})
