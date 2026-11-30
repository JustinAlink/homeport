import { writeSettings, readSettings, settingsWritable, type PersistedSettings, type SettingsHost } from '../utils/settings'
import { getSettingsView, getEnvLocks } from '../utils/config'
import { withoutLocked } from '../utils/settings-locks-core'
import { resetDocker } from '../utils/docker'
import type { WebhookChannel, WebhookPreset } from '../utils/notifiers/types'
import { normalizeRegistry, mergeRegistryCredSecrets, type RegistryCred } from '../utils/registry-core'
import { validWindow, type MaintenanceWindow } from '../../shared/utils/silence.ts'
import { DOMAIN_PROVIDER_IDS } from '../utils/providers/sources-core'
import { keptPassword, keptToken, mergeHostSecrets } from '../utils/host-secrets-core'
import { normalizePublicUrl, parseGroupList } from '../utils/oidc-core'
import { sanitizeStatusPageConfig } from '../../shared/utils/status-page.ts'

const PROVIDERS: readonly string[] = DOMAIN_PROVIDER_IDS

function traefikApiUrlOf(v: unknown): string {
  const url = typeof v === 'string' ? v.trim() : ''
  if (url && !/^https?:\/\//.test(url)) throw createError({ statusCode: 400, statusMessage: 'traefikApiUrl must be http(s)://' })
  // a password in the URL would be shown back on the settings page: it has its own
  // masked field (the environment variable may still carry one, it is never shown)
  if (url && /^https?:\/\/[^/?#]*@/.test(url))
    throw createError({ statusCode: 400, statusMessage: 'Put the Traefik API user and password in their own fields, not in the URL' })
  return url
}
const PRESETS: WebhookPreset[] = ['discord', 'slack', 'ntfy', 'apprise', 'custom']

function sanitizeChannels(input: unknown): WebhookChannel[] {
  if (!Array.isArray(input)) throw createError({ statusCode: 400, statusMessage: 'alertChannels must be an array' })
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  return input
    .map((c): WebhookChannel => {
      const o = (c ?? {}) as Record<string, unknown>
      const url = str(o.url)
      if (url && !/^https?:\/\//.test(url))
        throw createError({ statusCode: 400, statusMessage: 'channel url must be http(s)://' })
      const preset = (str(o.preset) || 'custom') as WebhookPreset
      if (!PRESETS.includes(preset))
        throw createError({ statusCode: 400, statusMessage: 'invalid channel preset' })
      return { name: str(o.name) || preset, url, preset, template: str(o.template) || undefined, urls: str(o.urls) || undefined }
    })
    .filter((c) => c.url)
}

function sanitizeRegistryCreds(input: unknown): RegistryCred[] {
  if (!Array.isArray(input)) throw createError({ statusCode: 400, statusMessage: 'registryCreds must be an array' })
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  return input
    .map((c): RegistryCred => {
      const o = (c ?? {}) as Record<string, unknown>
      const raw = str(o.registry)
      return { registry: raw ? normalizeRegistry(raw) : '', username: str(o.username), token: str(o.token) }
    })
    // Keep rows with a blank token here — mergeRegistryCredSecrets() reunites them
    // with the stored token (masked on read) or drops them if truly empty.
    .filter((c) => c.registry)
}

function sanitizeHosts(input: unknown): SettingsHost[] {
  if (!Array.isArray(input)) throw createError({ statusCode: 400, statusMessage: 'hosts must be an array' })
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  return input
    .map((h): SettingsHost => {
      const o = (h ?? {}) as Record<string, unknown>
      const dockerHost = str(o.dockerHost)
      if (dockerHost && !/^(ssh|tcp):\/\//.test(dockerHost))
        throw createError({ statusCode: 400, statusMessage: 'host dockerHost must be ssh:// or tcp://' })
      const domainProvider = str(o.domainProvider)
      if (domainProvider && !PROVIDERS.includes(domainProvider))
        throw createError({ statusCode: 400, statusMessage: 'invalid host domainProvider' })
      return {
        id: str(o.id),
        name: str(o.name) || str(o.id) || 'host',
        dockerHost,
        dockerSshKey: str(o.dockerSshKey),
        sshFingerprint: str(o.sshFingerprint),
        domainProvider,
        npmConfDir: str(o.npmConfDir),
        caddyfilePath: str(o.caddyfilePath),
        nginxConfDir: str(o.nginxConfDir),
        traefikFilePath: str(o.traefikFilePath),
        traefikApiUrl: traefikApiUrlOf(o.traefikApiUrl),
        traefikApiUser: str(o.traefikApiUser),
        // blank = keep the stored one (merged below, only for the same host and server)
        traefikApiPassword: typeof o.traefikApiPassword === 'string' ? o.traefikApiPassword : '',
        // absent = keep the stored value (the page has no inputs for these per host)
        npmApiUrl: o.npmApiUrl === undefined ? undefined : str(o.npmApiUrl),
        npmApiIdentity: o.npmApiIdentity === undefined ? undefined : str(o.npmApiIdentity),
        // blank = keep the stored one (merged below, only for the same host and server)
        npmApiSecret: typeof o.npmApiSecret === 'string' ? o.npmApiSecret : '',
        caddyAdminUrl: o.caddyAdminUrl === undefined ? undefined : str(o.caddyAdminUrl),
      }
    })
    .filter((h) => h.name)
}

export default defineEventHandler(async (event) => {
  if (!settingsWritable()) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Settings storage is not writable. Mount a writable HOMEPORT_DATA_DIR volume.',
    })
  }

  const body = await readBody<PersistedSettings>(event)
  const patch: PersistedSettings = {}
  const existing = readSettings() // for keep-existing merges of masked secrets

  if (body.dockerMode !== undefined) {
    if (body.dockerMode !== 'local' && body.dockerMode !== 'ssh')
      throw createError({ statusCode: 400, statusMessage: 'dockerMode must be local | ssh' })
    patch.dockerMode = body.dockerMode
  }
  if (body.dockerHost !== undefined) {
    if (body.dockerHost && !body.dockerHost.startsWith('ssh://'))
      throw createError({ statusCode: 400, statusMessage: 'dockerHost must be ssh://user@host' })
    patch.dockerHost = body.dockerHost.trim()
  }
  if (body.dockerSshKey !== undefined) patch.dockerSshKey = body.dockerSshKey.trim()
  if (body.dockerSshFingerprint !== undefined) patch.dockerSshFingerprint = body.dockerSshFingerprint.trim()
  if (body.domainProvider !== undefined) {
    if (!PROVIDERS.includes(body.domainProvider))
      throw createError({ statusCode: 400, statusMessage: 'invalid domainProvider' })
    patch.domainProvider = body.domainProvider
  }
  if (body.npmConfDir !== undefined) patch.npmConfDir = body.npmConfDir.trim()
  if (body.caddyfilePath !== undefined) patch.caddyfilePath = body.caddyfilePath.trim()
  if (body.nginxConfDir !== undefined) patch.nginxConfDir = body.nginxConfDir.trim()
  if (body.traefikFilePath !== undefined) patch.traefikFilePath = body.traefikFilePath.trim()
  if (body.traefikApiUrl !== undefined) patch.traefikApiUrl = traefikApiUrlOf(body.traefikApiUrl)
  if (body.traefikApiUser !== undefined) patch.traefikApiUser = String(body.traefikApiUser ?? '').trim()
  // Secret, masked on read: blank keeps the stored password, but only while the URL
  // still points at the same server (host-secrets-core.ts).
  if (body.traefikApiPassword !== undefined || body.traefikApiUrl !== undefined) {
    patch.traefikApiPassword = keptPassword(
      body.traefikApiPassword ? String(body.traefikApiPassword) : '',
      existing.traefikApiPassword,
      patch.traefikApiUrl ?? existing.traefikApiUrl,
      existing.traefikApiUrl,
    )
  }
  const short = (v: unknown) => String(v ?? '').trim().slice(0, 500)
  if (body.cloudflaredConfigPath !== undefined) patch.cloudflaredConfigPath = short(body.cloudflaredConfigPath)
  if (body.cloudflareAccountId !== undefined) patch.cloudflareAccountId = short(body.cloudflareAccountId)
  if (body.cloudflareTunnelId !== undefined) patch.cloudflareTunnelId = short(body.cloudflareTunnelId)
  // Secret, masked on read: blank keeps the stored token while the account is the same
  if (body.cloudflareApiToken !== undefined || body.cloudflareAccountId !== undefined) {
    // an account set by the environment doesn't change, whatever the form sends
    const fixed = process.env.HOMEPORT_CLOUDFLARE_ACCOUNT_ID || undefined
    patch.cloudflareApiToken = keptToken(
      short(body.cloudflareApiToken),
      existing.cloudflareApiToken,
      fixed ?? patch.cloudflareAccountId ?? existing.cloudflareAccountId,
      fixed ?? existing.cloudflareAccountId,
    )
  }
  if (body.npmApiUrl !== undefined) {
    const v = body.npmApiUrl.trim()
    if (v && !/^https?:\/\//.test(v)) throw createError({ statusCode: 400, statusMessage: 'npmApiUrl must be http(s)://' })
    patch.npmApiUrl = v
  }
  if (body.npmApiIdentity !== undefined) patch.npmApiIdentity = body.npmApiIdentity.trim()
  // Secret: a blank value = keep the stored one (it was masked on read). Only a
  // non-empty value overwrites; to clear it, unset the provider.
  if (body.npmApiSecret !== undefined && body.npmApiSecret !== '') patch.npmApiSecret = body.npmApiSecret
  if (body.caddyAdminUrl !== undefined) {
    const v = body.caddyAdminUrl.trim()
    if (v && !/^https?:\/\//.test(v)) throw createError({ statusCode: 400, statusMessage: 'caddyAdminUrl must be http(s)://' })
    patch.caddyAdminUrl = v
  }
  if (body.allowControl !== undefined) patch.allowControl = !!body.allowControl
  if (body.logsEnabled !== undefined) patch.logsEnabled = !!body.logsEnabled
  if (body.updateCheckEnabled !== undefined) patch.updateCheckEnabled = !!body.updateCheckEnabled
  if (body.allowUpdates !== undefined) patch.allowUpdates = !!body.allowUpdates
  if (body.registryCreds !== undefined)
    patch.registryCreds = mergeRegistryCredSecrets(sanitizeRegistryCreds(body.registryCreds), existing.registryCreds ?? [])
  if (body.allowStacks !== undefined) patch.allowStacks = !!body.allowStacks
  if (body.composeRoots !== undefined) {
    if (!Array.isArray(body.composeRoots))
      throw createError({ statusCode: 400, statusMessage: 'composeRoots must be an array' })
    patch.composeRoots = body.composeRoots
      .map((p) => (typeof p === 'string' ? p.trim().replace(/\/+$/, '') : ''))
      .filter(Boolean)
      .map((p) => {
        if (!p.startsWith('/'))
          throw createError({ statusCode: 400, statusMessage: 'compose roots must be absolute paths (e.g. /home/user/docker)' })
        return p
      })
      .slice(0, 20)
  }
  if (body.catalogUrls !== undefined) {
    if (!Array.isArray(body.catalogUrls))
      throw createError({ statusCode: 400, statusMessage: 'catalogUrls must be an array' })
    patch.catalogUrls = body.catalogUrls
      .map((u) => (typeof u === 'string' ? u.trim() : ''))
      .filter(Boolean)
      .map((u) => {
        if (!/^https?:\/\//.test(u))
          throw createError({ statusCode: 400, statusMessage: 'catalog source URLs must be http(s)://' })
        return u
      })
  }
  if (body.allowGitWebhooks !== undefined) patch.allowGitWebhooks = !!body.allowGitWebhooks
  if (body.allowTerminal !== undefined) patch.allowTerminal = !!body.allowTerminal
  if (body.allowContainerFiles !== undefined) patch.allowContainerFiles = !!body.allowContainerFiles
  if (body.allowProxyAdmin !== undefined) patch.allowProxyAdmin = !!body.allowProxyAdmin
  if (body.pingEnabled !== undefined) patch.pingEnabled = !!body.pingEnabled
  if (body.systemdEnabled !== undefined) patch.systemdEnabled = !!body.systemdEnabled
  if (body.remoteIcons !== undefined) patch.remoteIcons = !!body.remoteIcons
  if (body.hosts !== undefined) patch.hosts = mergeHostSecrets(sanitizeHosts(body.hosts), existing.hosts ?? [])
  if (body.collectorInterval !== undefined) {
    const n = Number(body.collectorInterval)
    if (!Number.isFinite(n) || n < 10)
      throw createError({ statusCode: 400, statusMessage: 'collectorInterval must be ≥ 10 seconds' })
    patch.collectorInterval = Math.round(n)
  }
  if (body.historyEnabled !== undefined) patch.historyEnabled = !!body.historyEnabled

  if (body.alertsEnabled !== undefined) patch.alertsEnabled = !!body.alertsEnabled
  if (body.alertUpdates !== undefined) patch.alertUpdates = !!body.alertUpdates
  if (body.alertDomains !== undefined) patch.alertDomains = !!body.alertDomains
  if (body.alertCerts !== undefined) patch.alertCerts = !!body.alertCerts
  if (body.alertLogs !== undefined) patch.alertLogs = !!body.alertLogs
  if (body.alertDisk !== undefined) patch.alertDisk = !!body.alertDisk
  if (body.alertDiskPercent !== undefined) {
    const p = typeof body.alertDiskPercent === 'number' ? Math.floor(body.alertDiskPercent) : NaN
    if (!(p >= 50 && p <= 99)) throw createError({ statusCode: 400, statusMessage: 'The disk alert must be between 50 and 99 percent' })
    patch.alertDiskPercent = p
  }
  if (body.cleanupImages !== undefined) patch.cleanupImages = !!body.cleanupImages
  if (body.cleanupBuildCache !== undefined) patch.cleanupBuildCache = !!body.cleanupBuildCache
  for (const k of ['smtpHost', 'smtpUser', 'smtpFrom', 'smtpTo'] as const) {
    if (body[k] !== undefined) patch[k] = String(body[k] ?? '').trim()
  }
  // smtpPass is a secret (masked on read): a blank value keeps the stored one.
  if (body.smtpPass !== undefined && String(body.smtpPass).trim() !== '') patch.smtpPass = String(body.smtpPass).trim()

  // ---- public URL and single sign-on ----
  if (body.publicUrl !== undefined) {
    const raw = String(body.publicUrl ?? '').trim()
    const url = normalizePublicUrl(raw)
    if (raw && !url) throw createError({ statusCode: 400, statusMessage: 'Public URL must be like https://hub.example.com' })
    patch.publicUrl = url ?? ''
  }
  if (body.oidcEnabled !== undefined) patch.oidcEnabled = !!body.oidcEnabled
  if (body.oidcIssuer !== undefined) {
    const v = String(body.oidcIssuer ?? '').trim()
    if (v && !/^https?:\/\/[^\s]+$/.test(v)) throw createError({ statusCode: 400, statusMessage: 'Issuer must be an http(s) URL' })
    patch.oidcIssuer = v
  }
  if (body.oidcClientId !== undefined) patch.oidcClientId = String(body.oidcClientId ?? '').trim().slice(0, 200)
  // a secret like smtpPass: blank keeps the stored one; the env var, when set, owns it
  if (body.oidcClientSecret !== undefined && String(body.oidcClientSecret).trim() !== '' && !process.env.HOMEPORT_OIDC_CLIENT_SECRET)
    patch.oidcClientSecret = String(body.oidcClientSecret).trim()
  if (body.oidcScopes !== undefined) {
    const scopes = String(body.oidcScopes ?? '').split(/\s+/).filter(Boolean)
    // openid is what makes it OpenID Connect: without it there is no ID token to check
    patch.oidcScopes = [...new Set(['openid', ...scopes])].join(' ')
  }
  if (body.oidcGroupsClaim !== undefined) {
    const v = String(body.oidcGroupsClaim ?? '').trim()
    if (v && !/^[\w.:/-]{1,120}$/.test(v)) throw createError({ statusCode: 400, statusMessage: 'Groups claim may contain letters, digits and . : / - _' })
    patch.oidcGroupsClaim = v || 'groups'
  }
  if (body.oidcAdminGroups !== undefined) patch.oidcAdminGroups = parseGroupList(body.oidcAdminGroups)
  if (body.oidcViewerGroups !== undefined) patch.oidcViewerGroups = parseGroupList(body.oidcViewerGroups)
  if (body.oidcButtonLabel !== undefined) patch.oidcButtonLabel = String(body.oidcButtonLabel ?? '').trim().slice(0, 40)
  if (body.oidcAutoRedirect !== undefined) patch.oidcAutoRedirect = !!body.oidcAutoRedirect
  if (body.oidcHidePassword !== undefined) patch.oidcHidePassword = !!body.oidcHidePassword
  if (body.smtpPort !== undefined) {
    const p2 = Math.floor(Number(body.smtpPort))
    if (!Number.isFinite(p2) || p2 < 1 || p2 > 65535) throw createError({ statusCode: 400, statusMessage: 'smtpPort must be 1-65535' })
    patch.smtpPort = p2
  }
  if (body.smtpSecure !== undefined) patch.smtpSecure = !!body.smtpSecure
  if (body.autoUpdateEnabled !== undefined) patch.autoUpdateEnabled = !!body.autoUpdateEnabled
  if (body.autoUpdateHour !== undefined) {
    const h = Math.floor(Number(body.autoUpdateHour))
    if (!Number.isFinite(h) || h < 0 || h > 23) throw createError({ statusCode: 400, statusMessage: 'autoUpdateHour must be 0-23' })
    patch.autoUpdateHour = h
  }
  if (body.autoUpdateMinAgeDays !== undefined) {
    // numbers only: an emptied field must not read as 0, which turns the wait off
    const d = typeof body.autoUpdateMinAgeDays === 'number' ? Math.floor(body.autoUpdateMinAgeDays) : NaN
    if (!(d >= 0 && d <= 30)) throw createError({ statusCode: 400, statusMessage: 'The wait before installing a new image must be 0 to 30 days' })
    patch.autoUpdateMinAgeDays = d
  }
  if (body.autoUpdateTargets !== undefined) {
    if (!Array.isArray(body.autoUpdateTargets)) throw createError({ statusCode: 400, statusMessage: 'autoUpdateTargets must be a list' })
    patch.autoUpdateTargets = body.autoUpdateTargets.map((t: unknown) => String(t).trim()).filter(Boolean).slice(0, 500)
  }
  if (body.alertTransitions !== undefined) {
    const t = body.alertTransitions || {}
    patch.alertTransitions = { down: !!t.down, unhealthy: !!t.unhealthy, recovered: !!t.recovered }
  }
  if (body.alertDebounceSamples !== undefined) {
    const n = Number(body.alertDebounceSamples)
    if (!Number.isFinite(n) || n < 1)
      throw createError({ statusCode: 400, statusMessage: 'alertDebounceSamples must be ≥ 1' })
    patch.alertDebounceSamples = Math.round(n)
  }
  if (body.alertCooldownSec !== undefined) {
    const n = Number(body.alertCooldownSec)
    if (!Number.isFinite(n) || n < 0)
      throw createError({ statusCode: 400, statusMessage: 'alertCooldownSec must be ≥ 0' })
    patch.alertCooldownSec = Math.round(n)
  }
  if (body.alertChannels !== undefined) patch.alertChannels = sanitizeChannels(body.alertChannels)
  if (body.maintenanceWindows !== undefined) {
    if (!Array.isArray(body.maintenanceWindows)) throw createError({ statusCode: 400, statusMessage: 'maintenanceWindows must be an array' })
    const windows = (body.maintenanceWindows as Partial<MaintenanceWindow>[]).map((w) => ({
      id: String(w?.id || '').slice(0, 40) || Math.random().toString(36).slice(2, 10),
      days: Array.isArray(w?.days) ? [...new Set(w.days.map(Number))].sort() : [],
      start: String(w?.start || ''),
      end: String(w?.end || ''),
      ...(w?.note ? { note: String(w.note).trim().slice(0, 80) } : {}),
    }))
    const bad = windows.find((w) => !validWindow(w))
    if (bad) throw createError({ statusCode: 400, statusMessage: 'a maintenance window needs at least one day and two different times (HH:MM)' })
    patch.maintenanceWindows = windows
  }
  if (body.statusPageEnabled !== undefined) patch.statusPageEnabled = !!body.statusPageEnabled
  // what a public page shows: malformed items are dropped and text is capped, never stored as sent
  if (body.statusPage !== undefined) patch.statusPage = sanitizeStatusPageConfig(body.statusPage)

  try {
    // the environment owns locked fields: never persist the value the page mirrored
    writeSettings(withoutLocked(patch, getEnvLocks()))
  } catch (e: any) {
    // Writable-check passed but the write still failed (volume flipped, disk full).
    throw createError({ statusCode: 500, statusMessage: `Could not save settings: ${e?.message || e}` })
  }
  resetDocker() // a connection change should take effect immediately
  return { ok: true, settings: getSettingsView() } // masked view — never echo secrets back
})
