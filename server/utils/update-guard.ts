import type Docker from 'dockerode'
import { getConfig } from './config'
import { oneShot } from './docker'
import { createDemuxer } from './logs-core'
import { exitText, judge, repoAndTag, waitBudgetMs } from './update-guard-core'

const POLL_MS = 2_000
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Watch a just-started container until it works or definitely doesn't
 * (update-guard-core). Fail-open when Docker stops answering: without it there
 * is no rollback to do either.
 */
export async function waitUntilFine(docker: Docker, id: string): Promise<{ ok: boolean; detail: string }> {
  const began = Date.now()
  let startedAt: string | undefined
  let upSince = began
  let budget = waitBudgetMs(null)
  let lastExit: string | undefined
  for (;;) {
    let info: any
    let missing = false
    try {
      info = await (docker.getContainer(id).inspect as any)(oneShot())
    } catch (e: any) {
      missing = e?.statusCode === 404
    }
    // an app can't remove its own container: someone took over, and putting the
    // old version back would undo what they just did
    if (missing) return { ok: true, detail: 'not checked: it was removed or replaced meanwhile' }
    if (info) budget = waitBudgetMs(info.State?.Health ? info.Config?.Healthcheck : null)
    const outOfTime = Date.now() - began >= budget
    if (info) {
      if (info.State?.StartedAt !== startedAt) {
        startedAt = info.State?.StartedAt
        upSince = Date.now()
      }
      if (info.State && (!info.State.Running || info.State.Restarting)) lastExit = exitText(info.State)
      const verdict = judge(
        { state: info.State ?? {}, restarts: info.RestartCount ?? 0, restartPolicy: info.HostConfig?.RestartPolicy?.Name || 'no', lastExit },
        Date.now() - upSince,
        outOfTime,
      )
      if (verdict.kind !== 'wait') return { ok: verdict.kind === 'fine', detail: verdict.detail }
    } else if (outOfTime) return { ok: true, detail: 'not checked: Docker did not answer' }
    await wait(POLL_MS)
  }
}

/** The image a name points at now, or null when there is none (or Docker doesn't answer). */
export async function imageIdOf(docker: Docker, image: string): Promise<string | null> {
  try {
    return (await (docker.getImage(image).inspect as any)(oneShot()))?.Id ?? null
  } catch {
    return null
  }
}

/** Point an image name back at an older image, so the next recreate doesn't bring the failed one back. */
export async function pointBack(docker: Docker, image: string, imageId: string): Promise<void> {
  const name = repoAndTag(image)
  if (name && (await imageIdOf(docker, image)) !== imageId) await docker.getImage(imageId).tag(name)
}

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
