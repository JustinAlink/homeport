import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import type Docker from 'dockerode'
import { recordActivity } from './alerts'
import { dayKey } from './auto-update-core'
import { KEEP_DAYS, planCleanup } from './cleanup-core'
import { getConfig } from './config'
import { getDockerFor } from './docker'
import { guard } from './guard'
import { getHosts, type HostConfig } from './hosts'
import { log } from './log'
import { listOps } from './ops'
import { listImagesFor } from './storage'
import { updateRunning } from './update-guard'
import { formatBytes } from '../../shared/utils/bytes.ts'

// Once a day, when switched on: remove images nothing has used for a week, and
// build cache as old. Never a volume, a container or an image with a name.
// Images go one by one and never by force, so Docker itself refuses any that
// is in use, and a pull that is running elsewhere keeps its layers.

// after the default auto-update hour (4); later the same day if homeport was off or busy then
const FROM_HOUR = 5
const TIMEOUT_MS = 10 * 60_000

interface CleanupState {
  lastDay?: string
  /** host id → image id → unused since */
  seen?: Record<string, Record<string, number>>
}

const stateFile = () => join(process.env.HOMEPORT_DATA_DIR || '/data', 'cleanup.json')
let state: CleanupState | null = null // also what counts when the file isn't writable

function loadState(): CleanupState {
  if (!state) {
    try {
      state = JSON.parse(readFileSync(stateFile(), 'utf8')) as CleanupState
    } catch {
      state = {} // lost: every image gets its full week again
    }
  }
  return state
}

function saveState() {
  try {
    mkdirSync(dirname(stateFile()), { recursive: true })
    writeFileSync(stateFile(), JSON.stringify(loadState()))
  } catch {
    // read-only data dir: the copy in memory counts until a restart
  }
}

/** Build cache not used for a week. Not docker.pruneBuilder(): it drops its options, and with them the age. */
async function pruneBuildCache(docker: Docker): Promise<number> {
  const res: any = await new Promise((resolve, reject) => {
    ;(docker as any).modem.dial(
      {
        path: '/build/prune?',
        method: 'POST',
        options: { filters: JSON.stringify({ until: [`${KEEP_DAYS * 24}h`] }) },
        abortSignal: AbortSignal.timeout(TIMEOUT_MS),
        statusCodes: { 200: true, 404: 'not found', 500: 'server error' },
      },
      (err: unknown, data: unknown) => (err ? reject(err) : resolve(data)),
    )
  })
  return res?.SpaceReclaimed || 0
}

const reason = (e: any, needs: string) => (e?.statusCode === 403 ? `refused by the socket proxy, which needs ${needs}` : e?.message || String(e))

async function cleanHost(host: HostConfig, now: number) {
  const cfg = getConfig()
  const docker = getDockerFor(host)
  const done: string[] = []
  const failed: string[] = []

  if (cfg.cleanupImages) {
    try {
      const all = (loadState().seen ??= {})
      const plan = planCleanup(await listImagesFor(host), all[host.id] ?? {}, now)
      all[host.id] = plan.seen
      let count = 0
      let bytes = 0
      for (const image of plan.remove) {
        try {
          await docker.getImage(image.id).remove({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) } as any)
          delete plan.seen[image.id]
          count++
          bytes += image.size
        } catch (e: any) {
          if (e?.statusCode === 404 || e?.statusCode === 409) continue // gone already, or in use after all
          failed.push(`images: ${reason(e, 'IMAGES=1 and POST=1')}`)
          break
        }
      }
      // images share layers, so the sum is the most it can be
      if (count) done.push(`${count} image${count === 1 ? '' : 's'} (up to ${formatBytes(bytes)})`)
    } catch (e: any) {
      failed.push(`images: ${reason(e, 'IMAGES=1')}`)
    }
  }
  if (cfg.cleanupBuildCache) {
    try {
      const bytes = await pruneBuildCache(docker)
      if (bytes) done.push(`${formatBytes(bytes)} of build cache`)
    } catch (e: any) {
      // 404: Podman has none of its own; its build layers are images, which the image cleanup covers
      if (e?.statusCode !== 404) failed.push(`build cache: ${reason(e, 'BUILD=1 and POST=1')}`)
    }
  }

  if (done.length) {
    log.info('cleanup', `removed ${done.join(' and ')} on ${host.name}`)
    recordActivity({ id: `cleanup|${host.id}`, name: 'Cleanup', host: host.name, kind: 'cleanup', from: '', to: `removed ${done.join(' and ')}`, at: now })
  }
  if (failed.length) {
    log.warn('cleanup', `failed on ${host.name}`, failed.join('; '))
    recordActivity({ id: `cleanup|${host.id}`, name: 'Cleanup', host: host.name, kind: 'cleanup', from: 'failed', to: failed.join('; '), at: now })
  }
}

export const maybeCleanup = guard(async () => {
  const cfg = getConfig()
  if (cfg.demo || !cfg.allowStacks || !(cfg.cleanupImages || cfg.cleanupBuildCache)) return
  const now = new Date()
  const today = dayKey(now)
  if (now.getHours() < FROM_HOUR || loadState().lastDay === today) return
  // an update or a build in progress may need what looks unused: the next tick tries again
  if (updateRunning() || listOps().some((o) => !o.done)) return

  loadState().lastDay = today
  for (const host of getHosts()) await cleanHost(host, now.getTime())
  saveState()
})
