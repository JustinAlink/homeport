import { getConfig } from './config'
import { getHosts, type HostConfig } from './hosts'
import { beingReplaced, getDockerFor, listContainersFor, oneShot } from './docker'
import { parseImageRef, digestMatches, pickDueChecks, isBareImageId, authForImage, hasExplicitTag, pinnedDigest, pullInterruptedByPrune, PRUNE_INTERRUPTED_HINT, type UpdateEntry } from './registry-core'
import { buildCreatePayload, type ApplyStep } from './recreate-core'
import { listStackDirs } from './stacks'
import { dispatch } from './alerts'
import { guard } from './guard'
import { createContainerLock, ContainerBusyError } from './container-lock-core'
import { findNewer, tagKindOf, withTag } from './versions-core'
import { listTags, tagDigest } from './versions'
import { log } from './log'
import { findSelfId } from './self-update'
import { seenTimes } from './auto-update-core'
import { keyOf, load, markUpdated, persist } from './update-cache'
import { workedBefore } from './update-guard-core'
import { duringUpdate, imageIdOf, lastLogLines, pointBack, updateRunning, waitUntilFine } from './update-guard'

// Image update detection + apply.
// Detection is DAEMON-side: GET /distribution/{image}/json (dockerode
// image.distribution()) makes the daemon ask the registry for the current digest —
// no hand-rolled registry auth, works with whatever the daemon can pull. Needs
// DISTRIBUTION=1 on the socket proxy. Results cached to <data>/updates.json.
// Apply (gated separately): pull, then watchtower-style stop→rename→create→start
// with a rename-back rollback. Compose-managed services will route through the
// stack runner once stacks land.
// Newer VERSIONS (10.9.6 → 10.10.3) are a separate question the digest can't
// answer; versions.ts reads the registry's tag list for that.

const BATCH_PER_SWEEP = 10
const containerLock = createContainerLock()

/** Current update map (keyed `${hostId}|${image}`). */
export function getUpdateMap(): Record<string, UpdateEntry> {
  return load()
}

/**
 * Newer-version info from the registry's tag list. Only tags that look like versions
 * are looked up (latest has nothing to compare). A failed lookup keeps the previous
 * answer for a week rather than flapping the "newer version" note on and off.
 */
async function versionInfo(image: string, tag: string, prev: UpdateEntry | undefined, now: number): Promise<Partial<UpdateEntry>> {
  if (tagKindOf(tag) === 'floating') return { tagKind: 'floating' }
  try {
    const creds = getConfig().registryCreds
    const tags = await listTags(image, creds)
    const found = findNewer(tag, tags)
    // a tag+digest pin (`x:1.2@sha256:…`) is bumped by pasting the new tag AND its
    // digest, so look those up for the offered versions (best-effort: no digest, no
    // copyable pin, the version is still shown)
    let rebuilt: UpdateEntry['rebuilt']
    if (parseImageRef(image).digestPinned) {
      for (const v of [found.newer, found.newerSameMajor]) {
        if (v) v.digest = (await tagDigest(image, v.tag, creds).catch(() => null)) ?? undefined
      }
      // the pin never moves, but its tag may have been rebuilt since it was taken
      const tagNow = await tagDigest(image, tag, creds).catch(() => null)
      if (tagNow && tagNow !== pinnedDigest(image)) rebuilt = { digest: tagNow }
    }
    return { tagKind: tagKindOf(tag, tags), ...found, ...(rebuilt ? { rebuilt } : {}), versionsCheckedAt: now }
  } catch {
    const fresh = prev?.versionsCheckedAt && now - prev.versionsCheckedAt < 7 * 24 * 3600_000
    return fresh
      ? { tagKind: prev.tagKind, newer: prev.newer, newerSameMajor: prev.newerSameMajor, rebuilt: prev.rebuilt, versionsCheckedAt: prev.versionsCheckedAt }
      : { tagKind: tagKindOf(tag) }
  }
}

/**
 * Check one image. `createdAs` is the name a container using a bare image id was
 * created from (see UpdateEntry.ref): the registry is asked about that name, while
 * the local side stays the image the container actually runs.
 */
async function checkImage(host: HostConfig, image: string, now: number, prev?: UpdateEntry, createdAs?: string): Promise<UpdateEntry> {
  const named = createdAs && !isBareImageId(createdAs) ? createdAs : undefined
  const asName = named ?? image
  const entry = await checkDigest(host, image, now, named)
  if (named) entry.ref = named
  // a digest pin never gets a rebuild, but its TAG can still be behind (npm:2.16.0@sha256:…
  // while 2.17.0 is out): the pins that most need the newer-version check
  const pinnedWithTag = entry.status === 'pinned' && hasExplicitTag(asName)
  if (entry.status !== 'current' && entry.status !== 'update' && !pinnedWithTag) return entry
  return { ...entry, ...(await versionInfo(asName, parseImageRef(asName).tag, prev, now)) }
}

async function checkDigest(host: HostConfig, image: string, now: number, named?: string): Promise<UpdateEntry> {
  const asName = named ?? image
  if (parseImageRef(asName).digestPinned) return { status: 'pinned', checkedAt: now }
  // A bare id with no name to ask the registry about: an untagged local build.
  if (!named && isBareImageId(image)) return { status: 'local', checkedAt: now }

  const docker = getDockerFor(host)
  try {
    // The image the container runs. For a moved tag that is the OLD image, which
    // keeps its registry digest after losing its name, so comparing it with the
    // registry's current digest for the name says whether a newer one exists. These
    // containers used to read "local" and were never flagged or auto-updated.
    const local: any = await (docker.getImage(image).inspect as any)(oneShot())
    const repoDigests: string[] = local?.RepoDigests || []
    if (!repoDigests.length) return { status: 'local', checkedAt: now } // built locally — nothing to compare

    const authconfig = authForImage(asName, getConfig().registryCreds)
    const dist: any = await (docker.getImage(asName) as any).distribution({ ...oneShot(), authconfig })
    const remoteDigest: string = dist?.Descriptor?.digest || ''
    if (!remoteDigest) return { status: 'error', checkedAt: now, error: 'registry returned no digest' }

    const localDigest = repoDigests[0]?.split('@')[1]
    return {
      status: digestMatches(repoDigests, remoteDigest) ? 'current' : 'update',
      localDigest,
      remoteDigest,
      checkedAt: now,
    }
  } catch (e: any) {
    return { status: 'error', checkedAt: now, error: friendlyCheckError(e) }
  }
}

/** The digest the registry has for an image name right now, or null when it can't say. */
export async function registryDigest(host: HostConfig, image: string): Promise<string | null> {
  try {
    const authconfig = authForImage(image, getConfig().registryCreds)
    const dist: any = await (getDockerFor(host).getImage(image) as any).distribution({ ...oneShot(), authconfig })
    return dist?.Descriptor?.digest || null
  } catch {
    return null
  }
}

/**
 * Turn a raw daemon/proxy error into something actionable. The common one is a
 * 403 from docker-socket-proxy ("Request forbidden by administrative rules")
 * when DISTRIBUTION isn't allowed — the update check needs that endpoint.
 */
function friendlyCheckError(e: any): string {
  const raw = (e?.message || String(e || '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (pullInterruptedByPrune(raw)) return `${PRUNE_INTERRUPTED_HINT} (${raw.slice(0, 120)})`
  if (/403/.test(raw) && /forbidden|administrative rules/i.test(raw)) {
    return 'Docker socket-proxy blocked the registry check. Add DISTRIBUTION=1 to the socket-proxy to enable update checks.'
  }
  if (/401/.test(raw) && /unauthorized|no such image/i.test(raw)) {
    return 'Registry denied the check (401). The image is private or the name is wrong — homeport checks anonymously, so make the package public or verify the image reference.'
  }
  return raw.length > 200 ? raw.slice(0, 200) + '…' : raw || 'check failed'
}

/** The image name the first container listed with this bare image id was created from (Config.Image). */
async function createdAsName(host: HostConfig, containers: { id: string; image: string }[], image: string): Promise<string | undefined> {
  const c = containers.find((x) => x.image === image)
  if (!c) return undefined
  try {
    const inspect: any = await (getDockerFor(host).getContainer(c.id).inspect as any)(oneShot())
    return inspect?.Config?.Image || undefined
  } catch {
    return undefined // gone since the listing: checked as a plain local image
  }
}

/**
 * One throttled sweep across all hosts (called from the collector tick + check-now).
 * It stops while an update runs: that has moved the image name to the new version,
 * so it would note "up to date" and, after a rollback, keep saying so for a day.
 */
export const runUpdateSweep = guard(async (force = false) => {
  const cfg = getConfig()
  if (!cfg.updateCheckEnabled || cfg.demo || updateRunning()) return
  const now = Date.now()
  const intervalMs = cfg.updateCheckIntervalH * 3600 * 1000
  const map = load()
  const notify: { key: string; image: string; names: string; host: HostConfig; entry: UpdateEntry }[] = []

  for (const host of getHosts()) {
    let containers: Awaited<ReturnType<typeof listContainersFor>>
    try {
      containers = await listContainersFor(host)
    } catch (e) {
      log.warn('update-sweep', `skipping host "${host.name}" — could not list containers`, e)
      continue
    }
    if (updateRunning()) break
    const images = [...new Set(containers.map((c) => c.image))]
    const keys = images.map((i) => keyOf(host.id, i))
    const cacheView: Record<string, UpdateEntry | undefined> = {}
    keys.forEach((k, i) => (cacheView[images[i]] = map[k]))

    // Entries of images no container on this host uses any more (removed, or updated
    // onto another image) would otherwise stay forever, old "check failed" errors
    // included. Only for hosts that just listed fine, so an outage keeps its entries.
    const inUse = new Set(images)
    for (const k of Object.keys(map)) {
      if (k.startsWith(`${host.id}|`) && !inUse.has(k.slice(host.id.length + 1))) delete map[k]
    }

    const due = force ? images : pickDueChecks(images, cacheView, now, intervalMs, BATCH_PER_SWEEP)
    for (const image of due) {
      const key = keyOf(host.id, image)
      const entry = await checkImage(host, image, now, map[key], isBareImageId(image) ? await createdAsName(host, containers, image) : undefined)
      if (updateRunning()) break // started during the check, which may have seen its new version
      entry.notifiedDigest = map[key]?.notifiedDigest // survives re-checks
      Object.assign(entry, seenTimes(map[key], entry, now))
      map[key] = entry
      if (
        cfg.alertsEnabled &&
        cfg.alertUpdates &&
        entry.status === 'update' &&
        entry.remoteDigest &&
        entry.notifiedDigest !== entry.remoteDigest
      ) {
        const names = containers.filter((c) => c.image === image).map((c) => c.name).join(', ')
        notify.push({ key, image, names: names || image, host, entry })
      }
    }
  }

  // one notification per newly-seen digest — never repeated on later sweeps
  for (const n of notify) {
    await dispatch({ id: n.key, name: n.names, host: n.host.name, kind: 'update', from: n.entry.ref ?? n.image, to: n.entry.remoteDigest!, at: now })
    n.entry.notifiedDigest = n.entry.remoteDigest
  }

  persist()
})

type Emit = (line: string) => void

/** Apply an image update to a standalone container: pull, recreate, check it works, or put the old one back. */
export async function applyUpdate(host: HostConfig, containerId: string, emit?: Emit): Promise<{ steps: ApplyStep[]; newId: string }> {
  return swapContainer(host, containerId, { pull: true, emit })
}

/** Move a standalone container to another tag of its image (10.9.6 → 10.10.3), same swap and rollback. */
export async function switchVersion(host: HostConfig, containerId: string, tag: string, digest?: string, emit?: Emit): Promise<{ steps: ApplyStep[]; newId: string }> {
  return swapContainer(host, containerId, { pull: true, tag, digest, emit })
}

/** Recreate a container in place with a new environment (same image, no pull). */
export async function applyEnvChange(host: HostConfig, containerId: string, env: string[]): Promise<{ steps: ApplyStep[]; newId: string }> {
  return swapContainer(host, containerId, { pull: false, env })
}

/** Plain recreate: same image, same config — for containers in a weird state. */
export async function recreateContainer(host: HostConfig, containerId: string): Promise<{ steps: ApplyStep[]; newId: string }> {
  return swapContainer(host, containerId, { pull: false })
}

/**
 * Shared stop → rename → create → start → remove machinery (rollback = rename back).
 * An update (pull) also has to work before the old container goes; an environment
 * change or a recreate keeps the same image, so it only has to start.
 */
async function swapContainer(
  host: HostConfig,
  containerId: string,
  opts: { pull: boolean; env?: string[]; tag?: string; digest?: string; emit?: Emit },
): Promise<{ steps: ApplyStep[]; newId: string }> {
  const docker = getDockerFor(host)
  const steps: ApplyStep[] = []
  const fail = (msg: string) => {
    const e: any = new Error(msg)
    e.steps = steps // endpoint surfaces partial progress on failure
    return e
  }
  const step = (s: string, ok: boolean, detail?: string) => {
    steps.push({ step: s, ok, detail })
    if (!ok) throw fail(`${s}: ${detail || 'failed'}`)
  }

  const container = docker.getContainer(containerId)
  let inspect: any
  try {
    inspect = await container.inspect()
    step('inspect', true)
  } catch (e: any) {
    step('inspect', false, e?.message)
  }
  // `step` throws on failure, so we only get here on success — but don't leave the
  // rest of the swap depending on that side-effect to guard a raw null deref.
  if (!inspect) throw fail('inspect: no container data')

  // Compose-managed containers whose stack homeport manages must be updated
  // through the stack — recreating one here would desync it from what a later
  // `compose pull && up` deploys. Projects homeport has no compose file for
  // (started elsewhere) get the direct recreate: labels are copied over, so
  // compose keeps recognizing the container.
  const project = inspect.Config?.Labels?.['com.docker.compose.project']
  if (project && getConfig().allowStacks && listStackDirs().some((d) => d.name === project)) {
    const cname = String(inspect.Name || '').replace(/^\//, '')
    throw fail(
      opts.tag
        ? `${cname} is part of the "${project}" compose stack: change its version in the compose file (Stacks → ${project}).`
        : opts.pull
          ? `${cname} is part of the "${project}" compose stack — update it from Stacks → ${project} → Pull & up.`
          : `${cname} is part of the "${project}" compose stack — edit the environment in its compose file (Stacks → ${project}).`,
    )
  }

  // homeport's own container: this path stops the old container before starting
  // the new one, so it would stop homeport mid-swap and nothing would start the
  // replacement (Docker does not restart a container stopped through the API).
  // Self-update runs from a helper outside homeport for exactly this reason.
  if (host.id === getHosts()[0]?.id) {
    const selfId = await findSelfId()
    if (selfId && inspect.Id === selfId) {
      throw fail("This is homeport's own container: use Update homeport (sidebar or Settings → About), which updates it from outside.")
    }
  }

  const image = opts.tag ? withTag(inspect.Config?.Image, opts.tag) + (opts.digest ? `@${opts.digest}` : '') : inspect.Config?.Image
  const wasRunning = !!inspect.State?.Running
  // When the image changes (a pull or a version switch), settings that only came
  // from the old image must not be pinned onto the new one (stripImageDefaults).
  // Fail-open: without the old image's config the copy is as before.
  let oldImageConfig: Record<string, any> | undefined
  if (opts.pull) {
    try {
      oldImageConfig = (await docker.getImage(inspect.Image).inspect())?.Config ?? undefined
    } catch {
      oldImageConfig = undefined
    }
  }
  const plan = buildCreatePayload(inspect, image, { ...(opts.env ? { env: opts.env } : {}), ...(oldImageConfig ? { oldImageConfig } : {}) })
  const backupName = `${plan.name}-old-${Date.now()}`

  // one swap per container at a time (see container-lock-core): hold the live
  // name and the backup name, so a parallel update/env change/recreate can't
  // grab the renamed old container mid-swap
  const currentName = String(inspect.Name || '').replace(/^\//, '')
  const label = opts.tag ? 'a version switch' : opts.pull ? 'an update' : opts.env ? 'an environment change' : 'a recreate'
  const keys = [...new Set([plan.name, backupName, currentName])].map((n) => `${host.id}::${n}`)
  let newId = ''
  let hidden = false // only the swap that hid the old container shows it again, not a refused second one
  try {
    await containerLock.run(keys, label, () => duringUpdate(async () => {
      // 1. pull the fresh image (updates only — env edits keep the current image)
      const imageIdBefore = opts.pull ? await imageIdOf(docker, image) : null
      if (opts.pull) {
        opts.emit?.('Pulling the new image…')
        try {
          const authconfig = authForImage(image, getConfig().registryCreds)
          await new Promise<void>((resolve, reject) => {
            docker.pull(image, {}, (err: any, stream: any) => {
              if (err) return reject(err)
              docker.modem.followProgress(stream, (e: any) => (e ? reject(e) : resolve()))
            }, authconfig)
          })
          step('pull', true, image)
        } catch (e: any) {
          // Same translation the check path uses — a private-image 401 or a
          // socket-proxy 403 here should read clearly, not as raw daemon text.
          step('pull', false, friendlyCheckError(e))
        }
      }

      // 2. stop + rename the old container out of the way
      opts.emit?.('Replacing the container…')
      beingReplaced.add(inspect.Id)
      hidden = true
      try {
        if (wasRunning) await container.stop()
        await container.rename({ name: backupName })
        step('stop + rename old', true, backupName)
      } catch (e: any) {
        step('stop + rename old', false, e?.message)
      }

      // shortcut: if homeport itself is restarted during the check, the new version stays
      // unchecked and the old container is left, stopped, under its backup name. Save the
      // swap to disk and finish it at startup if that turns out to happen.

      // While the new one proves itself, a Docker restart must not bring the old one
      // back beside it: two copies of a database on the same files. Best-effort, the
      // rollback puts the policy back.
      const policy = inspect.HostConfig?.RestartPolicy
      const checkNew = opts.pull && workedBefore(inspect.State ?? {})
      if (checkNew && policy?.Name && policy.Name !== 'no') {
        try {
          await container.update({ RestartPolicy: { Name: 'no' } })
        } catch (e: any) {
          log.warn('updates', `could not pause the restart policy of "${backupName}" during its update`, e)
        }
      }

      // 3. create + start the replacement (rollback = rename back + restart)
      let stage = 'create + start new'
      try {
        const created = await docker.createContainer({ name: plan.name, ...plan.config } as any)
        newId = created.id
        for (const [net, epCfg] of Object.entries(plan.extraNetworks)) {
          try {
            await docker.getNetwork(net).connect({ Container: created.id, EndpointConfig: epCfg })
          } catch (ne: any) {
            steps.push({ step: `connect network ${net}`, ok: false, detail: `kept going — verify manually (${ne?.message || ne})` })
          }
        }
        await created.start()
        step(stage, true)
        if (checkNew) {
          stage = 'check it works'
          opts.emit?.('Checking that it works…')
          const result = await waitUntilFine(docker, created.id)
          if (!result.ok) throw new Error(result.detail)
          step(stage, true, result.detail)
        }
      } catch (e: any) {
        steps.push({ step: stage, ok: false, detail: e?.message })
        opts.emit?.('Putting the previous version back…')
        // rollback
        let rolledBack = false
        try {
          // The replacement still holds the name, so renaming the old one back
          // would 409 and leave the service down: remove it first. One that ran
          // gets a normal stop, so it can close its files before the old version
          // opens them.
          if (newId) {
            if (stage === 'check it works') {
              const logs = await lastLogLines(docker, newId)
              if (logs.length) steps.push({ step: 'last log lines of the new version', ok: false, detail: logs.join('\n') })
              await docker.getContainer(newId).stop().catch(() => {})
            }
            await docker.getContainer(newId).remove({ force: true })
          }
          await docker.getContainer(backupName).rename({ name: plan.name })
          // before the start, so a crash right after it is restarted as usual
          if (checkNew && policy?.Name) {
            await docker.getContainer(plan.name).update({ RestartPolicy: policy }).catch((pe: any) => {
              steps.push({ step: 'restore the restart policy', ok: false, detail: `set it to "${policy.Name}" again by hand: ${pe?.message || pe}` })
            })
          }
          if (wasRunning) await docker.getContainer(plan.name).start()
          steps.push({ step: 'rollback (rename back + start)', ok: true })
          rolledBack = true
          if (imageIdBefore) {
            await pointBack(docker, image, imageIdBefore).catch((te: any) => {
              steps.push({ step: 'point the image name back', ok: false, detail: `${image} still means the new version: recreating this container would use it (${te?.message || te})` })
            })
          }
        } catch (re: any) {
          steps.push({ step: 'rollback', ok: false, detail: `MANUAL FIX NEEDED: old container is "${backupName}" — ${re?.message}` })
        }
        // Surface the un-restored state in the message itself — not just buried in steps —
        // so a toast/log makes clear the service is DOWN and renamed, not merely "failed".
        const failure = fail(
          rolledBack
            ? `update failed: ${e?.message} (rolled back: the previous version is ${wasRunning ? 'running again' : 'back'})`
            : `update failed and ROLLBACK FAILED: "${plan.name}" is down; its old container is "${backupName}" and must be restored manually`,
        )
        failure.rolledBack = rolledBack
        throw failure
      }

      // 4. success — remove the old container
      try {
        await docker.getContainer(backupName).remove({ force: true })
        step('remove old', true)
      } catch (e: any) {
        steps.push({ step: 'remove old', ok: false, detail: `leftover container "${backupName}": ${e?.message}` })
      }

      // reflect an applied update in the cache right away (badges clear without
      // waiting for the next 24h sweep) — env-only recreates change no image
      if (opts.pull) {
        if (!markUpdated(host.id, image) && opts.tag) {
          // a version switch lands on a tag that was never checked: check it now so the
          // container page isn't left saying "not checked yet" until the next sweep
          void checkImage(host, image, Date.now())
            .then((e) => {
              load()[keyOf(host.id, image)] = e
              persist()
            })
            .catch(() => {})
        }
      }
    }))
  } catch (e: any) {
    if (e instanceof ContainerBusyError) {
      const busy = fail(e.message)
      busy.statusCode = 409 // a conflict, not a failure: the other operation is fine
      throw busy
    }
    throw e
  } finally {
    if (hidden) beingReplaced.delete(inspect.Id)
  }

  return { steps, newId }
}
