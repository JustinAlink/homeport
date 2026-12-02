import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import Docker from 'dockerode'
import type { HealthState, ServicePort } from '~/types/service'
import type { HostConfig } from './hosts'
import { parseDockerHost } from './docker-target'

const clients = new Map<string, Docker>()

/**
 * A hard deadline for one-shot Docker calls. Without it a half-open TCP connection
 * to the daemon (common with a socket-proxy mid-restart) hangs the request forever —
 * this was the dashboard's "stuck on Loading…". Long-lived streams (events,
 * logs --follow, exec, stats --stream) pass no signal, so they stay open.
 * Override with HOMEPORT_DOCKER_TIMEOUT_MS. (Don't use docker-modem's own
 * DOCKER_CLIENT_TIMEOUT — it arms a socket timeout on every request, killing streams.)
 */
const ONESHOT_TIMEOUT = Number(process.env.HOMEPORT_DOCKER_TIMEOUT_MS) || 15000
export const oneShot = () => ({ abortSignal: AbortSignal.timeout(ONESHOT_TIMEOUT) })

// ping/version/info take the same { abortSignal } options at runtime, but
// @types/dockerode declares them without options (and its `export =` class can't
// be augmented), so these few calls go through one typed helper each.
type WithTimeout<T> = (options: ReturnType<typeof oneShot>) => Promise<T>
export const pingOnce = (d: Docker): Promise<unknown> => (d.ping as unknown as WithTimeout<unknown>).call(d, oneShot())
export const versionOnce = (d: Docker): Promise<Docker.DockerVersion> => (d.version as unknown as WithTimeout<Docker.DockerVersion>).call(d, oneShot())
export const infoOnce = (d: Docker): Promise<any> => (d.info as unknown as WithTimeout<any>).call(d, oneShot())

/** Lazily build (and cache) a dockerode client for a host (ssh / tcp / unix socket). */
export function getDockerFor(host: HostConfig): Docker {
  const cached = clients.get(host.id)
  if (cached) return cached

  const target = parseDockerHost(host.dockerHost)
  let docker: Docker
  if (target.kind === 'ssh') {
    const sshOptions: any = host.dockerSshKey
      ? { privateKey: readFileSync(host.dockerSshKey), passphrase: process.env.DOCKER_SSH_KEY_PASSPHRASE || undefined }
      : { agent: process.env.SSH_AUTH_SOCK }
    // Optional host-key verification: compare the remote key's SHA256 to the expected.
    if (host.sshFingerprint) {
      const want = host.sshFingerprint.replace(/^SHA256:/i, '').replace(/=+$/, '')
      sshOptions.hostVerifier = (key: Buffer) =>
        createHash('sha256').update(key).digest('base64').replace(/=+$/, '') === want
    }
    docker = new Docker({ protocol: 'ssh', host: target.host, port: target.port, username: target.username, sshOptions } as Docker.DockerOptions)
  } else if (target.kind === 'tcp') {
    docker = new Docker({ host: target.host, port: target.port, protocol: 'http' })
  } else {
    docker = new Docker({ socketPath: target.path || process.env.DOCKER_SOCKET || '/var/run/docker.sock' })
  }
  clients.set(host.id, docker)
  return docker
}

/** Drop cached clients so the next call reconnects (after a settings change). */
export function resetDocker(): void {
  clients.clear()
  engines.clear()
}

const engines = new Map<string, Promise<{ podman: boolean; version: string }>>()

/** Podman answers the Docker API, with a few gaps the callers work around. Asked once per host. */
export function engineOf(host: HostConfig): Promise<{ podman: boolean; version: string }> {
  let engine = engines.get(host.id)
  if (!engine) {
    engine = versionOnce(getDockerFor(host)).then((v) => ({ podman: !!v.Components?.some((c) => /podman/i.test(c.Name)), version: v.Version }))
    engine.catch(() => engines.delete(host.id)) // asked again next time
    engines.set(host.id, engine)
  }
  return engine
}

/** GET from Podman's own API, which has what its Docker one leaves out. */
export async function libpodGet(host: HostConfig, path: string, options: Record<string, unknown> = {}): Promise<any> {
  const { version } = await engineOf(host)
  return new Promise((resolve, reject) => {
    ;(getDockerFor(host) as any).modem.dial(
      { path: `/v${version}/libpod${path}?`, method: 'GET', options, ...oneShot(), statusCodes: { 200: true, 404: 'not found', 500: 'server error' } },
      (err: unknown, data: unknown) => (err ? reject(err) : resolve(data)),
    )
  })
}

/** Health per container id on Podman, whose Docker list leaves it out. Empty on Docker, or when it can't say. */
async function podmanHealth(host: HostConfig): Promise<Map<string, HealthState>> {
  try {
    if (!(await engineOf(host)).podman) return new Map()
    const list: { Id: string; Status?: string }[] = await libpodGet(host, '/containers/json', { all: true })
    return new Map(list.map((c) => [c.Id, ({ healthy: 'healthy', unhealthy: 'unhealthy', starting: 'starting' } as const)[c.Status as 'healthy'] ?? null]))
  } catch {
    return new Map() // best-effort, like the badge it feeds
  }
}

export interface RawContainer {
  id: string
  name: string
  image: string
  state: string
  statusText: string
  health: HealthState
  createdAt: number
  ports: ServicePort[]
  internalPorts: number[] // container-internal ports (incl. exposed-but-unpublished)
  project: string | null
  service: string | null
  networks: string[]
  labels: Record<string, string>
  dockerSocket: boolean
  /** addresses on its networks: the Traefik API names upstreams by container IP */
  ips: string[]
  /** the command it runs (`caddy docker-proxy`, `newt`): finds label proxies in custom images */
  command: string
}

function parseHealth(status: string): HealthState {
  if (/\(healthy\)/i.test(status)) return 'healthy'
  if (/\(unhealthy\)/i.test(status)) return 'unhealthy'
  if (/health:\s*starting/i.test(status)) return 'starting'
  return null
}

function publishedPorts(ports: Docker.Port[] | undefined): ServicePort[] {
  // One entry per host port, with every address it is bound on (Docker lists
  // 0.0.0.0 and :: separately): whether a port is open to every interface or only
  // to 127.0.0.1 is what the exposure report turns on.
  const byKey = new Map<string, ServicePort>()
  for (const p of ports || []) {
    if (!p.PublicPort) continue
    const key = `${p.PublicPort}/${p.Type}`
    const entry = byKey.get(key) ?? { hostPort: p.PublicPort, containerPort: p.PrivatePort, type: p.Type, addrs: [] }
    const ip = p.IP ?? ''
    if (!entry.addrs!.includes(ip)) entry.addrs!.push(ip)
    byKey.set(key, entry)
  }
  return [...byKey.values()].sort((a, b) => a.hostPort - b.hostPort)
}

// Every distinct container-internal port, including ones only EXPOSEd (not host-published).
// That's what a reverse proxy targeting the container name on a shared network connects to.
function internalPorts(ports: Docker.Port[] | undefined): number[] {
  const seen = new Set<number>()
  for (const p of ports || []) {
    if (p.PrivatePort) seen.add(p.PrivatePort)
  }
  return [...seen].sort((a, b) => a - b)
}

function mapContainer(c: Docker.ContainerInfo): RawContainer {
  const name = (c.Names?.[0] || '').replace(/^\//, '')
  const labels = c.Labels || {}
  return {
    id: c.Id,
    name,
    image: c.Image,
    state: c.State,
    statusText: c.Status,
    health: parseHealth(c.Status),
    createdAt: c.Created * 1000,
    ports: publishedPorts(c.Ports),
    internalPorts: internalPorts(c.Ports),
    project: labels['com.docker.compose.project'] || null,
    service: labels['com.docker.compose.service'] || null,
    networks: Object.keys(c.NetworkSettings?.Networks || {}),
    labels,
    // the list already carries mounts, so this costs no extra call
    dockerSocket: (c.Mounts || []).some((m) => /(^|\/)(docker|podman)\.sock$/.test(m.Source || '') || /(^|\/)(docker|podman)\.sock$/.test(m.Destination || '')),
    ips: Object.values(c.NetworkSettings?.Networks || {}).flatMap((n: any) => [n?.IPAddress, n?.GlobalIPv6Address]).filter((ip): ip is string => !!ip),
    command: c.Command || '',
  }
}

/**
 * Ids of old containers an update keeps, stopped and renamed, until the new one
 * works. Minutes can pass, and listed they would look like an app that went
 * down: a false alert and an extra card on the dashboard.
 */
const beingReplaced = new Set<string>()
const acting: string[] = [] // ids with an action in progress, one entry per action

/**
 * Change a container, unless an update is replacing it: started beside the new
 * one, both would write to the same data. Goes by the real id, as a name or a
 * short id reaches the same container.
 */
export async function actOnContainer<T>(host: HostConfig, id: string, action: (container: Docker.Container) => Promise<T>): Promise<T> {
  const container = getDockerFor(host).getContainer(id)
  const { Id } = await container.inspect(oneShot())
  if (beingReplaced.has(Id)) {
    throw createError({ statusCode: 409, statusMessage: 'This container is being replaced by its new version. Try again when the update is done.' })
  }
  acting.push(Id)
  try {
    return await action(container)
  } finally {
    acting.splice(acting.indexOf(Id), 1)
  }
}

/** False while an action on it runs: a restart that began before the update would start it again. */
export function startReplacing(id: string): boolean {
  if (acting.includes(id)) return false
  beingReplaced.add(id)
  return true
}

export const doneReplacing = (id: string) => void beingReplaced.delete(id)

export async function listContainersFor(host: HostConfig): Promise<RawContainer[]> {
  const list = await getDockerFor(host).listContainers({ all: true, ...oneShot() })
  const health = await podmanHealth(host)
  return list.filter((c) => !beingReplaced.has(c.Id)).map((c) => {
    const out = mapContainer(c)
    if (health.has(c.Id)) out.health = health.get(c.Id)!
    return out
  })
}

export interface ContainerMount {
  type: string // bind | volume | tmpfs
  name?: string // volume name (type === 'volume')
  source?: string // host path (type === 'bind')
  destination: string // path inside the container
  rw: boolean
}

/**
 * Per-service mounts for a compose project (running OR stopped containers — a
 * stopped container still owns its data). Powers the stack "Data & mounts" view;
 * kept off the hot RawContainer/Service path so the dashboard payload stays lean.
 */
export async function listMountsForProject(
  host: HostConfig,
  project: string,
): Promise<{ service: string; id: string; mounts: ContainerMount[] }[]> {
  const list = await getDockerFor(host).listContainers({ all: true, ...oneShot() })
  const out: { service: string; id: string; mounts: ContainerMount[] }[] = []
  for (const c of list) {
    const labels = c.Labels || {}
    if (labels['com.docker.compose.project'] !== project) continue
    const service = labels['com.docker.compose.service'] || (c.Names?.[0] || '').replace(/^\//, '')
    const mounts: ContainerMount[] = (c.Mounts || []).map((m: any) => ({
      type: m.Type || '',
      name: m.Name || undefined,
      source: m.Source || undefined,
      destination: m.Destination || '',
      rw: m.RW !== false,
    }))
    // service id form (host::containerId) so the client can open the file editor
    out.push({ service, id: `${host.id}::${c.Id}`, mounts })
  }
  return out
}

export async function controlContainerFor(
  host: HostConfig,
  id: string,
  action: 'start' | 'stop' | 'restart' | 'remove',
  opts?: { volumes?: boolean },
): Promise<void> {
  const alreadyThere = (e: any) => {
    if (e?.statusCode !== 304) throw e // 304: it was already started or stopped
  }
  await actOnContainer(host, id, async (container) => {
    if (action === 'start') await container.start().catch(alreadyThere)
    else if (action === 'restart') {
      // Without a time Podman kills it at once; Docker uses the container's own, so send that
      const info: any = await container.inspect(oneShot()) // @types/dockerode lacks StopTimeout
      await container.restart({ t: info.Config?.StopTimeout ?? 10 })
    } else if (action === 'remove') await container.remove({ force: true, v: !!opts?.volumes })
    else await container.stop().catch(alreadyThere)
  })
}

export async function getEventStreamFor(host: HostConfig): Promise<NodeJS.ReadableStream> {
  return (await getDockerFor(host).getEvents({ filters: { type: ['container'] } })) as unknown as NodeJS.ReadableStream
}
