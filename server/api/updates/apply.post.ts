import { getConfig } from '../../utils/config'
import { applyUpdate } from '../../utils/updates'
import { runUpdate, updateTarget } from '../../utils/update-request'
import { demoRunUpdate } from '../../utils/demo'

// Apply an image update to one container: pull, recreate, check that it works,
// roll back if not. `background: true` answers with an operation to follow.
// Gated behind HOMEPORT_ALLOW_UPDATES.
export default defineEventHandler(async (event) => {
  const cfg = getConfig()
  if (!cfg.allowUpdates && !cfg.demo) {
    throw createError({ statusCode: 403, statusMessage: 'Applying updates is disabled (HOMEPORT_ALLOW_UPDATES=true to enable).' })
  }

  const body = await readBody<{ id?: string; image?: string; background?: boolean }>(event)
  const id = body?.id
  if (!id) throw createError({ statusCode: 400, statusMessage: 'Expected { id }' })

  const background = body.background === true
  if (cfg.demo) return runUpdate('update container demo', (emit) => demoRunUpdate(body.image || '', emit), background)

  const { host, containerId, name } = await updateTarget(id)
  return runUpdate(`update container ${name}`, (emit) => applyUpdate(host, containerId, emit), background)
})
