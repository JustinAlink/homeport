<template>
  <!-- the login page has its own layout (layouts/bare.vue): this is only ever the signed-in app -->
  <div class="flex min-h-screen">
    <!-- mobile top bar -->
    <div class="fixed inset-x-0 top-0 z-40 flex h-14 items-center gap-2 border-b border-white/[0.08] bg-ink-950/85 px-3 backdrop-blur-md md:hidden">
      <button class="btn btn-ghost btn-icon" aria-label="Open menu" @click="drawer = true">
        <Icon name="menu" class="h-5 w-5" />
      </button>
      <NuxtLink to="/" class="flex items-center gap-2">
        <div class="grid h-7 w-7 place-items-center rounded-lg bg-accent/15 text-accent"><Logo class="h-4 w-4" /></div>
        <span class="text-[15px] font-semibold tracking-tight text-slate-100">homeport</span>
      </NuxtLink>
      <button class="btn btn-ghost btn-icon ml-auto" aria-label="Search" @click="palette.open()">
        <Icon name="search" class="h-[18px] w-[18px]" />
      </button>
    </div>
    <Transition name="fade">
      <div v-if="drawer" class="fixed inset-0 z-40 bg-black/50 backdrop-blur-[2px] md:hidden" @click="drawer = false" />
    </Transition>

    <!-- sidebar -->
    <aside
      class="fixed inset-y-0 left-0 z-50 flex w-[248px] flex-col border-r border-white/[0.08] bg-ink-900 transition-transform duration-200 md:sticky md:top-0 md:h-screen md:translate-x-0 md:bg-ink-900/40"
      :class="drawer ? 'translate-x-0 shadow-2xl' : '-translate-x-full'"
    >
      <div class="flex items-center gap-2.5 px-4 pb-3 pt-4">
        <NuxtLink to="/" class="flex min-w-0 items-center gap-2.5" @click="drawer = false">
          <div class="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-accent/15 text-accent ring-1 ring-inset ring-accent/20">
            <Logo class="h-[18px] w-[18px]" />
          </div>
          <div class="min-w-0 leading-tight">
            <div class="text-[15px] font-semibold tracking-tight text-slate-100">homeport</div>
            <div class="truncate text-[11px] text-slate-500">
              <template v-if="caps.demo">demo mode</template>
              <template v-else-if="selfUpdate.state.value.version">v{{ selfUpdate.state.value.version }}</template>
            </div>
          </div>
        </NuxtLink>
        <button class="btn btn-ghost btn-icon btn-sm ml-auto md:hidden" aria-label="Close menu" @click="drawer = false">
          <Icon name="x" class="h-4 w-4" />
        </button>
      </div>

      <!-- quick search: opens the command palette -->
      <div class="px-3 pb-2">
        <button
          class="flex h-9 w-full items-center gap-2 rounded-lg border border-white/[0.08] bg-ink-950/50 pointer-coarse:min-h-11 px-2.5 text-[13px] text-slate-500 transition-colors hover:border-white/15 hover:text-slate-300"
          @click="openPalette"
        >
          <Icon name="search" class="h-4 w-4" />
          <span>Jump to…</span>
          <span class="ml-auto flex gap-0.5"><span class="kbd">{{ modKey }}</span><span class="kbd">K</span></span>
        </button>
      </div>

      <nav class="flex-1 overflow-y-auto px-3 pb-3" aria-label="Main">
        <div v-for="section in sections" :key="section.label" class="mt-3 first:mt-1">
          <p v-if="section.label" class="px-2.5 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.06em] text-slate-600">{{ section.label }}</p>
          <NuxtLink
            v-for="item in section.items"
            :key="item.to"
            :to="item.to"
            class="group relative flex h-9 items-center gap-3 rounded-lg px-2.5 pointer-coarse:min-h-11 text-[13.5px] transition-colors"
            :class="[
              isActive(item.to) ? 'bg-white/[0.07] font-medium text-slate-100' : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200',
              item.off && !isActive(item.to) ? 'opacity-55' : '',
            ]"
            :title="item.off ? `${item.label} is turned off: open it to see how to switch it on` : undefined"
            @click="drawer = false"
          >
            <span v-if="isActive(item.to)" class="absolute -left-3 top-2 h-5 w-[3px] rounded-r-full bg-accent" />
            <Icon :name="item.icon" class="h-[18px] w-[18px] shrink-0" :class="isActive(item.to) ? 'text-accent-light' : 'text-slate-500 group-hover:text-slate-300'" />
            {{ item.label }}
            <span
              v-if="item.badge"
              class="ml-auto rounded-full px-1.5 py-px text-[10.5px] font-semibold tabular-nums"
              :class="item.tone === 'danger' ? 'bg-red-500/15 text-red-300' : 'bg-sky-400/15 text-sky-300'"
              :aria-label="item.badgeLabel"
            >{{ item.badge }}</span>
            <span v-else-if="item.off" class="ml-auto text-[10.5px] font-medium uppercase tracking-wide text-slate-600">off</span>
          </NuxtLink>
        </div>
      </nav>

      <div class="space-y-2 border-t border-white/[0.06] p-3">
        <!-- homeport's own update: the one thing that isn't a normal container recreate -->
        <button
          v-if="caps.updates && selfUpdate.state.value.updateAvailable && !selfUpdate.busy.value"
          class="flex w-full items-center gap-2.5 rounded-lg border border-accent/30 bg-accent/10 px-2.5 py-2 text-left text-[13px] font-medium text-accent-light transition-colors hover:bg-accent/15"
          title="A newer homeport image is available"
          @click="selfUpdate.run()"
        >
          <span class="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-accent/20"><Icon name="arrow-up" class="h-3.5 w-3.5" /></span>
          <span class="min-w-0 flex-1 leading-tight">Update homeport<span class="block text-[11px] font-normal text-accent-light">new version ready</span></span>
          <span class="h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent-light" />
        </button>
        <!-- pinned homeport (a playbook's tag+digest): no update to apply, but a newer version to know about -->
        <NuxtLink
          v-else-if="!selfUpdate.busy.value && selfUpdate.state.value.newerVersion"
          to="/updates"
          class="flex w-full items-center gap-2.5 rounded-lg border border-white/[0.08] px-2.5 py-2 text-left text-[13px] font-medium text-slate-200 transition-colors hover:bg-white/[0.04]"
          :title="selfUpdate.state.value.owner ? `homeport's version is set by ${selfUpdate.state.value.owner}` : 'homeport is pinned to its current version'"
        >
          <span class="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-white/[0.06]"><Icon name="arrow-up" class="h-3.5 w-3.5" /></span>
          <span class="min-w-0 flex-1 leading-tight">
            homeport {{ selfUpdate.state.value.newerVersion }} is out
            <span class="block truncate text-[11px] font-normal text-slate-500">{{ selfUpdate.state.value.owner ? `update it in ${selfUpdate.state.value.owner}` : 'change the pin to update' }}</span>
          </span>
        </NuxtLink>
        <div
          v-else-if="selfUpdate.busy.value"
          class="flex items-center gap-2.5 rounded-lg border border-accent/25 bg-accent/5 px-2.5 py-2 text-[12px] text-accent-light/90"
        >
          <Icon name="refresh" class="h-4 w-4 shrink-0 animate-spin" />
          <span class="min-w-0 truncate" :title="selfUpdate.msg.value">{{ selfUpdate.msg.value || 'updating…' }}</span>
        </div>

        <div class="flex items-center gap-2 pointer-coarse:flex-wrap">
          <div class="segmented segmented-sm" role="group" aria-label="Theme">
            <button
              v-for="t in themes"
              :key="t.value"
              :aria-pressed="theme.choice.value === t.value"
              :title="`${t.label} theme`"
              :aria-label="`${t.label} theme`"
              @click="theme.set(t.value)"
            ><Icon :name="t.icon" class="h-3.5 w-3.5" /></button>
          </div>
          <button class="btn btn-ghost btn-icon btn-sm ml-auto" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" @click="shortcutsOpen = true">
            <Icon name="command" class="h-3.5 w-3.5" />
          </button>
          <button
            v-if="!caps.forwardAuth"
            class="btn btn-ghost btn-sm pointer-coarse:w-full pointer-coarse:justify-start"
            title="Log out"
            @click="logout"
          ><Icon name="logout" class="h-3.5 w-3.5" /> Log out</button>
          <span v-else class="text-[11px] text-slate-500" title="Authenticated by your reverse proxy (forward-auth)">via proxy</span>
        </div>
      </div>
    </aside>

    <!-- content -->
    <main class="min-w-0 flex-1 pt-14 md:pt-0">
      <Transition name="fade">
        <div
          v-if="!connection.online.value && !selfUpdate.busy.value"
          class="sticky top-14 z-30 flex items-center justify-center gap-2 border-b border-amber-500/25 bg-amber-500/[0.12] px-4 py-2 text-[13px] text-amber-200 backdrop-blur md:top-0"
          role="status"
        >
          <Icon name="refresh" class="h-3.5 w-3.5 animate-spin" />
          Lost the connection to homeport. Retrying; what you see may be out of date.
        </div>
      </Transition>
      <!-- alerts are silenced: say so everywhere, so nobody waits for a notification that won't come -->
      <div
        v-if="caps.alerts && (silenceBanner || snoozedCount)"
        class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-white/[0.08] bg-white/[0.03] px-4 py-1.5 text-[12.5px] text-slate-300"
        role="status"
      >
        <Icon name="bell-off" class="h-3.5 w-3.5 text-slate-400" />
        <span v-if="silenceBanner">{{ silenceBanner }}</span>
        <span v-if="snoozedCount" class="text-slate-400">{{ silenceBanner ? '·' : '' }} {{ snoozedCount }} app{{ snoozedCount === 1 ? '' : 's' }} snoozed</span>
        <button v-if="silences.globalSilence.value?.kind === 'pause' && !caps.viewer" type="button" class="link text-[12.5px]" @click="resumeAll">Resume alerts</button>
        <NuxtLink v-if="!caps.viewer" to="/settings?tab=monitoring#silences" class="link text-[12.5px]">Manage</NuxtLink>
      </div>
      <slot />
    </main>

    <CommandPalette />
    <ShortcutsDialog :open="shortcutsOpen" :mod="modKey" @close="shortcutsOpen = false" />
  </div>
</template>

<script setup lang="ts">
import type { ThemeChoice } from '~/composables/useTheme'

const route = useRoute()
const drawer = ref(false)
const { caps, loaded: capsLoaded } = useCapabilities()
const theme = useTheme()
const updates = useUpdates()
const selfUpdate = useSelfUpdate()
const palette = usePalette()
const connection = useConnection()
const shortcutsOpen = ref(false)
// grabbed during setup: composables shouldn't be first called from async callbacks
const services = useServices()
const toast = useToast()
const confirmState = useConfirmState()

watch(() => route.fullPath, () => (drawer.value = false))

const exposureRisk = useExposureBadge()

// alert silences: the banner above every page
const silences = useSilences()
const silenceBanner = computed(() => {
  const g = silences.globalSilence.value
  if (!g) return ''
  if (g.kind === 'pause') return `All alerts paused ${untilText(g.until)}${g.note ? ` (${g.note})` : ''}`
  const w = g.window
  return `Maintenance window${w.note ? ` “${w.note}”` : ''}: no alerts until ${w.end} (${silences.data.value?.timeZone ?? 'server'} time)`
})
const snoozedCount = computed(() => Object.values(silences.data.value?.snoozes ?? {}).filter((s) => s.until > Date.now()).length)
async function resumeAll() {
  try {
    await silences.pause(null)
  } catch (e: any) {
    useToast().error(errMsg(e, 'Could not resume'))
  }
}
let silenceTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  silences.refresh()
  // windows start and end on their own: look again every minute
  silenceTimer = setInterval(() => silences.refresh(), 60_000)
})
onBeforeUnmount(() => {
  if (silenceTimer) clearInterval(silenceTimer)
})
const updateCount = computed(
  () => Object.values(updates.entries.value).filter((e) => e.status === 'update').length,
)

const themes: { value: ThemeChoice; label: string; icon: string }[] = [
  { value: 'system', label: 'System', icon: 'monitor' },
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
]

const modKey = ref('Ctrl')
onMounted(() => {
  if (/Mac|iPhone|iPad/.test(navigator.platform)) modKey.value = '⌘'
})

// Pages behind an opt-in capability stay listed (dimmed, "off") so they can be
// discovered; the page itself explains how to switch it on. Viewers can't change
// settings, so for them the switched-off pages are simply left out.
const sections = computed(() => {
  const c = caps.value
  const gated = (on: boolean, item: { to: string; label: string; icon: string; badge?: number }) =>
    on ? [item] : c.viewer || !capsLoaded.value ? [] : [{ ...item, off: true }]
  const manage = [
    ...gated(c.stacks, { to: '/stacks', label: 'Stacks', icon: 'stacks' }),
    ...gated(c.updateCheck || c.updates, { to: '/updates', label: 'Updates', icon: 'arrow-up', badge: updateCount.value || undefined }),
    { to: '/catalog', label: 'App catalog', icon: 'catalog' },
  ]
  const infra = [
    // read-only and always useful, so never gated; the badge counts what needs attention
    {
      to: '/exposure',
      label: 'Exposure',
      icon: 'shield',
      badge: exposureRisk.value || undefined,
      tone: 'danger' as const,
      badgeLabel: exposureRisk.value ? `${exposureRisk.value} need${exposureRisk.value === 1 ? 's' : ''} attention` : undefined,
    },
    ...gated(c.proxyAdmin, { to: '/domains', label: 'Domains', icon: 'globe' }),
    ...gated(c.stacks, { to: '/networks', label: 'Networks', icon: 'network' }),
    ...gated(c.stacks, { to: '/storage', label: 'Storage', icon: 'database' }),
  ]
  return [
    {
      label: '',
      items: [
        { to: '/', label: 'Dashboard', icon: 'dashboard' },
        { to: '/activity', label: 'Activity', icon: 'pulse' },
      ],
    },
    { label: 'Manage', items: manage },
    ...(infra.length ? [{ label: 'Infrastructure', items: infra }] : []),
    ...(c.viewer ? [] : [{ label: 'System', items: [{ to: '/settings', label: 'Settings', icon: 'sliders' }] }]),
  ] as { label: string; items: { to: string; label: string; icon: string; badge?: number; off?: boolean; tone?: 'danger'; badgeLabel?: string }[] }[]
})

onMounted(() => {
  updates.refresh()
  selfUpdate.refresh()
})

function isActive(to: string) {
  if (to === '/') return route.path === '/' || route.path.startsWith('/services')
  return route.path.startsWith(to)
}

function openPalette() {
  drawer.value = false
  palette.open()
}

async function logout() {
  try {
    await $fetch('/api/auth/logout', { method: 'POST' })
  } catch {}
  // ?loggedout stops single sign-on's auto-redirect from signing straight back in
  await navigateTo('/login?loggedout=1')
}

// "?" opens the shortcut sheet; "g" then a letter jumps to a page (see utils/shortcuts.ts)
let gPending = 0
function onKey(e: KeyboardEvent) {
  if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e)) return
  if (palette.isOpen.value || confirmState.value.open) return
  if (e.key === '?') {
    e.preventDefault()
    shortcutsOpen.value = !shortcutsOpen.value
    return
  }
  if (e.key === 'Escape' && shortcutsOpen.value) {
    shortcutsOpen.value = false
    return
  }
  const now = Date.now()
  if (gPending && now - gPending < 1200) {
    gPending = 0
    const target = GOTO.find((g) => g.key === e.key.toLowerCase())
    if (target) {
      e.preventDefault()
      shortcutsOpen.value = false
      navigateTo(target.to)
    }
    return
  }
  if (e.key === 'g') gPending = now
}

onMounted(() => {
  theme.init()
  useCapabilities().load()
  window.addEventListener('keydown', onKey)
  // a lost connection raises the banner; recovery refreshes the live data
  startConnectionWatch(() => {
    services.refresh()
    updates.refresh()
    toast.success('Reconnected to homeport')
  })
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  stopConnectionWatch()
})
</script>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.15s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
