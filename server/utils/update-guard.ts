import type Docker from 'dockerode'
import { getConfig } from './config'
import { oneShot } from './docker'
import { createContainerLock } from './container-lock-core'
import { createDemuxer } from './logs-core'
import { exitText, fullName, judge, repoAndTag, SETTLE_MS, waitBudgetMs, type Verdict } from './update-guard-core'

const POLL_MS = 2_000
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Look {
  startedAt?: string
  upSince: number
  budget: number
  lastExit?: string
  stopped: boolean
}

/** One look at a container. Fail-open when Docker stops answering: without it there is no rollback to do either. */
async function look(docker: Docker, id: string, began: number, w: Look): Promise<Verdict> {
  const now = Date.now()
  let info: any
  try {
    info = await (docker.getContainer(id).inspect as any)(oneShot())
  } catch (e: any) {
    // an app can't remove its own container: someone took over, and putting the
    // old version back would undo what they just did
    if (e?.statusCode === 404) return { kind: 'fine', detail: 'not checked: it was removed or replaced meanwhile' }
    return now - began >= w.budget ? { kind: 'fine', detail: 'not checked: Docker did not answer' } : { kind: 'wait' }
  }
  const state = info.State ?? {}
  w.budget = waitBudgetMs(state.Health ? info.Config?.Healthcheck : null)
  if (state.StartedAt !== w.startedAt) {
    w.startedAt = state.StartedAt
    w.upSince = now
  }
  const policy = info.HostConfig?.RestartPolicy
  const stopped = !state.Running && !state.Restarting
  if (!state.Running || state.Restarting) w.lastExit = exitText(state)
  const verdict = judge(
    { state, restarts: info.RestartCount ?? 0, restartPolicy: policy?.Name || 'no', maxRetries: policy?.MaximumRetryCount, lastExit: w.lastExit },
    { upForMs: now - w.upSince, elapsedMs: now - began, outOfTime: now - began >= w.budget, stillStopped: stopped && w.stopped },
  )
  w.stopped = stopped
  return verdict
}

export type CheckResult = { ok: boolean; detail: string }

/**
 * Watch just-started containers until each works or definitely doesn't
 * (update-guard-core). One that fails keeps being looked at while the others
 * start, and a little longer: an app that exits until its database is ready
 * works by then.
 */
export async function waitUntilAllFine(docker: Docker, ids: string[], onFine?: (id: string, detail: string) => void): Promise<Map<string, CheckResult>> {
  const began = Date.now()
  const looks = new Map<string, Look>(ids.map((id) => [id, { upSince: began, budget: waitBudgetMs(null), stopped: false }]))
  const fine = new Map<string, CheckResult>()
  let lastFine = began
  for (;;) {
    const open = ids.filter((id) => !fine.has(id))
    const verdicts = await Promise.all(open.map((id) => look(docker, id, began, looks.get(id)!)))
    verdicts.forEach((v, i) => {
      if (v.kind !== 'fine') return
      fine.set(open[i]!, { ok: true, detail: v.detail })
      lastFine = Date.now()
      onFine?.(open[i]!, v.detail)
    })
    const settling = fine.size > 0 && Date.now() - lastFine < SETTLE_MS
    if (verdicts.every((v) => v.kind === 'fine' || (v.kind === 'bad' && !(v.mayRecover && settling)))) {
      const bad = new Map(verdicts.flatMap((v, i) => (v.kind === 'bad' ? [[open[i]!, { ok: false, detail: v.detail }] as const] : [])))
      return new Map([...fine, ...bad])
    }
    await wait(POLL_MS)
  }
}

export async function waitUntilFine(docker: Docker, id: string): Promise<CheckResult> {
  return (await waitUntilAllFine(docker, [id])).get(id)!
}

// No progress at all for this long means the connection is gone. Without a limit
// the update would never end, and hold up every other one.
const PULL_STALL_MS = 10 * 60_000

/** Pull an image, giving up when nothing arrives any more. */
export function pullImage(docker: Docker, image: string, authconfig: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const ctl = new AbortController()
    let timer: NodeJS.Timeout
    const alive = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        reject(new Error(`the download stopped: nothing arrived for ${PULL_STALL_MS / 60_000} minutes`))
        ctl.abort()
      }, PULL_STALL_MS)
    }
    const end = (e: unknown) => {
      clearTimeout(timer)
      if (e) reject(e)
      else resolve()
    }
    alive()
    docker.pull(
      image,
      { abortSignal: ctl.signal },
      (err: any, stream: any) => {
        if (err) return end(err)
        // a download that fails halfway still ends normally, with the error as its last message
        docker.modem.followProgress(stream, (e: any, messages: any[] = []) => {
          const failed = messages.find((m) => m?.error || m?.errorDetail)
          end(e ?? (failed && new Error(failed.errorDetail?.message || failed.error)))
        }, alive)
      },
      authconfig as any,
    )
  })
}

/**
 * One operation per image name at a time. They move names for a moment, and put
 * them back later: two at once could leave a name on an older version than an
 * app already runs, which the next recreate would then downgrade.
 */
export const imageLock = createContainerLock()
export const imageKeys = (hostId: string, images: string[]) => [...new Set(images.filter((i) => repoAndTag(i)).map((i) => `${hostId}::${fullName(i)}`))]

/** The image a name points at now, or null when there is none. Throws when Docker can't say. */
export async function imageIdOf(docker: Docker, image: string): Promise<string | null> {
  try {
    return (await (docker.getImage(image).inspect as any)(oneShot()))?.Id ?? null
  } catch (e: any) {
    if (e?.statusCode === 404) return null
    throw e
  }
}

/** Point an image name back at an older image, so the next recreate doesn't bring the failed one back. */
export async function pointBack(docker: Docker, image: string, imageId: string): Promise<void> {
  const name = repoAndTag(image)
  if (name && (await imageIdOf(docker, image)) !== imageId) await docker.getImage(imageId).tag(name)
}

/**
 * What else runs an image (stopped containers count), or null when Docker can't
 * say. A name it has must then stay on it: moved to an older image, it would
 * downgrade that app the next time it is recreated, and an older database can't
 * read newer data.
 */
export async function otherUsers(docker: Docker, imageId: string, stack?: string): Promise<string[] | null> {
  try {
    const all = await docker.listContainers({ all: true, ...oneShot() })
    return all
      .filter((c) => c.ImageID === imageId && (!stack || c.Labels?.['com.docker.compose.project'] !== stack))
      .map((c) => (c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, ''))
  } catch {
    return null
  }
}

export const stillMeansNew = (image: string, users: string[] | null) =>
  `${image} still means the new version (${users ? `also used by ${users.join(', ')}` : 'homeport could not see what else uses it'})`

/**
 * The end of a container's log, to show why it failed (best-effort). Empty when
 * logs are switched off: what it returns ends up where viewers can read it.
 * `full` leaves long lines whole, for outsideText to mask before they are cut.
 */
export async function lastLogLines(docker: Docker, id: string, { timeoutMs = 15_000, full = false } = {}): Promise<string[]> {
  if (!getConfig().logsEnabled) return []
  try {
    const buf = (await docker.getContainer(id).logs({ follow: false, stdout: true, stderr: true, tail: 15, abortSignal: AbortSignal.timeout(timeoutMs) } as any)) as unknown as Buffer
    const text = createDemuxer().push(new Uint8Array(buf)).map((s) => s.text).join('')
    return text.split(/\r?\n/).filter((l) => l.trim()).slice(-15).map((l) => (full ? l : l.slice(0, 500)))
  } catch {
    return []
  }
}

let running = 0

/** Run an update, so the scheduled cleanup can't remove the image a rollback needs. */
export async function duringUpdate<T>(fn: () => Promise<T>): Promise<T> {
  running++
  try {
    return await fn()
  } finally {
    running--
  }
}

export const updateRunning = () => running > 0
