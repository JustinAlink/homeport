import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { hostname } from 'node:os'
import { getConfig } from './config'
import { getHosts } from './hosts'
import { listContainersFor } from './docker'
import { getUpdateMap, runUpdateSweep, applyUpdate, registryDigest } from './updates'
import { listStackDirs, updateStack } from './stacks'
import { dispatch } from './alerts'
import { dayKey, isAutoUpdateDue, planAutoUpdate } from './auto-update-core'
import { readyAt, updateSignature } from '../../shared/utils/auto-update.ts'
import { selfIdPrefix } from './self-update-core'
import { guard } from './guard'
import { log } from './log'

// Scheduled automatic updates: once per day, in the configured hour, refresh
// the update cache and apply updates to everything opted in (target list or
// `hub.autoupdate=true` label). Managed stacks go through `compose pull && up`;
// everything else gets the direct pull + recreate. homeport itself is skipped,
// and so is the rest of its compose project (see auto-update-core). New images
// wait a few days first, and one that was rolled back waits for the next image.
// Results are pushed through the alert channels and land in the alert log.

const stateFile = () => join(process.env.HOMEPORT_DATA_DIR || '/data', 'auto-update.json')

interface AutoState {
  lastDay?: string
  /** host id → container name or `stack:<name>` → the update that was rolled back (updateSignature) */
  rolledBack?: Record<string, Record<string, string>>
}

let state: AutoState | null = null // also what counts when the state file isn't writable

function loadState(): AutoState {
  if (!state) {
    try {
      state = JSON.parse(readFileSync(stateFile(), 'utf8')) as AutoState
    } catch {
      state = {}
    }
  }
  return state
}

function saveState() {
  try {
    mkdirSync(dirname(stateFile()), { recursive: true })
    writeFileSync(stateFile(), JSON.stringify(loadState()))
  } catch {
    // read-only data dir: the copy in memory still counts until a restart
  }
}

/** Rolled-back updates by host, for the Updates page. */
export const rolledBackUpdates = () => loadState().rolledBack ?? {}

/** Remember (or, after a success, forget) the update that was rolled back. */
function holdUpdate(hostId: string, name: string, signature: string | null) {
  const all = (loadState().rolledBack ??= {})
  const host = (all[hostId] ??= {})
  if (signature) host[name] = signature
  else delete host[name]
  saveState()
}

async function notify(name: string, host: string, ok: boolean, error: string) {
  try {
    await dispatch({ id: `auto|${host}|${name}`, name, host, kind: 'updated', from: 'auto-update', to: ok ? '' : error, at: Date.now() })
  } catch {
    // notification failure never blocks the update run
  }
}

export const maybeAutoUpdate = guard(async () => {
  const cfg = getConfig()
  if (cfg.demo || !cfg.autoUpdateEnabled || !cfg.allowUpdates || !cfg.updateCheckEnabled) return

  const now = new Date()
  const todayKey = dayKey(now)
  if (!isAutoUpdateDue(now.getHours(), cfg.autoUpdateHour, loadState().lastDay, todayKey)) return

  // mark first — a crash mid-run must not retry-loop for the rest of the hour
  loadState().lastDay = todayKey
  saveState()

  await runUpdateSweep(true) // fresh digests before deciding anything
  const map = getUpdateMap()
  const hosts = getHosts()
  const managed = cfg.allowStacks ? listStackDirs().map((d) => d.name) : []

  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i]
    let containers
    try {
      containers = await listContainersFor(host)
    } catch (e) {
      // Scheduled + unattended: a silently-skipped host is the worst case — the
      // user thinks auto-update ran. Say so.
      log.warn('auto-update', `skipping host "${host.name}" — could not list containers`, e)
      continue
    }
    const candidates = containers.flatMap((c) => {
      const e = map[`${host.id}|${c.image}`]
      if (e?.status !== 'update') return []
      const ready = readyAt(e, cfg.autoUpdateMinAgeDays, now.getTime()) <= now.getTime()
      return [{ id: c.id, name: c.name, image: e.ref ?? c.image, project: c.project, labels: c.labels, digest: e.remoteDigest ?? '', ready }]
    })

    const self = selfIdPrefix(hostname()) // inside a container, hostname = own short container id
    const plan = planAutoUpdate({
      candidates,
      targets: cfg.autoUpdateTargets,
      managedStacks: i === 0 ? managed : [], // the compose CLI only reaches the primary host
      selfIdPrefix: self ?? undefined,
      // from ALL containers, not the candidates: homeport itself may have no update today
      selfProject: self ? (containers.find((c) => c.id.startsWith(self))?.project ?? null) : null,
      rolledBack: rolledBackUpdates()[host.id],
      unchecked: new Set(
        cfg.autoUpdateMinAgeDays
          ? containers.flatMap((c) => {
              const status = map[`${host.id}|${c.image}`]?.status
              return c.project && (!status || status === 'error') ? [c.project] : []
            })
          : [],
      ),
    })
    // Earlier updates in this run can take a while, and a pull takes whatever the
    // name means by then: an image pushed since the check hasn't waited at all.
    const unchanged = async (cs: typeof candidates) => {
      if (!cfg.autoUpdateMinAgeDays) return true
      for (const c of cs) if ((await registryDigest(host, c.image)) !== c.digest) return false
      return true
    }
    const changedNote = (name: string) => log.info('auto-update', `skipped "${name}" on ${host.name}: its image changed since the check (or the registry didn't answer), so it waits again`)
    for (const s of plan.skipped) {
      if (s.reason === 'self-project') {
        log.info('auto-update', `skipped "${s.name}" on ${host.name}: it is in homeport's own compose project, update it from the host`)
      } else if (s.reason === 'too-new') {
        log.info('auto-update', `skipped "${s.name}" on ${host.name}: the new image waits ${cfg.autoUpdateMinAgeDays} days first`)
      } else if (s.reason === 'unchecked') {
        log.warn('auto-update', `skipped "${s.name}" on ${host.name}: one of its images could not be checked, so how new it is isn't known`)
      } else if (s.reason === 'rolled-back') {
        log.info('auto-update', `skipped "${s.name}" on ${host.name}: this image was rolled back before, waiting for a newer one`)
      }
    }

    for (const stack of plan.stacks) {
      const lines: string[] = []
      let ok = false
      const pending = candidates.filter((c) => c.project === stack)
      if (!(await unchanged(pending))) {
        changedNote(`stack ${stack}`)
        continue
      }
      const signature = updateSignature(pending.map((c) => c.digest))
      try {
        const r = await updateStack(stack, (l) => lines.push(l))
        ok = r.ok
        if (ok || r.rolledBack !== undefined) holdUpdate(host.id, `stack:${stack}`, ok ? null : signature)
      } catch (e: any) {
        lines.push(e?.message || String(e))
      }
      // Durable trail — the op buffer is ephemeral and this runs unattended overnight.
      if (ok) log.info('auto-update', `updated stack "${stack}" on ${host.name}`)
      else log.error('auto-update', `stack "${stack}" on ${host.name} failed`, lines.at(-1) || 'compose pull failed')
      await notify(`stack ${stack}`, host.name, ok, lines.at(-1) || 'compose pull failed')
    }
    for (const c of plan.directs) {
      if (!(await unchanged([c]))) {
        changedNote(c.name)
        continue
      }
      try {
        await applyUpdate(host, c.id)
        holdUpdate(host.id, c.name, null)
        log.info('auto-update', `updated "${c.name}" on ${host.name}`)
        await notify(c.name, host.name, true, '')
      } catch (e: any) {
        if (e?.rolledBack !== undefined) holdUpdate(host.id, c.name, updateSignature([c.digest]))
        log.error('auto-update', `"${c.name}" on ${host.name} failed`, e)
        await notify(c.name, host.name, false, e?.message || 'update failed')
      }
    }
  }
})
