import type { Service } from '~/types/service'
import type { Bump } from '~/utils/updateText'

// Moves a container to a newer tag of its image (10.9.6 → 10.10.3). A managed
// stack's service is changed in its compose file and the stack brought up, which
// pulls the new tag and recreates just that service; a standalone container is
// pulled and recreated in place, with rollback if it doesn't work. Containers of a
// compose project homeport can't see have nowhere safe to record the change, so
// they get no switch (the next `compose up` there would undo it).
export type SwitchMode = 'stack' | 'container'

// one shared load when several rows mount at once (the Updates page list)
let readying: Promise<void> | null = null

export function useVersionSwitch() {
  const stackAware = useStackAwareActions()
  const stackOp = useStackOp()
  const updates = useUpdates()
  const services = useServices()
  const stacksStore = useStacks()
  const { caps, load: loadCaps } = useCapabilities()

  /** Whether a container is in a managed stack needs the stacks list, which not every page loads. */
  function ensureReady(): Promise<void> {
    readying ??= (async () => {
      await loadCaps()
      if (!stacksStore.loaded.value) await stacksStore.refresh()
    })().finally(() => (readying = null))
    return readying
  }
  const { confirm } = useConfirm()
  const toast = useToast()
  const busy = useState<Record<string, string>>('hp:version-busy', () => ({}))

  function mode(s: Service): SwitchMode | null {
    if (s.kind !== 'container') return null
    if (stackAware.stackOf(s) && s.composeService) return caps.value.stacks && !stacksStore.isLocked(s.project) ? 'stack' : null
    if (!s.project) return caps.value.updates ? 'container' : null
    return null
  }

  /** Why a container can't switch here, for the hint shown instead of the button. */
  function blockedReason(s: Service): string {
    if (stacksStore.isGit(s.project)) return `“${s.project}” is deployed from git: change the tag in the repository, then update the stack from git. A change made here would be reset by that update.`
    if (stacksStore.managedBy(s.project)) return `“${s.project}” is managed by ${stacksStore.managedBy(s.project)}: change the tag there. A change made here would be overwritten by its next run.`
    if (s.project && !stackAware.stackOf(s)) return `Change the tag in the compose file of “${s.project}”: homeport can't see that file, and a change made only here would be undone by its next start.`
    if (s.project) return 'Changing a stack’s compose file is off (Settings → Capabilities).'
    return 'Applying updates is off (Settings → Capabilities).'
  }

  async function switchTo(s: Service, tag: string, bump: Bump, digest?: string): Promise<{ ok: boolean; newId?: string }> {
    const m = mode(s)
    if (!m || busy.value[s.id]) return { ok: false }
    const go = await confirm({
      title: `Switch ${s.displayName} to ${tag}?`,
      message:
        m === 'stack'
          ? `homeport writes ${tag} into the “${s.project}” compose file and starts the stack, which pulls ${tag} and recreates ${s.displayName}. Other services are left alone.`
          : `homeport pulls ${tag} and recreates ${s.displayName} with the same settings. If the new version doesn't work, the current one is put back.`,
      detail: bump === 'major' ? MAJOR_NOTE : undefined,
      confirmLabel: `Switch to ${tag}`,
    })
    if (!go) return { ok: false }
    busy.value = { ...busy.value, [s.id]: tag }
    try {
      if (m === 'stack') {
        await $fetch(`/api/stacks/${encodeURIComponent(s.project!)}/service-settings`, {
          method: 'POST',
          body: { service: s.composeService, tag, ...(digest ? { digest } : {}) },
        })
        const ok = await stackOp.run(s.project!, 'up')
        await updates.refresh()
        return { ok }
      }
      const r = await runContainerUpdate('/api/updates/switch', { id: s.id, tag, ...(digest ? { digest } : {}), name: s.name, image: s.image })
      if (r.state === 'ok') toast.success(`${s.displayName} now runs ${tag}`)
      else toast.error(`${s.displayName}: ${r.error}`)
      await Promise.all([services.refresh(), updates.refresh()])
      return { ok: r.state === 'ok', newId: r.newId }
    } catch (e: any) {
      toast.error(errMsg(e, `Could not switch ${s.displayName} to ${tag}`))
      return { ok: false }
    } finally {
      const next = { ...busy.value }
      delete next[s.id]
      busy.value = next
    }
  }

  /** The same, in a few words for a list row. */
  function blockedShort(s: Service): string {
    if (stacksStore.isGit(s.project)) return 'change it in git'
    if (stacksStore.managedBy(s.project)) return `change it in ${stacksStore.managedBy(s.project)}`
    if (s.project && !stackAware.stackOf(s)) return 'change it in its compose file'
    return 'switching is off'
  }

  /** the owner's url (x-homeport.url), so "change it there" can be a link */
  const ownerUrl = (s: Service) => (stacksStore.isGit(s.project) ? null : stacksStore.managedByUrl(s.project))

  return { mode, blockedReason, blockedShort, ownerUrl, switchTo, busy, ensureReady }
}
