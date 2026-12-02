import { createServer } from 'node:http'

// Just enough of Docker's API for one container update: "app" runs image v1, and
// pulling its name moves it to v2, which keeps starting until fail() makes its
// health check fail. For the parts of an update that demo mode can't show (the
// wait, the rollback, the failed version's log).
export function fakeDocker(port, { duringPull } = {}) {
  const log = []
  const images = { 'sha256:v1': { Id: 'sha256:v1', Config: {}, RepoDigests: ['app@sha256:one'] }, 'sha256:v2': { Id: 'sha256:v2', Config: {}, RepoDigests: ['app@sha256:two'] } }
  let tag = 'sha256:v1' // what "app:latest" means
  let failed = false
  const containers = new Map([['old1', { Id: 'old1', Name: '/app', Image: 'sha256:v1', policy: 'unless-stopped', running: true }]])
  const find = (id) => containers.get(id) ?? [...containers.values()].find((c) => c.Name === `/${id}`)
  const inspect = (c) => {
    return {
      Id: c.Id, Name: c.Name, Image: c.Image, RestartCount: 0,
      State: { Running: c.running, Restarting: false, ExitCode: 0, StartedAt: '2026-01-01T00:00:00Z', ...(c.Image === 'sha256:v2' ? { Health: { Status: failed ? 'unhealthy' : 'starting' } } : {}) },
      Config: { Image: 'app:latest', Labels: {}, Env: [] }, HostConfig: { RestartPolicy: { Name: c.policy } }, NetworkSettings: { Networks: {} }, Mounts: [],
    }
  }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      const path = decodeURIComponent(url.pathname).replace(/^\/v[\d.]+/, '')
      const send = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)) }
      if (req.method !== 'GET') log.push(`${req.method} ${path}${url.search}`)
      if (path === '/_ping') return res.end('OK')
      if (path === '/version') return send(200, { Version: '29.0.0', ApiVersion: '1.52', Components: [{ Name: 'Engine', Version: '29.0.0' }] })
      if (path === '/events') return res.writeHead(200).flushHeaders?.()
      if (path === '/containers/json') {
        return send(200, [...containers.values()].map((c) => ({ Id: c.Id, Names: [c.Name], Image: c.Image === tag ? 'app:latest' : c.Image, ImageID: c.Image, State: c.running ? 'running' : 'exited', Status: 'Up', Created: 1, Ports: [], Labels: {}, Mounts: [], NetworkSettings: { Networks: {} } })))
      }
      if (path === '/images/create') {
        const error = duringPull?.(containers.get('old1'))
        if (error) { res.writeHead(200); return res.end(`${JSON.stringify({ status: 'Downloading' })}\n${JSON.stringify({ error, errorDetail: { message: error } })}\n`) }
        tag = 'sha256:v2'
        return send(200, { status: 'done' })
      }
      let m = /^\/images\/(.+)\/json$/.exec(path)
      if (m) { const i = images[m[1] === 'app:latest' ? tag : m[1]]; return i ? send(200, i) : send(404, { message: 'no such image' }) }
      m = /^\/images\/(.+)\/tag$/.exec(path)
      if (m) { tag = m[1]; return send(201) }
      if (path === '/containers/create') {
        const c = JSON.parse(body)
        containers.set('new1', { Id: 'new1', Name: `/${url.searchParams.get('name')}`, Image: tag, policy: c.HostConfig?.RestartPolicy?.Name, running: false })
        return send(201, { Id: 'new1' })
      }
      m = /^\/containers\/([^/]+)(?:\/(\w+))?$/.exec(path)
      const c = m && find(m[1])
      if (!c) return send(404, { message: `no such object: ${path}` })
      if (req.method === 'DELETE') { containers.delete(c.Id); return send(204) }
      switch (m[2]) {
        case 'json': return send(200, inspect(c))
        case 'start': c.running = true; return send(204)
        case 'stop': { const was = c.running; c.running = false; return send(was ? 204 : 304) }
        case 'rename': c.Name = `/${url.searchParams.get('name')}`; return send(204)
        case 'update': c.policy = JSON.parse(body).RestartPolicy.Name; return send(200, {})
        case 'logs': return res.end('FATAL: secret-from-the-log\n')
      }
      return send(404, { message: 'not faked' })
    })
  }).listen(port, '127.0.0.1')
  return { log, fail: () => { failed = true }, state: () => ({ tag, containers: [...containers.values()] }), close: () => { server.closeAllConnections(); server.close() } }
}
