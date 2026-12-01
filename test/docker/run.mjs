// Real-Docker tests: updates and rollbacks, stacks, auto-update, alerts, disk and
// cleanup, for what demo mode and the fake Docker in test/e2e can't show. They take
// about 40 minutes and need a build: `npm run build`, then `npm run test:docker`
// (or `npm run test:docker -- stacks alerts` for some of them). Not part of CI.
//
// They never use this machine's own Docker. Everything runs on a Docker daemon
// inside a container, which is removed afterwards with all it holds. It is a
// privileged container without a login. Programs on this machine and containers
// on the host's network can reach it, other containers can't (it has its own
// network): don't run the tests on a machine you share.
//
// `npm run test:podman` runs them on a rootless Podman of their own instead (see
// podman.mjs). homeport is made for Docker, so some fail there: they show what a
// Podman does differently.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { podman, startPodman, stopPodman } from './podman.mjs'
import { DOCKER_PORT, HOME as folder, LABEL, NAME, PODMAN, REGISTRY_PORT } from './throwaway.mjs'

const SUITES = ['features', 'containers', 'stacks', 'auto-update', 'alerts', 'cleanup']
const IMAGE = 'docker:29-dind'
const pick = process.argv.slice(2)
// not a test: a real server for 20 minutes, with an update that crashes, to look at in a browser
const run = pick.includes('live') ? ['live'] : pick.length ? SUITES.filter((s) => pick.includes(s)) : SUITES
const root = fileURLToPath(new URL('../..', import.meta.url))
if (!run.length) throw new Error(`pick from: ${SUITES.join(', ')}, live`)
if (!existsSync(join(root, '.output/server/index.mjs'))) throw new Error('build first: npm run build')

const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8' })
const inner = PODMAN ? podman : (...args) => docker('exec', NAME, 'docker', ...args)
// Only what has our label: this container, with its own unnamed volume (that
// daemon's data), and its network.
const remove = () => {
  if (PODMAN) return stopPodman()
  for (const id of docker('ps', '-aq', '--filter', `name=^/${NAME}$`, '--filter', `label=${LABEL}`).stdout.split('\n').filter(Boolean)) docker('rm', '-f', '-v', id)
  for (const id of docker('network', 'ls', '-q', '--filter', `name=^${NAME}$`, '--filter', `label=${LABEL}`).stdout.split('\n').filter(Boolean)) docker('network', 'rm', id)
}
const cleanUp = () => { remove(); rmSync(folder, { recursive: true, force: true }) }

const endpoint = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}').stdout.trim()
if (!PODMAN && !endpoint.startsWith('unix://')) throw new Error(`these tests start a privileged container, so only on this machine's own Docker, not on ${endpoint || 'an unknown one'}`)
// a second run would remove the daemon and folder of the first
const pidFile = join(folder, 'run.pid')
if (existsSync(pidFile)) {
  let alive = true
  try { process.kill(Number(readFileSync(pidFile, 'utf8')), 0) } catch (e) { alive = e.code !== 'ESRCH' }
  if (alive) throw new Error(`the tests are already running (if not, delete ${pidFile})`)
}
mkdirSync(folder, { recursive: true })
writeFileSync(pidFile, String(process.pid))

let suite // the one that runs, which stops its homeport server when it is stopped
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    const stop = () => { cleanUp(); process.exit(130) }
    if (!suite) return stop()
    suite.removeAllListeners('close').on('close', stop)
    suite.kill('SIGTERM')
  })
}

function startDocker() {
  const net = docker('network', 'create', '--label', LABEL, NAME)
  if (net.status !== 0) throw new Error(`could not create the test network: ${net.stderr}`)
  const up = docker('run', '--privileged', '-d', '--name', NAME, '--label', LABEL, '--network', NAME, '-p', `127.0.0.1:${DOCKER_PORT}:2375`, '-p', `127.0.0.1:${REGISTRY_PORT}:5000`, '-e', 'DOCKER_TLS_CERTDIR=',
    IMAGE, 'dockerd', '--host=tcp://0.0.0.0:2375', '--host=unix:///var/run/docker.sock', '--tls=false', `--label=${LABEL}`)
  if (up.status !== 0) throw new Error(`could not start the test daemon: ${up.stderr}`)
}

const failed = []
try {
  remove() // left over from a run that was killed
  if (PODMAN) await startPodman()
  else startDocker()
  for (let i = 0; i < 60 && inner('info').status !== 0; i++) await new Promise((r) => setTimeout(r, 1000))
  for (const image of ['busybox', 'registry:2']) {
    const r = inner('pull', '-q', image)
    if (r.status !== 0) throw new Error(`could not pull ${image}: ${r.stderr}`)
  }
  for (const s of run) {
    const t0 = Date.now()
    console.log(`\n=== ${s}`)
    // not spawnSync: that would hold up Ctrl+C until the suite is done, and then run the next one
    const status = await new Promise((done) => {
      suite = spawn(process.execPath, [fileURLToPath(new URL(`./${s}.mjs`, import.meta.url))], { cwd: root, stdio: 'inherit' })
      suite.on('close', done)
    })
    suite = null
    console.log(`=== ${s}: ${status === 0 ? 'ok' : 'FAILED'} (${Math.round((Date.now() - t0) / 1000)}s)`)
    if (status !== 0) failed.push(s)
  }
} finally {
  cleanUp()
}
console.log(failed.length ? `\nreal ${PODMAN ? 'Podman' : 'Docker'}: ${failed.length} suite(s) failed: ${failed.join(', ')}` : `\nreal ${PODMAN ? 'Podman' : 'Docker'}: all ${run.length} suites passed`)
process.exitCode = failed.length ? 1 : 0
