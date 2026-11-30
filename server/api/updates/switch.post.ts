import { getConfig } from '../../utils/config'
import { switchVersion } from '../../utils/updates'
import { runUpdate, updateTarget } from '../../utils/update-request'
import { demoRunUpdate, demoSwitchTag } from '../../utils/demo'

// Move a standalone container to another tag of its image (10.9.6 → 10.10.3):
// pull the tag, recreate with the same settings, roll back if it doesn't work.
// `background: true` answers with an operation to follow.
// Containers in a managed stack change version in their compose file instead
// (service-settings), so the stack stays the source of truth.
// Gated behind HOMEPORT_ALLOW_UPDATES, like applying an update.
export default defineEventHandler(async (event) => {
  const cfg = getConfig()
  if (!cfg.allowUpdates && !cfg.demo) {
    throw createError({ statusCode: 403, statusMessage: 'Applying updates is disabled (HOMEPORT_ALLOW_UPDATES=true to enable).' })
  }

  const body = await readBody<{ id?: string; tag?: string; digest?: string; name?: string; image?: string; background?: boolean }>(event)
  const id = body?.id
  const tag = String(body?.tag || '').trim()
  const digest = body?.digest ? String(body.digest).trim() : undefined
  if (!id || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag) || (digest && !/^sha256:[a-f0-9]{64}$/.test(digest))) {
    throw createError({ statusCode: 400, statusMessage: 'Expected { id, tag, digest? }' })
  }

  const background = body.background === true
  if (cfg.demo) {
    return runUpdate(`switch container ${String(body.name || 'demo').slice(0, 100)} to ${tag}`, async (emit) => {
      const result = await demoRunUpdate(body.image || '', emit)
      if (body.name) demoSwitchTag(body.name, tag, digest)
      return result
    }, background)
  }

  const { host, containerId, name } = await updateTarget(id)
  return runUpdate(`switch container ${name} to ${tag}`, (emit) => switchVersion(host, containerId, tag, digest, emit), background)
})
