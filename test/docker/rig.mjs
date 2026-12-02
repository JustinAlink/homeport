// Shared by the real-Docker suites (see run.mjs): the throwaway daemon, a registry
// in it whose tags can be moved, and a homeport server that uses it.
import { spawn, execFileSync } from 'node:child_process'
import { cpSync, rmSync, mkdirSync } from 'node:fs'
import { DOCKER_PORT, HOME, LABEL, PODMAN, PODMAN_ROOT, REGISTRY_PORT, SOCKET } from './throwaway.mjs'

export { HOME, PODMAN }
export const env = { ...process.env, DOCKER_HOST: PODMAN ? `unix://${SOCKET}` : `tcp://127.0.0.1:${DOCKER_PORT}` }
// BUILDX_CONFIG: without it, builds would use this user's own builder. No DOCKER_SOCKET:
// homeport must find the socket from DOCKER_HOST (it didn't before 2.42.0)
if (PODMAN) Object.assign(env, { BUILDX_CONFIG: `${HOME}/buildx` })
delete env.DOCKER_SOCKET
delete env.DOCKER_CONTEXT // it would win over DOCKER_HOST
// HOMEPORT_HOSTS too: the server would update and clean up those hosts
for (const key of Object.keys(env)) if (key.startsWith('HOMEPORT_')) delete env[key]

// The suites remove every container and image they find. So ask the daemon the
// commands really reach whether it is the throwaway one, and go no further if not.
const info = JSON.parse(execFileSync('docker', ['info', '--format', '{{json .}}'], { env, encoding: 'utf8' }))
if (PODMAN ? info.DockerRootDir !== PODMAN_ROOT : !info.Labels?.includes(LABEL)) throw new Error(`${env.DOCKER_HOST} is not the throwaway test daemon: nothing was touched. Start the tests with "npm run test:docker" or "npm run test:podman".`)

// so the 'exit' handlers run, which stop the homeport server
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130))

export const d = (args, input, vars) => execFileSync('docker', args, { env: { ...env, ...vars }, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
export const tryD = (args) => { try { return d(args) } catch (e) { return 'ERR ' + (e.stderr || e.message) } }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const REG = `localhost:${PODMAN ? REGISTRY_PORT : 5000}/hptest`
let n = 0
export const results = []
export const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`) }

/** Build and push an image as REG/<repo>:<tag>, then drop the local name. */
export function publish(repo, tag, dockerfile) {
  const ref = `${REG}/${repo}:${tag}`
  // Podman's own builder: BuildKit would first need a container in it
  d(['build', '-q', '-t', ref, '-'], dockerfile + `\nLABEL n=${++n}-${Date.now()}\n`, PODMAN && { DOCKER_BUILDKIT: '0' })
  d(['push', '-q', ref])
  d(['rmi', ref])
}
/** Make the registry's :latest mean the same as :tag, without touching local images. */
export async function point(repo, tag) {
  const base = `http://127.0.0.1:${REGISTRY_PORT}/v2/hptest/${repo}/manifests`
  const accept = ['application/vnd.oci.image.index.v1+json', 'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json', 'application/vnd.docker.distribution.manifest.list.v2+json'].join(', ')
  const r = await fetch(`${base}/${tag}`, { headers: { accept } })
  if (!r.ok) throw new Error(`manifest ${repo}:${tag}: ${r.status}`)
  const put = await fetch(`${base}/latest`, { method: 'PUT', headers: { 'content-type': r.headers.get('content-type') }, body: await r.text() })
  if (!put.ok) throw new Error(`point ${repo}: ${put.status} ${await put.text()}`)
}
export function startRegistry() {
  tryD(['rm', '-f', 'registry'])
  d(['run', '-d', '--name', 'registry', ...(PODMAN ? ['-p', `127.0.0.1:${REGISTRY_PORT}:5000`] : ['--network', 'host']), 'registry:2'])
}
export async function startServer({ port = 3390, copyFrom, extraEnv = {}, data = HOME + '/data' }) {
  const out = `${HOME}/output`
  if (copyFrom) { rmSync(out, { recursive: true, force: true }); cpSync(copyFrom, out, { recursive: true }) }
  mkdirSync(data, { recursive: true })
  const log = []
  const child = spawn('node', [`${out}/server/index.mjs`], {
    env: { ...env, PORT: String(port), HOST: '127.0.0.1', HOMEPORT_ADMIN_PASSWORD: 'pw-test', HOMEPORT_DATA_DIR: data, HOMEPORT_STACKS_DIR: HOME + '/stacks',
      HOMEPORT_ALLOW_CONTROL: 'true', HOMEPORT_UPDATE_CHECK: 'true', HOMEPORT_ALLOW_UPDATES: 'true', HOMEPORT_ALLOW_STACKS: 'true', HOMEPORT_COLLECTOR_INTERVAL: '10', ...extraEnv },
  })
  child.stdout.on('data', (b) => log.push(String(b))); child.stderr.on('data', (b) => log.push(String(b)))
  process.on('exit', () => child.kill('SIGKILL')) // a normal stop waits for an open browser's live connections
  const BASE = `http://127.0.0.1:${port}`
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${BASE}/login`)).ok) break } catch {} ; await sleep(500) }
  const login = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw-test' }) })
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  const api = async (path, body, method) => {
    // after a long d([...]) the loop hasn't seen homeport close the idle connection (5 s): fetch would reuse it and fail
    await sleep(50)
    const r = await fetch(BASE + path, { method: method || (body ? 'POST' : 'GET'), headers: { cookie, origin: BASE, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
      .catch((e) => { // say whether homeport died, and why, before the suite stops
        console.log(`--- ${path} failed (${e.cause?.message || e.message}); homeport ${child.exitCode === null && !child.signalCode ? 'still runs' : `exited (${child.exitCode ?? child.signalCode})`}. Its log ends:\n${log.join('').split('\n').slice(-25).join('\n')}`)
        throw e
      })
    let j = null; try { j = await r.json() } catch {}
    return { status: r.status, body: j }
  }
  // homeport and the commands above find the daemon in different ways: go no further
  // unless homeport sees a new container of ours, and nothing we don't have
  if (PODMAN) {
    const marker = d(['create', '--name', 'hp-marker', 'busybox'])
    const ours = d(['ps', '-aq', '--no-trunc']).split('\n')
    const seen = ((await api('/api/services')).body?.services ?? []).map((s) => s.id.split('::').pop())
    d(['rm', marker])
    if (!seen.includes(marker) || seen.some((id) => !ours.includes(id))) {
      child.kill('SIGKILL')
      throw new Error(`homeport does not use the throwaway Podman (it sees ${seen.length} containers): stopped before anything was changed`)
    }
  }
  const follow = async (opId) => {
    const r = await fetch(`${BASE}/api/ops/${opId}`, { headers: { cookie } })
    const lines = []; let done = null; let buf = ''
    for await (const chunk of r.body) {
      buf += new TextDecoder().decode(chunk)
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const ev = buf.slice(0, i); buf = buf.slice(i + 2)
        const data = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
        if (!data) continue
        const m = JSON.parse(data)
        if (m.line !== undefined) lines.push(m.line)
        if (m.done) { done = m; return { lines, done } }
      }
    }
    return { lines, done }
  }
  // a check that homeport started itself can still be running: then this one does nothing
  const checkNow = async () => {
    for (let i = 0; i < 60; i++) {
      const r = await api('/api/updates/check', {})
      if (r.body?.ok) return
      await sleep(1000)
    }
    throw new Error('the update check never ran')
  }
  return { BASE, api, checkNow, follow, log, child, cookie, stop: async () => { child.kill(); await sleep(800) } }
}
export const inspect = (name) => JSON.parse(d(['inspect', name]))[0]

/** Remove every container and every test image of earlier runs (only ever in the throwaway daemon). */
export function reset() {
  for (const c of d(['ps', '-aq']).split('\n').filter(Boolean)) tryD(['rm', '-f', c])
  const imgs = d(['images', '--format', '{{.Repository}}:{{.Tag}} {{.ID}}']).split('\n').filter((l) => l && !/^(docker\.io\/library\/)?(busybox|registry):/.test(l))
  for (const l of imgs) tryD(['rmi', '-f', l.includes('<none>') ? l.split(' ')[1] : l.split(' ')[0]])
}
