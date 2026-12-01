import { getConfig } from '../utils/config'
import { getUpdateMap } from '../utils/updates'
import { rolledBackUpdates } from '../utils/auto-update-state'
import { demoRolledBack, demoUpdates } from '../utils/demo'

// Current image-update statuses, keyed `${hostId}|${image}`, and the updates
// auto-update holds back because they were rolled back.
export default defineEventHandler(() => {
  const cfg = getConfig()
  if (!cfg.updateCheckEnabled && !cfg.demo) return { enabled: false, entries: {} }
  if (cfg.demo) return { enabled: true, entries: demoUpdates(), rolledBack: demoRolledBack }
  return { enabled: true, entries: getUpdateMap(), rolledBack: rolledBackUpdates() }
})
