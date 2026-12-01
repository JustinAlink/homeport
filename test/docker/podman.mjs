// The throwaway Podman for `npm run test:podman`: rootless, with its own storage,
// networks and volumes, so this machine's own Podman isn't touched. It listens on
// a socket in a folder only this user can open, not on a port: whoever reaches it
// can read everything this user can.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HOME, PODMAN_ROOT, REGISTRY_PORT, SOCKET } from './throwaway.mjs'

const runtime = join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, 'homeport-podman-test')
const flags = ['--root', PODMAN_ROOT, '--runroot', `${runtime}/run`, '--tmpdir', `${runtime}/tmp`,
  '--volumepath', `${HOME}/podman/volumes`, '--network-config-dir', `${HOME}/podman/networks`]
const env = { ...process.env, CONTAINERS_REGISTRIES_CONF: `${HOME}/podman/registries.conf`, REGISTRY_AUTH_FILE: `${HOME}/podman/auth.json` }
// npm puts node_modules/.bin first, where Nitro's @vercel/nft has an `nft` of its own:
// Podman would run that as its firewall tool, and no container would get a network
env.PATH = env.PATH.split(':').filter((dir) => !dir.includes('node_modules')).join(':')
for (const key of ['CONTAINER_HOST', 'CONTAINER_CONNECTION']) delete env[key] // they would send the commands to another Podman
export const podman = (...args) => spawnSync('podman', [...flags, ...args], { env, encoding: 'utf8' })

// Podman's own health check timers know nothing of our storage: they would look for
// these containers in this machine's own Podman, and nothing would get healthy. So
// this runs the checks, every second. It also stops the daemon once we are gone.
const HELPER = `service=$1; shift
while kill -0 "$0" 2>/dev/null; do
  for c in $(podman "$@" ps -q); do podman "$@" healthcheck run "$c"; done
  sleep 1
done
kill "$service"`

let service, helper
export async function startPodman() {
  mkdirSync(`${HOME}/podman/networks`, { recursive: true })
  chmodSync(HOME, 0o700)
  mkdirSync(runtime, { recursive: true, mode: 0o700 })
  writeFileSync(`${HOME}/podman/auth.json`, '{}')
  writeFileSync(`${HOME}/podman/registries.conf`, `unqualified-search-registries = ["docker.io"]\n[[registry]]\nlocation = "localhost:${REGISTRY_PORT}"\ninsecure = true\n`)
  service = spawn('podman', [...flags, 'system', 'service', '--time=0', `unix://${SOCKET}`], { env, stdio: ['ignore', 'ignore', 'inherit'] })
  helper = spawn('sh', ['-c', HELPER, String(process.pid), String(service.pid), ...flags], { env, stdio: 'ignore' })
}
export function stopPodman() {
  helper?.kill()
  service?.kill() // first: while it stops, it makes its folders again
  podman('rm', '-af', '-t', '0', '--volumes')
  // some files belong to the users inside the containers, so only Podman can remove them
  podman('unshare', 'sh', '-c', 'umount "$1/overlay" 2>/dev/null; rm -rf "$1"', 'sh', PODMAN_ROOT)
  for (const dir of [`${HOME}/podman`, runtime]) rmSync(dir, { recursive: true, force: true })
}
