// Effective runtime config. Resolution order per field: ENV (locks it) → persisted
// settings file (UI-editable) → default. So a single prebuilt image is configurable at
// container start (env) AND via the in-app settings page (when env doesn't lock it).

import { readSettings, type PersistedSettings } from './settings'
import { validWindow, type MaintenanceWindow } from '../../shared/utils/silence.ts'
import { normalizePublicUrl, parseGroupList } from './oidc-core'
import { withEffective } from './settings-locks-core'
import type { WebhookChannel } from './notifiers/types'
import { normalizeRegistry, type RegistryCred } from './registry-core'
import { maskHostSecrets, type MaskedHost } from './host-secrets-core'
import { sanitizeStatusPageConfig, DEMO_STATUS_PAGE, type StatusPageConfig } from '../../shared/utils/status-page.ts'

export interface AlertTransitions {
  down: boolean
  unhealthy: boolean
  recovered: boolean
}

export interface HomeportConfig {
  /** Password for the single admin login. Empty = login disabled (NOT recommended). */
  adminPassword: string
  /** Secret used to sign the session cookie. */
  sessionSecret: string
  /** Where Docker lives: ssh://user@host, tcp://host:port, or empty for the unix socket. */
  dockerHost: string
  /** Path to the Docker unix socket (when dockerHost is empty). */
  dockerSocket: string
  /** Private key path for ssh:// DOCKER_HOST (falls back to the SSH agent if unset). */
  dockerSshKey: string
  /** Optional passphrase for the SSH key. */
  dockerSshPassphrase: string
  /** Optional SHA256:… fingerprint to pin the remote host key for ssh:// DOCKER_HOST. */
  dockerSshFingerprint: string
  /** Explicit domain source (providers/sources-core.ts DOMAIN_PROVIDER_IDS). Empty = auto-detect. */
  domainProvider: string
  /** Directory of Nginx Proxy Manager generated proxy-host confs. */
  npmConfDir: string
  /** Path to a Caddyfile (for the caddy provider). */
  caddyfilePath: string
  /** Directory of plain Nginx server confs (sites-enabled / conf.d), or a single file. */
  nginxConfDir: string
  /** Path to a Traefik dynamic-config file/dir (YAML/TOML) for the file provider. */
  traefikFilePath: string
  /** Traefik API base URL (read-only domain source), e.g. http://traefik:8080 */
  traefikApiUrl: string
  /** Optional basic-auth login for the Traefik API. */
  traefikApiUser: string
  traefikApiPassword: string
  /** cloudflared's config.yml, for a locally managed Cloudflare Tunnel */
  cloudflaredConfigPath: string
  /** or the three values to read a dashboard-managed tunnel through Cloudflare's API */
  cloudflareAccountId: string
  cloudflareTunnelId: string
  cloudflareApiToken: string
  /** Proxy-admin (write) credentials for the single host. */
  npmApiUrl: string
  npmApiIdentity: string
  npmApiSecret: string
  caddyAdminUrl: string
  /** Serve a synthetic fleet (no Docker needed) — for trying homeport / screenshots. */
  demo: boolean
  /** Allow start/stop/restart controls. Off by default — homeport is read-only unless opted in. */
  allowControl: boolean
  /** Container logs viewer. On by default (read-tier; covered by CONTAINERS=1 on the proxy). */
  logsEnabled: boolean
  /** Check registries for newer images (needs DISTRIBUTION=1 on the proxy). Off by default. */
  updateCheckEnabled: boolean
  /** Hours between update sweeps per image (registry checks count toward Hub pull limits). */
  updateCheckIntervalH: number
  /** Allow applying image updates: pull + recreate (needs IMAGES=1 POST=1). Off by default. */
  allowUpdates: boolean
  /** Registry logins used to check/pull private images (e.g. a GHCR token). */
  registryCreds: RegistryCred[]
  /** Compose stack management from a mounted stacks dir (needs broad proxy perms). Off by default. */
  allowStacks: boolean
  /** Public per-stack webhook URLs that update a git stack on a push. Off by default; needs allowStacks. */
  allowGitWebhooks: boolean
  /** Directory of compose stacks (each subdir = one stack). */
  stacksDir: string
  /** Extra dirs scanned for compose projects, managed in place (mount at the SAME host path). */
  composeRoots: string[]
  /** Extra app-catalog template source URLs (native or Portainer format). */
  catalogUrls: string[]
  /** Web terminal: exec into containers (needs EXEC=1 POST=1). Off by default. */
  allowTerminal: boolean
  /** Browse + edit files inside containers/volumes via docker cp (needs CONTAINERS=1 + PUT). Off by default. */
  allowContainerFiles: boolean
  /** Manage the reverse proxy (create/edit domains) via provider APIs. Off by default. */
  allowProxyAdmin: boolean
  /** Actively HTTP-ping mapped domains for an up/down indicator. On by default. */
  pingEnabled: boolean
  /** Also show host systemd services (best-effort; needs systemctl access). Off by default. */
  systemdEnabled: boolean
  /** Optional allowlist of systemd units to show (empty = active + failed). */
  systemdUnits: string[]
  /** procfs path for whole-host CPU/RAM ('' disables). In-container /proc shows host values. */
  hostProcPath: string
  /** Fetch real app logos from the dashboard-icons CDN. On by default. */
  remoteIcons: boolean
  /** Background collector cadence in seconds (feeds history + alerts). Min 10. */
  collectorInterval: number
  /** Persist CPU/mem history so graphs survive refresh/restart. On by default. */
  historyEnabled: boolean
  /** Seconds per history point (downsample resolution). Advanced/env-only. */
  historyResolution: number
  /** Hours of history to retain per series. Advanced/env-only. */
  historyRetentionHours: number
  /** Max number of tracked series (bounds disk). Advanced/env-only. */
  historyMaxSeries: number
  /** Per-service alerting on down/unhealthy/recovered transitions. Off by default. */
  alertsEnabled: boolean
  /** Also notify when the update sweep finds a newer image. */
  alertUpdates: boolean
  /** alert when a running container's domain answers 5xx or nothing */
  alertDomains: boolean
  alertCerts: boolean
  alertLogs: boolean
  alertDisk: boolean
  alertDiskPercent: number
  /** Email (SMTP) alert channel — active when host/from/to are set. */
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
  smtpUser: string
  smtpPass: string
  smtpFrom: string
  smtpTo: string
  /** Scheduled automatic updates (daily, opt-in per stack/container). */
  autoUpdateEnabled: boolean
  autoUpdateHour: number
  autoUpdateTargets: string[]
  /** days a new image waits before auto-update takes it (0 = none) */
  autoUpdateMinAgeDays: number
  cleanupImages: boolean
  cleanupBuildCache: boolean
  /** Which transitions to notify on. */
  alertTransitions: AlertTransitions
  /** Consecutive bad samples before an alert fires (anti-flap). */
  alertDebounceSamples: number
  /** Min seconds between repeat notifications while a service stays bad (0 = once). */
  alertCooldownSec: number
  maintenanceWindows: MaintenanceWindow[]
  /** Outbound webhook channels. */
  alertChannels: WebhookChannel[]
  /** Public origin (HOMEPORT_PUBLIC_URL), '' when unknown. */
  publicUrl: string
  /** OpenID Connect sign-in (see server/utils/oidc.ts). */
  oidcEnabled: boolean
  oidcIssuer: string
  oidcClientId: string
  oidcClientSecret: string
  oidcScopes: string
  oidcGroupsClaim: string
  oidcAdminGroups: string[]
  oidcViewerGroups: string[]
  oidcButtonLabel: string
  oidcAutoRedirect: boolean
  oidcHidePassword: boolean
  /** Public, read-only status page at /status. Off by default (on in demo mode). */
  statusPageEnabled: boolean
}

/**
 * Default app-catalog sources when none are configured — the official Portainer
 * community template list. Shown as a normal row in settings, so it can be
 * removed (saving an empty list) or replaced like any user-added source.
 */
export const DEFAULT_CATALOG_URLS = [
  'https://raw.githubusercontent.com/portainer/templates/master/templates-2.0.json',
  // Lissy93's list aggregates the big community collections (~500 templates,
  // ~280 container-type). Slug collisions merge first-wins, built-ins first.
  'https://raw.githubusercontent.com/Lissy93/portainer-templates/main/templates.json',
]

const envStr = (k: string) => {
  const v = process.env[k]
  return v !== undefined && v !== '' ? v : undefined
}

const envNum = (k: string) => {
  const v = envStr(k)
  if (v === undefined) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/**
 * Parse HOMEPORT_REGISTRY_AUTH — comma-separated `registry=user:token` entries,
 * e.g. `ghcr.io=justinalink:ghp_xxx,docker.io=me:dckr_xxx`. Tokens hold no ':'.
 */
function parseRegistryAuthEnv(raw: string): RegistryCred[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const eq = entry.indexOf('=')
      if (eq < 0) return null
      const rawReg = entry.slice(0, eq).trim()
      const registry = rawReg ? normalizeRegistry(rawReg) : ''
      const rest = entry.slice(eq + 1)
      const colon = rest.indexOf(':')
      const username = colon >= 0 ? rest.slice(0, colon) : ''
      const token = colon >= 0 ? rest.slice(colon + 1) : rest
      return registry && token ? { registry, username, token } : null
    })
    .filter((c): c is RegistryCred => c !== null)
}

/** Registry logins from settings, normalised + defensively typed. */
function settingsRegistryCreds(s: PersistedSettings): RegistryCred[] {
  return (s.registryCreds ?? [])
    .map((c) => {
      const raw = String(c?.registry ?? '').trim()
      return {
        registry: raw ? normalizeRegistry(raw) : '',
        username: String(c?.username ?? ''),
        token: String(c?.token ?? ''),
      }
    })
    .filter((c) => c.registry && c.token)
}

export function getConfig(): HomeportConfig {
  const s = readSettings()
  const dockerHostFromSettings = s.dockerMode === 'ssh' ? s.dockerHost || '' : ''

  return {
    // env-only (security-sensitive)
    adminPassword: process.env.HOMEPORT_ADMIN_PASSWORD ?? '',
    sessionSecret: process.env.HOMEPORT_SESSION_SECRET || 'insecure-dev-secret-change-me',
    dockerSocket: process.env.DOCKER_SOCKET || '/var/run/docker.sock',
    dockerSshPassphrase: process.env.DOCKER_SSH_KEY_PASSPHRASE ?? '',
    demo: process.env.HOMEPORT_DEMO === 'true',

    // env → settings → default
    dockerHost: envStr('DOCKER_HOST') ?? dockerHostFromSettings,
    dockerSshKey: envStr('DOCKER_SSH_KEY') ?? s.dockerSshKey ?? '',
    dockerSshFingerprint: envStr('DOCKER_SSH_FINGERPRINT') ?? s.dockerSshFingerprint ?? '',
    domainProvider: (envStr('DOMAIN_PROVIDER') ?? s.domainProvider ?? '').toLowerCase(),
    npmConfDir: envStr('NPM_CONF_DIR') ?? s.npmConfDir ?? '',
    caddyfilePath: envStr('CADDYFILE_PATH') ?? s.caddyfilePath ?? '',
    nginxConfDir: envStr('NGINX_CONF_DIR') ?? s.nginxConfDir ?? '',
    traefikFilePath: envStr('TRAEFIK_FILE') ?? s.traefikFilePath ?? '',
    traefikApiUrl: envStr('HOMEPORT_TRAEFIK_API_URL') ?? s.traefikApiUrl ?? '',
    traefikApiUser: envStr('HOMEPORT_TRAEFIK_API_USER') ?? s.traefikApiUser ?? '',
    traefikApiPassword: envStr('HOMEPORT_TRAEFIK_API_PASSWORD') ?? s.traefikApiPassword ?? '',
    cloudflaredConfigPath: envStr('HOMEPORT_CLOUDFLARED_CONFIG') ?? s.cloudflaredConfigPath ?? '',
    cloudflareAccountId: envStr('HOMEPORT_CLOUDFLARE_ACCOUNT_ID') ?? s.cloudflareAccountId ?? '',
    cloudflareTunnelId: envStr('HOMEPORT_CLOUDFLARE_TUNNEL_ID') ?? s.cloudflareTunnelId ?? '',
    cloudflareApiToken: envStr('HOMEPORT_CLOUDFLARE_API_TOKEN') ?? s.cloudflareApiToken ?? '',
    npmApiUrl: envStr('HOMEPORT_NPM_API_URL') ?? s.npmApiUrl ?? '',
    npmApiIdentity: envStr('HOMEPORT_NPM_API_IDENTITY') ?? s.npmApiIdentity ?? '',
    npmApiSecret: envStr('HOMEPORT_NPM_API_SECRET') ?? s.npmApiSecret ?? '',
    caddyAdminUrl: envStr('HOMEPORT_CADDY_ADMIN_URL') ?? s.caddyAdminUrl ?? '',
    allowControl:
      envStr('HOMEPORT_ALLOW_CONTROL') !== undefined
        ? process.env.HOMEPORT_ALLOW_CONTROL === 'true'
        : !!s.allowControl,
    logsEnabled:
      envStr('HOMEPORT_LOGS') !== undefined
        ? process.env.HOMEPORT_LOGS === 'true'
        : s.logsEnabled ?? true,
    updateCheckEnabled:
      envStr('HOMEPORT_UPDATE_CHECK') !== undefined
        ? process.env.HOMEPORT_UPDATE_CHECK === 'true'
        : !!s.updateCheckEnabled,
    updateCheckIntervalH: Math.max(1, envNum('HOMEPORT_UPDATE_CHECK_INTERVAL_H') ?? 24),
    allowUpdates:
      envStr('HOMEPORT_ALLOW_UPDATES') !== undefined
        ? process.env.HOMEPORT_ALLOW_UPDATES === 'true'
        : !!s.allowUpdates,
    registryCreds:
      envStr('HOMEPORT_REGISTRY_AUTH') !== undefined
        ? parseRegistryAuthEnv(envStr('HOMEPORT_REGISTRY_AUTH')!)
        : settingsRegistryCreds(s),
    allowStacks:
      envStr('HOMEPORT_ALLOW_STACKS') !== undefined
        ? process.env.HOMEPORT_ALLOW_STACKS === 'true'
        : !!s.allowStacks,
    // opens a public endpoint (/api/hooks/git/...), so it is its own opt-in on top of stacks
    allowGitWebhooks:
      envStr('HOMEPORT_ALLOW_GIT_WEBHOOKS') !== undefined
        ? process.env.HOMEPORT_ALLOW_GIT_WEBHOOKS === 'true'
        : !!s.allowGitWebhooks,
    stacksDir: envStr('HOMEPORT_STACKS_DIR') ?? '/stacks',
    composeRoots:
      envStr('HOMEPORT_COMPOSE_ROOTS') !== undefined
        ? (envStr('HOMEPORT_COMPOSE_ROOTS') || '')
            .split(',')
            .map((x) => x.trim())
            .filter((x) => x.startsWith('/'))
        : (s.composeRoots ?? []).filter((x) => x.startsWith('/')),
    catalogUrls:
      envStr('HOMEPORT_CATALOG_URLS') !== undefined
        ? (envStr('HOMEPORT_CATALOG_URLS') || '')
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
        : s.catalogUrls ?? DEFAULT_CATALOG_URLS,
    allowTerminal:
      envStr('HOMEPORT_ALLOW_TERMINAL') !== undefined
        ? process.env.HOMEPORT_ALLOW_TERMINAL === 'true'
        : !!s.allowTerminal,
    allowContainerFiles:
      envStr('HOMEPORT_ALLOW_CONTAINER_FILES') !== undefined
        ? process.env.HOMEPORT_ALLOW_CONTAINER_FILES === 'true'
        : !!s.allowContainerFiles,
    allowProxyAdmin:
      envStr('HOMEPORT_ALLOW_PROXY_ADMIN') !== undefined
        ? process.env.HOMEPORT_ALLOW_PROXY_ADMIN === 'true'
        : !!s.allowProxyAdmin,
    pingEnabled:
      envStr('HOMEPORT_PING') !== undefined
        ? process.env.HOMEPORT_PING === 'true'
        : s.pingEnabled ?? true,
    systemdEnabled:
      envStr('HOMEPORT_SYSTEMD') !== undefined
        ? process.env.HOMEPORT_SYSTEMD === 'true'
        : !!s.systemdEnabled,
    hostProcPath: (() => {
      const v = envStr('HOMEPORT_HOST_PROC') ?? '/proc'
      return v === 'off' || v === 'false' ? '' : v
    })(),
    systemdUnits: (envStr('HOMEPORT_SYSTEMD_UNITS') || '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
    remoteIcons:
      envStr('HOMEPORT_REMOTE_ICONS') !== undefined
        ? process.env.HOMEPORT_REMOTE_ICONS === 'true'
        : s.remoteIcons ?? true,
    collectorInterval: Math.max(10, envNum('HOMEPORT_COLLECTOR_INTERVAL') ?? s.collectorInterval ?? 30),
    historyEnabled:
      envStr('HOMEPORT_HISTORY') !== undefined
        ? process.env.HOMEPORT_HISTORY === 'true'
        : s.historyEnabled ?? true,
    historyResolution: Math.max(15, envNum('HOMEPORT_HISTORY_RESOLUTION') ?? 60),
    historyRetentionHours: Math.max(1, envNum('HOMEPORT_HISTORY_RETENTION_HOURS') ?? 24),
    historyMaxSeries: Math.max(10, envNum('HOMEPORT_HISTORY_MAX_SERIES') ?? 500),
    alertsEnabled:
      envStr('HOMEPORT_ALERTS') !== undefined
        ? process.env.HOMEPORT_ALERTS === 'true'
        : s.alertsEnabled ?? false,
    alertUpdates: s.alertUpdates ?? false,
    alertDomains: s.alertDomains ?? true,
    alertCerts: s.alertCerts ?? true,
    alertLogs: s.alertLogs ?? false,
    alertDisk: s.alertDisk ?? true,
    alertDiskPercent: Math.min(99, Math.max(50, s.alertDiskPercent ?? 90)),
    smtpHost: s.smtpHost ?? '',
    smtpPort: s.smtpPort ?? 587,
    smtpSecure: s.smtpSecure ?? false,
    smtpUser: s.smtpUser ?? '',
    smtpPass: s.smtpPass ?? '',
    smtpFrom: s.smtpFrom ?? '',
    smtpTo: s.smtpTo ?? '',
    autoUpdateEnabled: s.autoUpdateEnabled ?? false,
    autoUpdateHour: Math.min(23, Math.max(0, s.autoUpdateHour ?? 4)),
    autoUpdateTargets: s.autoUpdateTargets ?? [],
    autoUpdateMinAgeDays: Math.min(30, Math.max(0, s.autoUpdateMinAgeDays ?? 3)),
    cleanupImages: s.cleanupImages ?? false,
    cleanupBuildCache: s.cleanupBuildCache ?? false,
    alertTransitions: {
      down: s.alertTransitions?.down ?? true,
      unhealthy: s.alertTransitions?.unhealthy ?? true,
      recovered: s.alertTransitions?.recovered ?? false,
    },
    alertDebounceSamples: Math.max(1, s.alertDebounceSamples ?? 3),
    alertCooldownSec: Math.max(0, s.alertCooldownSec ?? 3600),
    maintenanceWindows: (s.maintenanceWindows ?? []).filter(validWindow),
    alertChannels: s.alertChannels ?? [],
    publicUrl: normalizePublicUrl(envStr('HOMEPORT_PUBLIC_URL') ?? s.publicUrl) ?? '',
    oidcEnabled: envStr('HOMEPORT_OIDC') !== undefined ? process.env.HOMEPORT_OIDC === 'true' : !!s.oidcEnabled,
    oidcIssuer: (envStr('HOMEPORT_OIDC_ISSUER') ?? s.oidcIssuer ?? '').trim(),
    oidcClientId: (envStr('HOMEPORT_OIDC_CLIENT_ID') ?? s.oidcClientId ?? '').trim(),
    oidcClientSecret: envStr('HOMEPORT_OIDC_CLIENT_SECRET') ?? s.oidcClientSecret ?? '',
    oidcScopes: (s.oidcScopes ?? 'openid profile email groups').trim() || 'openid profile email',
    oidcGroupsClaim: (s.oidcGroupsClaim ?? 'groups').trim() || 'groups',
    oidcAdminGroups: parseGroupList(s.oidcAdminGroups),
    oidcViewerGroups: parseGroupList(s.oidcViewerGroups),
    oidcButtonLabel: (s.oidcButtonLabel ?? '').trim() || 'Sign in with SSO',
    oidcAutoRedirect: !!s.oidcAutoRedirect,
    oidcHidePassword: !!s.oidcHidePassword,
    statusPageEnabled:
      envStr('HOMEPORT_STATUS_PAGE') !== undefined
        ? process.env.HOMEPORT_STATUS_PAGE === 'true'
        : s.statusPageEnabled ?? process.env.HOMEPORT_DEMO === 'true',
  }
}

/**
 * What the status page shows. Sanitised on read as well as on save: a hand-edited
 * settings.json must not be able to put more on a public page than the form can.
 * The demo shows a ready-made page until someone saves their own.
 */
export function getStatusPageConfig(): StatusPageConfig {
  const s = readSettings()
  if (s.statusPage === undefined && process.env.HOMEPORT_DEMO === 'true') return DEMO_STATUS_PAGE
  return sanitizeStatusPageConfig(s.statusPage)
}

/** Which UI-editable fields are locked by an env var (the settings page disables these). */
export function getEnvLocks() {
  return {
    docker: envStr('DOCKER_HOST') !== undefined,
    dockerSshKey: envStr('DOCKER_SSH_KEY') !== undefined,
    dockerSshFingerprint: envStr('DOCKER_SSH_FINGERPRINT') !== undefined,
    domainProvider: envStr('DOMAIN_PROVIDER') !== undefined,
    npmConfDir: envStr('NPM_CONF_DIR') !== undefined,
    caddyfilePath: envStr('CADDYFILE_PATH') !== undefined,
    nginxConfDir: envStr('NGINX_CONF_DIR') !== undefined,
    traefikFilePath: envStr('TRAEFIK_FILE') !== undefined,
    traefikApiUrl: envStr('HOMEPORT_TRAEFIK_API_URL') !== undefined,
    traefikApiUser: envStr('HOMEPORT_TRAEFIK_API_USER') !== undefined,
    traefikApiPassword: envStr('HOMEPORT_TRAEFIK_API_PASSWORD') !== undefined,
    cloudflaredConfigPath: envStr('HOMEPORT_CLOUDFLARED_CONFIG') !== undefined,
    cloudflareAccountId: envStr('HOMEPORT_CLOUDFLARE_ACCOUNT_ID') !== undefined,
    cloudflareTunnelId: envStr('HOMEPORT_CLOUDFLARE_TUNNEL_ID') !== undefined,
    cloudflareApiToken: envStr('HOMEPORT_CLOUDFLARE_API_TOKEN') !== undefined,
    npmApiUrl: envStr('HOMEPORT_NPM_API_URL') !== undefined,
    npmApiIdentity: envStr('HOMEPORT_NPM_API_IDENTITY') !== undefined,
    npmApiSecret: envStr('HOMEPORT_NPM_API_SECRET') !== undefined,
    caddyAdminUrl: envStr('HOMEPORT_CADDY_ADMIN_URL') !== undefined,
    allowControl: envStr('HOMEPORT_ALLOW_CONTROL') !== undefined,
    logsEnabled: envStr('HOMEPORT_LOGS') !== undefined,
    updateCheckEnabled: envStr('HOMEPORT_UPDATE_CHECK') !== undefined,
    allowUpdates: envStr('HOMEPORT_ALLOW_UPDATES') !== undefined,
    registryCreds: envStr('HOMEPORT_REGISTRY_AUTH') !== undefined,
    allowStacks: envStr('HOMEPORT_ALLOW_STACKS') !== undefined,
    allowGitWebhooks: envStr('HOMEPORT_ALLOW_GIT_WEBHOOKS') !== undefined,
    composeRoots: envStr('HOMEPORT_COMPOSE_ROOTS') !== undefined,
    catalogUrls: envStr('HOMEPORT_CATALOG_URLS') !== undefined,
    allowTerminal: envStr('HOMEPORT_ALLOW_TERMINAL') !== undefined,
    allowContainerFiles: envStr('HOMEPORT_ALLOW_CONTAINER_FILES') !== undefined,
    allowProxyAdmin: envStr('HOMEPORT_ALLOW_PROXY_ADMIN') !== undefined,
    pingEnabled: envStr('HOMEPORT_PING') !== undefined,
    systemdEnabled: envStr('HOMEPORT_SYSTEMD') !== undefined,
    remoteIcons: envStr('HOMEPORT_REMOTE_ICONS') !== undefined,
    hosts: !!process.env.HOMEPORT_HOSTS,
    collectorInterval: envNum('HOMEPORT_COLLECTOR_INTERVAL') !== undefined,
    historyEnabled: envStr('HOMEPORT_HISTORY') !== undefined,
    alerts: envStr('HOMEPORT_ALERTS') !== undefined,
    publicUrl: envStr('HOMEPORT_PUBLIC_URL') !== undefined,
    oidc: envStr('HOMEPORT_OIDC') !== undefined,
    oidcIssuer: envStr('HOMEPORT_OIDC_ISSUER') !== undefined,
    oidcClientId: envStr('HOMEPORT_OIDC_CLIENT_ID') !== undefined,
    oidcClientSecret: envStr('HOMEPORT_OIDC_CLIENT_SECRET') !== undefined,
    statusPage: envStr('HOMEPORT_STATUS_PAGE') !== undefined,
  }
}

/** Current persisted (UI) settings with sensible defaults filled in. */
export function getSettingsView(): Omit<PersistedSettings, 'registryCreds' | 'hosts'> & {
  dockerMode: 'local' | 'ssh'
  npmApiSecretSet: boolean
  traefikApiPasswordSet: boolean
  cloudflareApiTokenSet: boolean
  smtpPassSet: boolean
  hosts: MaskedHost[]
  oidcClientSecretSet: boolean
  registryCreds: { registry: string; username: string; token: string; tokenSet: boolean }[]
} {
  const s = readSettings()
  // locked switches show their effective value (settings-locks-core.ts)
  return withEffective({
    dockerMode: s.dockerMode || 'local',
    dockerHost: s.dockerHost || '',
    dockerSshKey: s.dockerSshKey || '',
    dockerSshFingerprint: s.dockerSshFingerprint || '',
    domainProvider: s.domainProvider || '',
    npmConfDir: s.npmConfDir || '',
    caddyfilePath: s.caddyfilePath || '',
    nginxConfDir: s.nginxConfDir || '',
    traefikFilePath: s.traefikFilePath || '',
    traefikApiUrl: s.traefikApiUrl || '',
    traefikApiUser: s.traefikApiUser || '',
    traefikApiPassword: '',
    traefikApiPasswordSet: !!(s.traefikApiPassword || process.env.HOMEPORT_TRAEFIK_API_PASSWORD),
    cloudflaredConfigPath: s.cloudflaredConfigPath || '',
    cloudflareAccountId: s.cloudflareAccountId || '',
    cloudflareTunnelId: s.cloudflareTunnelId || '',
    cloudflareApiToken: '',
    cloudflareApiTokenSet: !!(s.cloudflareApiToken || process.env.HOMEPORT_CLOUDFLARE_API_TOKEN),
    npmApiUrl: s.npmApiUrl || '',
    npmApiIdentity: s.npmApiIdentity || '',
    // Secrets are masked out of the view (never sent to the browser). A companion
    // `…Set` flag tells the UI whether one is stored; a blank value on save = keep.
    npmApiSecret: '',
    npmApiSecretSet: !!s.npmApiSecret,
    caddyAdminUrl: s.caddyAdminUrl || '',
    allowControl: !!s.allowControl,
    logsEnabled: s.logsEnabled ?? true,
    updateCheckEnabled: !!s.updateCheckEnabled,
    allowUpdates: !!s.allowUpdates,
    registryCreds: settingsRegistryCreds(s).map((c) => ({ registry: c.registry, username: c.username, token: '', tokenSet: !!c.token })),
    allowStacks: !!s.allowStacks,
    allowGitWebhooks: !!s.allowGitWebhooks,
    composeRoots: s.composeRoots ?? [],
    catalogUrls: s.catalogUrls ?? DEFAULT_CATALOG_URLS,
    allowTerminal: !!s.allowTerminal,
    allowContainerFiles: !!s.allowContainerFiles,
    allowProxyAdmin: !!s.allowProxyAdmin,
    pingEnabled: s.pingEnabled ?? true,
    systemdEnabled: !!s.systemdEnabled,
    remoteIcons: s.remoteIcons ?? true,
    hosts: maskHostSecrets(s.hosts ?? []),
    collectorInterval: s.collectorInterval ?? 30,
    historyEnabled: s.historyEnabled ?? true,
    alertsEnabled: s.alertsEnabled ?? false,
    alertUpdates: s.alertUpdates ?? false,
    alertDomains: s.alertDomains ?? true,
    alertCerts: s.alertCerts ?? true,
    alertLogs: s.alertLogs ?? false,
    alertDisk: s.alertDisk ?? true,
    alertDiskPercent: Math.min(99, Math.max(50, s.alertDiskPercent ?? 90)),
    autoUpdateEnabled: s.autoUpdateEnabled ?? false,
    autoUpdateHour: s.autoUpdateHour ?? 4,
    autoUpdateTargets: s.autoUpdateTargets ?? [],
    autoUpdateMinAgeDays: Math.min(30, Math.max(0, s.autoUpdateMinAgeDays ?? 3)),
    cleanupImages: s.cleanupImages ?? false,
    cleanupBuildCache: s.cleanupBuildCache ?? false,
    smtpHost: s.smtpHost ?? '',
    smtpPort: s.smtpPort ?? 587,
    smtpSecure: s.smtpSecure ?? false,
    smtpUser: s.smtpUser ?? '',
    smtpPass: '',
    smtpPassSet: !!s.smtpPass,
    smtpFrom: s.smtpFrom ?? '',
    smtpTo: s.smtpTo ?? '',
    alertTransitions: {
      down: s.alertTransitions?.down ?? true,
      unhealthy: s.alertTransitions?.unhealthy ?? true,
      recovered: s.alertTransitions?.recovered ?? false,
    },
    alertDebounceSamples: s.alertDebounceSamples ?? 3,
    alertCooldownSec: s.alertCooldownSec ?? 3600,
    maintenanceWindows: s.maintenanceWindows ?? [],
    alertChannels: s.alertChannels ?? [],
    publicUrl: s.publicUrl ?? '',
    oidcEnabled: !!s.oidcEnabled,
    oidcIssuer: s.oidcIssuer ?? '',
    oidcClientId: s.oidcClientId ?? '',
    // a secret: never sent to the browser, only whether one is stored (env or saved)
    oidcClientSecret: '',
    oidcClientSecretSet: !!(s.oidcClientSecret || process.env.HOMEPORT_OIDC_CLIENT_SECRET),
    oidcScopes: s.oidcScopes ?? 'openid profile email groups',
    oidcGroupsClaim: s.oidcGroupsClaim ?? 'groups',
    oidcAdminGroups: s.oidcAdminGroups ?? [],
    oidcViewerGroups: s.oidcViewerGroups ?? [],
    oidcButtonLabel: s.oidcButtonLabel ?? '',
    oidcAutoRedirect: !!s.oidcAutoRedirect,
    oidcHidePassword: !!s.oidcHidePassword,
    statusPageEnabled: s.statusPageEnabled ?? process.env.HOMEPORT_DEMO === 'true',
    statusPage: getStatusPageConfig(),
  }, getConfig(), getEnvLocks())
}
