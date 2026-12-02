import { readdirSync, readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, statSync, rmSync } from 'node:fs'
import { join, basename, dirname, isAbsolute, relative } from 'node:path'
import { spawn } from 'node:child_process'
import { hostname } from 'node:os'
import { getConfig } from './config'
import { getHosts } from './hosts'
import { engineOf, getDockerFor, listContainersFor, oneShot } from './docker'
import { listNetworksFor } from './networks'
import {
  findComposeFile,
  safeStackName,
  newStackName,
  composeArgs,
  composeFileArgs,
  externalProjectFromLabels,
  projectNameFromDir,
  composeProjectNameFromContent,
  ownerOfFiles,
  COMPOSE_OVERRIDE_FILENAMES,
  type StackOp,
  type StackSource,
  type ExternalProject,
} from './stacks-core'
import { detectNetworkError, findSubnetConflicts, subnetsFromComposeConfig } from './networks-core'
import { dockerConfigJson, pullInterruptedByPrune, PRUNE_INTERRUPTED_HINT } from './registry-core'
import { selfIdPrefix } from './self-update-core'
import { createContainerLock, ContainerBusyError } from './container-lock-core'
import { fullName, repoAndTag, workedBefore } from './update-guard-core'
import { markUpdated, pendingDigest } from './update-cache'
import { duringUpdate, imageIdOf, imageKeys, imageLock, lastLogLines, otherUsers, pointBack, stillMeansNew, waitUntilAllFine } from './update-guard'
import { holdUpdate } from './auto-update-state'
import { updateSignature } from '../../shared/utils/auto-update.ts'

// Compose stacks come from three places, in resolution priority order:
//   1. HOMEPORT_STACKS_DIR subdirs (dirname = project name) — homeport's own,
//      creatable/deletable here; git-backed stacks live here too.
//   2. Extra compose roots (settings composeRoots / HOMEPORT_COMPOSE_ROOTS):
//      each subdir with a compose file is a managed stack IN PLACE — mount the
//      host directory at the SAME path so relative binds resolve correctly
//      (same rule as the self-update helper).
//   3. Adopted projects: running compose projects whose
//      com.docker.compose.project.working_dir is visible in homeport's fs.
// Operations shell out to the docker compose CLI (bundled in the image), which
// honors DOCKER_HOST and therefore the socket proxy. ssh:// hosts unsupported.

export interface ResolvedStack {
  /** Compose project name — the stack's identity in URLs and `-p`. */
  name: string
  dir: string
  /** Primary (editable) compose filename, relative to dir. */
  file: string
  /** Explicit -f args (adopted stacks with nonstandard filenames). */
  files?: string[]
  source: StackSource
}

export interface StackFile {
  name: string
  file: string // compose filename within the dir
  content: string
  source: StackSource
  dir: string
}

const stacksDir = () => getConfig().stacksDir

function scanDir(root: string, source: StackSource, nameFor: (dirName: string, dir: string, file: string) => string | null): ResolvedStack[] {
  const out: ResolvedStack[] = []
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return []
  }
  for (const entry of entries) {
    const dir = join(root, entry)
    try {
      if (!statSync(dir).isDirectory()) continue
      const file = findComposeFile(readdirSync(dir))
      if (!file) continue
      const name = nameFor(entry, dir, file)
      if (!name || !safeStackName(name)) continue
      out.push({ name, dir, file, source })
    } catch {
      // unreadable entry — skip
    }
  }
  return out
}

export function listStackDirs(): ResolvedStack[] {
  return scanDir(stacksDir(), 'stacks', (dirName) => (safeStackName(dirName) ? dirName : null)).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
}

/**
 * Stacks under the extra compose roots. Project name resolution: a running
 * container whose working_dir label matches the dir wins (authoritative), then
 * a top-level `name:` in the compose file, then compose's default (the dir name).
 */
export function listRootStacks(external: ExternalProject[]): ResolvedStack[] {
  const cfg = getConfig()
  const byDir = new Map(external.map((e) => [e.dir, e.project]))
  const out: ResolvedStack[] = []
  for (const root of cfg.composeRoots) {
    if (!isAbsolute(root) || root === stacksDir()) continue
    out.push(
      ...scanDir(root, 'root', (dirName, dir, file) => {
        const labeled = byDir.get(dir)
        if (labeled) return labeled
        try {
          const fromFile = composeProjectNameFromContent(readFileSync(join(dir, file), 'utf8'))
          if (fromFile) return fromFile
        } catch {
          // unreadable — fall through to the default name
        }
        return projectNameFromDir(dirName)
      }),
    )
  }
  return out
}

/** External projects (from container labels), deduped by project name. */
export function externalProjects(containers: { labels: Record<string, string> }[]): ExternalProject[] {
  const byProject = new Map<string, ExternalProject>()
  for (const c of containers) {
    const e = externalProjectFromLabels(c.labels)
    if (e && !byProject.has(e.project)) byProject.set(e.project, e)
  }
  return [...byProject.values()]
}

/** Adopt an external project in place if its compose file is visible to us. */
function adoptExternal(e: ExternalProject): ResolvedStack | null {
  if (!safeStackName(e.project)) return null
  try {
    if (!statSync(e.dir).isDirectory()) return null
  } catch {
    return null
  }
  const visible = e.files.filter((f) => existsSync(f))
  if (visible.length) {
    const primary = visible[0]
    const rel = (f: string) => (dirname(f) === e.dir ? basename(f) : relative(e.dir, f))
    return { name: e.project, dir: e.dir, file: rel(primary), files: visible.map(rel), source: 'adopted' }
  }
  // no usable config_files label — fall back to the standard names in the dir
  try {
    const file = findComposeFile(readdirSync(e.dir))
    if (file) return { name: e.project, dir: e.dir, file, source: 'adopted' }
  } catch {
    // unreadable
  }
  return null
}

/** All manageable stacks, deduped by project name (stacks dir > roots > adopted). */
export function listAllStacks(containers: { labels: Record<string, string> }[]): ResolvedStack[] {
  const external = externalProjects(containers)
  const out = new Map<string, ResolvedStack>()
  for (const s of listStackDirs()) out.set(s.name, s)
  for (const s of listRootStacks(external)) if (!out.has(s.name)) out.set(s.name, s)
  for (const e of external) {
    if (out.has(e.project)) continue
    const adopted = adoptExternal(e)
    if (adopted) out.set(adopted.name, adopted)
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Resolve one stack by project name (cheap local scans first, docker last). */
export async function resolveStack(name: string): Promise<ResolvedStack | null> {
  const safe = safeStackName(name)
  if (!safe) return null

  const local = listStackDirs().find((s) => s.name === safe)
  if (local) return local

  let containers: { labels: Record<string, string> }[] = []
  try {
    containers = await listContainersFor(getHosts()[0])
  } catch {
    // host down — roots still resolvable without label hints
  }
  return listAllStacks(containers).find((s) => s.name === safe) ?? null
}

/** Compose project of homeport's own container (null when not containerized). */
export async function selfProject(): Promise<string | null> {
  const short = selfIdPrefix(hostname())
  if (!short) return null
  try {
    const containers = await listContainersFor(getHosts()[0])
    return containers.find((c) => c.id.startsWith(short))?.project ?? null
  } catch {
    return null
  }
}

/** A new stack's name is already in use (HTTP 409). */
export class StackNameTakenError extends Error {}

/**
 * Check that a NEW stack can take this name. `compose -p <name> up` adopts any
 * project of that name: it recreates the containers from the new file and
 * removes the project's other services as orphans. homeport only lists stacks
 * whose compose file it can read, so the stacks folder and the live
 * `com.docker.compose.project` labels are checked as well. Fails closed when
 * the daemon can't be asked: a takeover is not something to risk on a guess.
 */
export async function assertNewStackName(name: string): Promise<string> {
  const safe = newStackName(name)
  if (!safe) throw new Error('invalid stack name (use lowercase letters, digits, - and _)')
  if (existsSync(join(stacksDir(), safe))) {
    throw new StackNameTakenError(`a folder named "${safe}" already exists in the stacks directory`)
  }
  let containers: { project: string | null; labels: Record<string, string> }[]
  try {
    containers = await listContainersFor(getHosts()[0])
  } catch (e: any) {
    throw new Error(`could not check whether a compose project named "${safe}" already exists: ${e?.message || e}`)
  }
  if (containers.some((c) => c.project === safe)) {
    throw new StackNameTakenError(`a compose project named "${safe}" already has containers on this host (started outside homeport): pick another name`)
  }
  if (listAllStacks(containers).some((s) => s.name === safe)) {
    throw new StackNameTakenError(`a stack named "${safe}" already exists`)
  }
  return safe
}

/** Remove a stack's directory entirely (after compose down). Stacks-dir only. */
export function deleteStackDir(name: string): void {
  const safe = safeStackName(name)
  if (!safe) throw new Error('invalid stack name')
  rmSync(join(stacksDir(), safe), { recursive: true, force: true })
}

/**
 * Save a stack's compose file and validate it with `docker compose config`; on
 * failure the previous version is restored from the .bak and the validator's
 * output thrown. Shared by the editor's save and the container page's
 * "save to compose file".
 */
export async function saveStackValidated(name: string, content: string, createNew = false): Promise<StackFile> {
  const saved = await saveStack(name, content, createNew)
  const check = await validateCompose(saved.name)
  if (!check.ok) {
    if (createNew) {
      // saveStack created this folder in this call, so it is ours to remove; a
      // half-made stack left behind would make the corrected retry a 409
      try {
        rmSync(saved.dir, { recursive: true, force: true })
      } catch {
        // best-effort: the validation error is what the caller needs to see
      }
    } else {
      // restore the previous good version from .bak; backup:false so the rejected
      // content doesn't overwrite that good .bak
      try {
        const good = readFileSync(`${saved.dir}/${saved.file}.bak`, 'utf8')
        await saveStack(saved.name, good, false, false)
      } catch {
        // no backup: leave the file for the user to fix
      }
    }
    throw new ComposeValidationError(check.output || 'unknown error')
  }
  return saved
}

export class ComposeValidationError extends Error {
  output: string
  constructor(output: string) {
    super(`compose validation failed:\n${output}`)
    this.output = output
  }
}

/** x-homeport.managed-by (and its optional url) for a stack: its main compose file, then the override files compose loads. */
export function stackOwner(dir: string, mainContent: string | null): { by: string; url?: string } | null {
  const read = (f: string) => {
    try {
      return readFileSync(join(dir, f), 'utf8')
    } catch {
      return null // absent or unreadable: no marker there
    }
  }
  return ownerOfFiles(mainContent, COMPOSE_OVERRIDE_FILENAMES.map(read))
}

export function stackManagedBy(dir: string, mainContent: string | null): string | null {
  return stackOwner(dir, mainContent)?.by ?? null
}

export async function readStack(name: string): Promise<StackFile | null> {
  const s = await resolveStack(name)
  if (!s) return null
  try {
    return { name: s.name, file: s.file, content: readFileSync(join(s.dir, s.file), 'utf8'), source: s.source, dir: s.dir }
  } catch {
    return null
  }
}

/**
 * Atomic save (tmp + rename) keeping a single .bak of the previous version.
 * createNew only ever creates: a new stack goes under the stacks dir, and a
 * name already in use throws StackNameTakenError instead of overwriting.
 * Existing stacks (including external/adopted) are edited in place. Pass
 * backup=false when restoring a known-good version (so the rejected content
 * doesn't overwrite the good .bak).
 */
export async function saveStack(name: string, content: string, createNew = false, backup = true): Promise<StackFile> {
  const safe = createNew ? await assertNewStackName(name) : safeStackName(name)
  if (!safe) throw new Error('invalid stack name (use letters, digits, - and _)')

  let dir: string
  let file: string
  let source: StackSource = 'stacks'
  if (createNew) {
    dir = join(stacksDir(), safe)
    mkdirSync(stacksDir(), { recursive: true })
    try {
      // not recursive: EEXIST means a parallel request got there first, and
      // the folder is then theirs, not ours to write into
      mkdirSync(dir)
    } catch (e: any) {
      if (e?.code === 'EEXIST') throw new StackNameTakenError(`a folder named "${safe}" already exists in the stacks directory`)
      throw e
    }
    file = 'compose.yaml'
  } else {
    const existing = await resolveStack(safe)
    if (!existing) throw new Error('stack not found')
    dir = existing.dir
    file = existing.file
    source = existing.source
  }

  const target = join(dir, file)
  if (backup && existsSync(target)) {
    try {
      renameSync(target, `${target}.bak`)
    } catch {
      // best-effort backup
    }
  }
  const tmp = join(dir, `.${file}.tmp`)
  // a stale tmp may be a symlink a git repo shipped: writing through it would
  // land outside the stack (e.g. on /data/settings.json). Remove it (rm takes
  // the link, not its target) and create the file fresh, failing if anything
  // reappears in between.
  rmSync(tmp, { force: true })
  writeFileSync(tmp, content, { flag: 'wx' })
  renameSync(tmp, target)
  return { name: safe, file, content, source, dir }
}

/**
 * Env for the compose CLI: route it at the same daemon homeport watches, and
 * hand it the registry logins from settings. The compose CLI sends the auth
 * itself (the daemon has none), and it only reads them from a config.json, so
 * without this a `pull` of a private image 401s even though the same cred works
 * for update checks. Written per call so a settings change takes effect at once.
 */
export function composeEnv(): NodeJS.ProcessEnv {
  const cfg = getConfig()
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (cfg.dockerHost.startsWith('ssh://')) {
    throw new Error('Stacks are not supported on ssh:// Docker hosts (run homeport on that host instead).')
  }
  // always set: without it compose would use its own default (or a docker context), not DOCKER_SOCKET
  env.DOCKER_HOST = cfg.dockerHost || `unix://${cfg.dockerSocket}`

  const auth = dockerConfigJson(cfg.registryCreds)
  if (auth) {
    try {
      const dir = join(process.env.HOMEPORT_DATA_DIR || '/data', 'docker-cli')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(join(dir, 'config.json'), auth, { mode: 0o600 })
      env.DOCKER_CONFIG = dir
    } catch {
      // best-effort: an unwritable data dir shouldn't break public-image stacks
    }
  }
  return env
}

// compose can wait forever, e.g. for a job that keeps failing. Without a limit the
// stack would stay locked, and with it the cleanup and the update checks.
const COMPOSE_TIMEOUT_MS = 2 * 3_600_000
const KILL_AFTER_MS = 10_000

/** Spawn `docker compose -p <name> <args>` in the stack dir, streaming output lines. */
export async function runCompose(
  name: string,
  args: string[],
  emit: (line: string) => void,
  timeoutMs = COMPOSE_TIMEOUT_MS,
): Promise<{ code: number; timedOut?: boolean }> {
  const stack = await resolveStack(name)
  if (!stack) throw new Error('unknown stack')

  // What a container's update leaves behind when homeport restarts halfway: its
  // previous version, with the same labels and data. These would start it beside
  // the new one, or remove the new one.
  if (['up', 'restart', 'start'].includes(args[0]!)) {
    const all = await getDockerFor(getHosts()[0]).listContainers({ all: true, ...oneShot() })
    const left = all.filter((c) => c.Labels?.['com.docker.compose.project'] === stack.name).map((c) => (c.Names?.[0] || '').replace(/^\//, '')).filter((n) => /-old-\d{13}$/.test(n))
    if (left.length) {
      emit(`✗ ${left.join(', ')} is left over from an update that was cut off. Check whether the container without "-old-" in its name works, then remove the one you don't need`)
      return { code: 1 }
    }
  }

  const env = composeEnv()

  // adopted stacks carry the files their project was started with
  const fileArgs = composeFileArgs(stack.files)

  return new Promise((resolve, reject) => {
    // stdin closed: compose can ask "Recreate (data will be lost)?" without a
    // trailing newline, and with an open stdin it would wait for an answer forever
    const child = spawn('docker', ['compose', '-p', stack.name, ...fileArgs, ...args], {
      cwd: stack.dir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // its own process group: the compose plugin is a child of the docker CLI
    })
    let buf = ''
    let ended = false
    const end = (result: { code: number; timedOut?: boolean }) => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      if (buf.trim()) emit(buf.trimEnd())
      resolve(result)
    }
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal)
      } catch {
        // already gone
      }
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      emit(`✗ still not done after ${Math.round(timeoutMs / 60_000)} minutes, stopping it`)
      kill('SIGTERM')
      // compose can ignore that, and 'close' may never come
      setTimeout(() => {
        if (ended) return
        kill('SIGKILL')
        end({ code: 1, timedOut })
      }, KILL_AFTER_MS)
    }, timeoutMs)
    const onChunk = (chunk: Buffer) => {
      if (ended) return
      buf += chunk.toString()
      const parts = buf.split('\n')
      buf = parts.pop() ?? ''
      for (const line of parts) if (line.trim()) emit(line.trimEnd())
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(new Error(e.message.includes('ENOENT') ? 'docker CLI not found in the homeport image/host' : e.message))
    })
    child.on('close', (code) => end({ code: code ?? 1, timedOut }))
  })
}

/** Validate a compose file by running `docker compose config -q` against it. */
export function validateCompose(name: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const lines: string[] = []
    runCompose(name, ['config', '-q'], (l) => lines.push(l))
      .then(({ code }) => resolve({ ok: code === 0, output: lines.join('\n') }))
      .catch((e) => resolve({ ok: false, output: e?.message || String(e) }))
  })
}

/** Subnets this stack's compose config asks for (empty on any failure). */
async function requestedSubnets(name: string): Promise<string[]> {
  try {
    const lines: string[] = []
    const { code } = await runCompose(name, ['config', '--format', 'json'], (l) => lines.push(l))
    if (code !== 0) return []
    return subnetsFromComposeConfig(JSON.parse(lines.join('\n')))
  } catch {
    return []
  }
}

/**
 * Best-effort diagnosis when a compose run fails on docker network address
 * space problems — names the conflicting network instead of leaving the user
 * with a bare "Pool overlaps" (a real support case: an upstream compose file
 * pinned a subnet another stack already occupied).
 */
async function emitNetworkHints(name: string, output: string, emit: (line: string) => void): Promise<void> {
  const kind = detectNetworkError(output)
  if (!kind) return
  try {
    const networks = await listNetworksFor(getHosts()[0])
    if (kind === 'overlap') {
      const conflicts = findSubnetConflicts(await requestedSubnets(name), networks)
      for (const c of conflicts) {
        emit(
          `⚠ this stack requests subnet ${c.requested}, which overlaps existing network "${c.network}" (${c.subnet}${
            c.containers ? `, used by ${c.containers} container${c.containers > 1 ? 's' : ''}` : ', unused'
          })`,
        )
      }
      if (!conflicts.length) emit('⚠ a network this stack defines overlaps an existing docker network')
      emit('→ fix: change the subnet under networks/ipam in the compose file, or remove the conflicting network below if it is unused')
    } else {
      emit('⚠ docker has no free address pools left for a new network (too many existing networks)')
      const unused = networks.filter((n) => !n.builtin && n.containers === 0)
      if (unused.length) emit(`→ unused networks that could be removed: ${unused.map((n) => n.name).join(', ')}`)
    }
  } catch {
    // hints are best-effort — never mask the original failure
  }
}

/**
 * One operation per stack at a time, whatever started it. Two updates from git
 * race on `git reset` in the same folder, and an update waits minutes for its
 * services: an "up" in between would be undone by its rollback.
 */
export const stackLock = createContainerLock()
export const stackKey = (name: string) => `stack::${name}`

/** Throws ContainerBusyError while an operation runs on the stack. */
export function assertStackFree(name: string): void {
  const key = stackKey(name)
  if (stackLock.isBusy(key)) throw new ContainerBusyError(key, stackLock.holder(key) || 'another operation')
}

/** One compose command of an operation, with hints when it fails. */
async function composeStep(name: string, args: string[], emit: (line: string) => void, timeoutMs?: number): Promise<'ok' | 'failed' | 'timed out'> {
  emit(`$ docker compose -p ${name} ${args.join(' ')}`)
  const lines: string[] = []
  const { code, timedOut } = await runCompose(
    name,
    args,
    (l) => {
      lines.push(l)
      emit(l)
    },
    timeoutMs,
  )
  if (timedOut) {
    emit('✗ stopped: it did not finish in time')
    return 'timed out'
  }
  if (code === 0) return 'ok'
  emit(`✗ exited with code ${code}`)
  if (pullInterruptedByPrune(lines.join('\n'))) emit(`⚠ ${PRUNE_INTERRUPTED_HINT}`)
  await emitNetworkHints(name, lines.join('\n'), emit)
  return 'failed'
}

/** Run a stack operation (up/down/restart/pull) as a streamed op. */
export async function runStackOp(name: string, op: StackOp, emit: (line: string) => void): Promise<boolean> {
  if (op === 'pull') return (await updateStack(name, emit)).ok
  return stackLock.run([stackKey(name)], `"${op}"`, async () => {
    for (const args of composeArgs(op)) {
      // Without -t Podman kills every app at once (Docker uses each one's own stop time).
      // shortcut: each app gets the stack's longest stop time, so one that hangs is killed later than its own
      if (args[0] === 'restart' && (await engineOf(getHosts()[0]!)).podman) {
        args.push('-t', String(Math.max(10, ...(await stackContainers(name)).map((c) => c.stopTimeout))))
      }
      if ((await composeStep(name, args, emit)) !== 'ok') return false
    }
    emit('✓ done')
    return true
  })
}

interface StackContainer {
  id: string
  service: string
  image: string
  imageId: string
  /** the image as Docker lists it, which is how the update checks know it */
  listedImage: string
  running: boolean
  neverStarted: boolean
  worked: boolean
  /** seconds it may take to stop */
  stopTimeout: number
  /** ms; the list only has seconds */
  created: number
}

async function stackContainers(name: string): Promise<StackContainer[]> {
  const host = getHosts()[0]
  const docker = getDockerFor(host)
  const list = (await listContainersFor(host)).filter((c) => c.project === name && c.service && c.labels['com.docker.compose.oneoff'] !== 'True')
  const found = await Promise.all(
    list.map(async (c) => {
      let info: any
      try {
        info = await (docker.getContainer(c.id).inspect as any)(oneShot())
      } catch (e: any) {
        if (e?.statusCode === 404) return [] // gone since the listing
        throw e
      }
      const state = info.State ?? {}
      return [{
        id: c.id,
        service: c.service!,
        image: info.Config?.Image || '',
        imageId: info.Image,
        listedImage: c.image,
        running: !!state.Running,
        neverStarted: !state.Running && !!state.StartedAt?.startsWith('0001-'),
        worked: workedBefore(state),
        stopTimeout: Number(info.Config?.StopTimeout) || 10,
        created: Date.parse(info.Created) || c.createdAt,
      }]
    }),
  )
  return found.flat().sort((a, b) => b.created - a.created) // newest first; Podman lists the oldest first
}

interface MovedName {
  image: string
  newId: string
  /** what it meant before the download, null for nothing */
  beforePull: string | null
  /** what it meant for this stack before, null when its containers disagree */
  oldId: string | null
  /** the containers an update replaces */
  stale: StackContainer[]
}

/** The containers per image name. An image pinned to a digest has no name to move. */
const byName = (containers: StackContainer[]) => Map.groupBy(containers.filter((c) => repoAndTag(c.image)), (c) => fullName(c.image))

/** Image names that now mean something else than what a container of the stack runs. */
async function movedNames(before: StackContainer[], meant: Map<string, string | null>): Promise<MovedName[]> {
  const docker = getDockerFor(getHosts()[0])
  const moved: MovedName[] = []
  for (const [name, users] of byName(before)) {
    const image = users[0]!.image
    const newId = await imageIdOf(docker, image)
    if (!newId || users.every((c) => c.imageId === newId)) continue
    // Going back must never mean going further back than the container that works
    // now (and writes the data): a stopped leftover of a service can be much older.
    // When none works, it's the newest one (stackContainers lists those first).
    const working = users.filter((c) => c.worked)
    const ids = new Set((working.length ? working : users.slice(0, 1)).map((c) => c.imageId))
    moved.push({ image, newId, beforePull: meant.get(name) ?? null, oldId: ids.size === 1 ? [...ids][0]! : null, stale: users.filter((c) => c.imageId !== newId) })
  }
  return moved
}

/**
 * Wait until the new containers of these services work. Returns what doesn't
 * ("app: its health check fails"); `seen` holds the containers from before, so
 * one compose left alone isn't checked. Null when Docker can't say.
 */
async function brokenServices(name: string, services: Set<string>, seen: Set<string>, emit: (line: string) => void): Promise<string[] | null> {
  const docker = getDockerFor(getHosts()[0])
  let fresh: StackContainer[]
  try {
    fresh = (await stackContainers(name)).filter((c) => !seen.has(c.id) && services.has(c.service))
  } catch (e: any) {
    emit(`⚠ ${e?.message || e}`)
    return null
  }
  if (!fresh.length) return []
  const serviceOf = new Map(fresh.map((c) => [c.id, c.service]))
  for (const c of fresh) seen.add(c.id)
  emit(`Checking that the new containers work: ${[...new Set(serviceOf.values())].join(', ')}`)
  const results = await waitUntilAllFine(docker, [...serviceOf.keys()], (id, detail) => emit(`✓ ${serviceOf.get(id)}: ${detail}`))
  const broken: string[] = []
  for (const [id, { ok, detail }] of results) {
    if (ok) continue
    const service = serviceOf.get(id)!
    emit(`✗ ${service}: ${detail}`)
    broken.push(`${service}: ${detail}`)
    for (const line of await lastLogLines(docker, id)) emit(`  ${service} | ${line}`)
  }
  return broken
}

// Enough for slow starts; what is still waiting then usually waits forever.
const UP_TIMEOUT_MS = 20 * 60_000

/**
 * Update a stack: pull, up, then check the services that got a new image. When
 * one that worked before doesn't any more (or `up` itself fails), every changed
 * service goes back to its previous image, so services released together keep
 * matching versions. The last line emitted is always the summary: it ends up in
 * notifications, log lines don't.
 */
export async function updateStack(name: string, emit: (line: string) => void): Promise<{ ok: boolean }> {
  const hostId = getHosts()[0]!.id
  const docker = getDockerFor(getHosts()[0])
  const failed = (summary: string) => {
    emit(`✗ ${summary}`)
    return { ok: false }
  }
  const unreadable = (e: any) => {
    emit(`⚠ ${e?.message || e}`)
    return failed('could not read what the stack runs now, so it could not be rolled back either. Nothing was changed')
  }
  return stackLock.run([stackKey(name)], 'an update', async () => {
    let images: string[]
    try {
      images = (await stackContainers(name)).map((c) => c.image)
    } catch (e) {
      return unreadable(e)
    }
    return imageLock.run(imageKeys(hostId, images), 'an update', () => duringUpdate(async () => {
      let before: StackContainer[]
      const meant = new Map<string, string | null>() // what each image name means before the download
      try {
        before = await stackContainers(name)
        for (const [full, users] of byName(before)) meant.set(full, await imageIdOf(docker, users[0]!.image))
      } catch (e) {
        return unreadable(e)
      }
      const pending = before.map((c) => pendingDigest(hostId, c.listedImage)).filter((d): d is string => !!d)

      const [pull, up] = composeArgs('pull')
      const pulled = await composeStep(name, pull!, emit)
      let moved: MovedName[]
      try {
        moved = await movedNames(before, meant)
      } catch (e: any) {
        emit(`⚠ ${e?.message || e}`)
        return failed('could not read the downloaded images. Nothing was replaced, but the next Up installs them')
      }

      // Names that can't go back to what they meant, and why.
      const stuck = new Map<string, string>()
      const findStuck = async () => {
        for (const { image, newId } of moved) {
          const users = await otherUsers(docker, newId, name)
          if (!users || users.length) stuck.set(image, stillMeansNew(image, users))
        }
      }
      const warnStuck = () => {
        for (const reason of stuck.values()) emit(`⚠ ${reason}. The next Up of this stack installs it, so pin the previous version in the compose file first`)
      }
      // Nothing was replaced: the names this download moved go back, or the next Up
      // would install the new versions without checking them. One that was moved
      // before (a local build, a pull by hand) was meant to be.
      const namesBack = async () => {
        moved = moved.filter((m) => m.beforePull && m.beforePull !== m.newId)
        await findStuck()
        for (const { image, beforePull } of moved) {
          if (stuck.has(image)) continue
          await pointBack(docker, image, beforePull!).catch((e: any) => stuck.set(image, `${image} still means the new version (${e?.message || e})`))
        }
        warnStuck()
      }
      if (pulled !== 'ok') {
        await namesBack()
        return failed('the images could not all be downloaded. Nothing was replaced')
      }

      const changed = moved.flatMap((m) => m.stale)
      const worked = new Set(changed.filter((c) => c.worked).map((c) => c.service))
      const seen = new Set(before.map((c) => c.id))

      const started = await composeStep(name, up!, emit, UP_TIMEOUT_MS)
      if (started !== 'ok' && (await untouched(name, before))) {
        await namesBack()
        return failed(`update failed (docker compose up ${started === 'failed' ? 'failed' : 'did not finish'}). Nothing was replaced: everything is as it was`)
      }
      if (started === 'timed out') {
        // It waited for something, which may be busy moving data: a rollback would
        // stop that halfway, or start an old version on data already moved.
        const waiting = (await stackContainers(name).catch(() => [])).filter((c) => !seen.has(c.id) && c.neverStarted).map((c) => c.service)
        return failed(
          `docker compose up did not finish within ${UP_TIMEOUT_MS / 60_000} minutes${waiting.length ? ` (not started yet: ${waiting.join(', ')})` : ''}. ` +
            'Nothing was rolled back, as a service may be busy with its data: check this stack by hand',
        )
      }
      const broken = started === 'ok' ? await brokenServices(name, worked, seen, emit) : ['docker compose up failed']
      if (!broken) return failed('updated, but homeport could not check whether it works: check this stack by hand')
      if (!broken.length) {
        for (const c of changed) markUpdated(hostId, c.image)
        holdUpdate(hostId, `stack:${name}`, null)
        emit('✓ done')
        return { ok: true }
      }

      const problem = `update failed (${broken.join('; ')})`
      // nothing worked before: there is nothing better to go back to
      if (!worked.size) return failed(`${problem}${changed.length ? '. Nothing was rolled back, as nothing that changed worked before either' : ''}`)
      const unclear = moved.filter((m) => !m.oldId).map((m) => m.image)
      if (unclear.length) {
        return failed(`${problem}. Nothing was rolled back: the stack ran different versions of ${unclear.join(', ')}, so going back could downgrade one. Check it by hand`)
      }

      emit('Putting the previous images back…')
      await findStuck()
      let stillBroken: string[]
      try {
        let back: Awaited<ReturnType<typeof composeStep>>
        try {
          // shortcut: another stack started while this runs gets the old image too.
          // An override file with image ids would avoid moving the name at all.
          for (const { image, oldId } of moved) await pointBack(docker, image, oldId!)
          back = await composeStep(name, [...up!, '--pull', 'never'], emit, UP_TIMEOUT_MS)
        } finally {
          for (const { image, newId } of moved) {
            if (!stuck.has(image)) continue
            await pointBack(docker, image, newId).catch((e: any) => {
              stuck.delete(image)
              emit(`⚠ ${image} now means the previous version. Pull it again before you recreate anything else that uses it: ${e?.message || e}`)
            })
          }
        }
        stillBroken = back === 'ok' ? ((await brokenServices(name, worked, seen, emit)) ?? ['the previous versions could not be checked']) : [`docker compose up ${back === 'failed' ? 'failed' : 'did not finish'}`]
      } catch (e: any) {
        emit(`⚠ ${e?.message || e}`)
        stillBroken = ['Docker reported an error']
      }
      if (pending.length) holdUpdate(hostId, `stack:${name}`, updateSignature(pending))
      warnStuck()
      return failed(
        stillBroken.length
          ? `${problem} and the ROLLBACK FAILED (${stillBroken.join('; ')}): check this stack by hand`
          : `${problem}, rolled back: the previous versions are running again`,
      )
    }))
  })
}

/** Does the stack still have exactly the containers it had, in the same state? No when Docker can't say. */
async function untouched(name: string, before: StackContainer[]): Promise<boolean> {
  try {
    const key = (list: StackContainer[]) => list.map((c) => `${c.id} ${c.running}`).sort().join()
    return key(await stackContainers(name)) === key(before)
  } catch {
    return false
  }
}
