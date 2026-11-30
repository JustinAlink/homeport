import { readFileSync, writeFileSync, mkdirSync, existsSync, accessSync, renameSync, unlinkSync, constants } from 'node:fs'
import { join, dirname } from 'node:path'
import type { WebhookChannel } from './notifiers/types'
import type { MaintenanceWindow } from '../../shared/utils/silence.ts'
import type { RegistryCred } from './registry-core'
import type { StatusPageConfig } from '../../shared/utils/status-page.ts'

// UI-configurable settings, persisted to a JSON file in HOMEPORT_DATA_DIR.
// Env vars (read in config.ts) take precedence over these — they "lock" a field.
export interface PersistedSettings {
  dockerMode?: 'local' | 'ssh'
  dockerHost?: string // ssh://user@host when dockerMode==='ssh'
  dockerSshKey?: string // path to the private key
  dockerSshFingerprint?: string // SHA256:… of the remote host key (optional)
  domainProvider?: string // '' = auto, or one of DOMAIN_PROVIDER_IDS (providers/sources-core.ts)
  npmConfDir?: string
  caddyfilePath?: string
  nginxConfDir?: string
  traefikFilePath?: string
  /** Traefik API (read-only domain source), optional basic auth */
  /** Cloudflare Tunnel: cloudflared's config.yml, or the API of a dashboard-managed tunnel */
  cloudflaredConfigPath?: string
  cloudflareAccountId?: string
  cloudflareTunnelId?: string
  cloudflareApiToken?: string
  traefikApiUrl?: string
  traefikApiUser?: string
  traefikApiPassword?: string
  allowControl?: boolean
  /** Capability toggles (tiered opt-in; see README security table). */
  logsEnabled?: boolean
  updateCheckEnabled?: boolean
  allowUpdates?: boolean
  /** Registry logins for checking/pulling private images (e.g. ghcr.io). */
  registryCreds?: RegistryCred[]
  allowStacks?: boolean
  /** Deploy git stacks on push: public per-stack webhook URLs. */
  allowGitWebhooks?: boolean
  /** Extra dirs scanned for compose projects, managed in place (mounted at the same host path). */
  composeRoots?: string[]
  /** Extra app-catalog template source URLs (native or Portainer format). */
  catalogUrls?: string[]
  allowTerminal?: boolean
  allowContainerFiles?: boolean
  allowProxyAdmin?: boolean
  pingEnabled?: boolean
  systemdEnabled?: boolean
  remoteIcons?: boolean
  /** UI-managed multi-host list (empty = use the single connection above). */
  hosts?: SettingsHost[]
  /** Background collector cadence in seconds (feeds history + alerts). */
  collectorInterval?: number
  /** Persist CPU/mem history so graphs survive refresh/restart. */
  historyEnabled?: boolean
  /** Per-service alerting. */
  alertsEnabled?: boolean
  alertUpdates?: boolean
  alertDomains?: boolean
  /** certificate expiry and trust alerts */
  alertCerts?: boolean
  alertDisk?: boolean
  alertDiskPercent?: number
  /** send the last log lines with down and unhealthy alerts (off: they leave for other services) */
  alertLogs?: boolean
  /** Scheduled automatic updates. */
  autoUpdateEnabled?: boolean
  autoUpdateHour?: number
  autoUpdateTargets?: string[]
  autoUpdateMinAgeDays?: number
  /** daily: remove images without a name that nothing used for a week */
  cleanupImages?: boolean
  /** daily: remove build cache nothing used for a week */
  cleanupBuildCache?: boolean
  alertTransitions?: { down?: boolean; unhealthy?: boolean; recovered?: boolean }
  alertDebounceSamples?: number
  alertCooldownSec?: number
  /** recurring windows (server local time) when no alert is sent */
  maintenanceWindows?: MaintenanceWindow[]
  alertChannels?: WebhookChannel[]
  /** The address people reach homeport at (scheme + host), for the SSO redirect URI. */
  publicUrl?: string
  /** OpenID Connect sign-in. */
  oidcEnabled?: boolean
  oidcIssuer?: string
  oidcClientId?: string
  oidcClientSecret?: string
  oidcScopes?: string
  /** dotted path of the claim that lists groups or roles */
  oidcGroupsClaim?: string
  oidcAdminGroups?: string[]
  oidcViewerGroups?: string[]
  oidcButtonLabel?: string
  oidcAutoRedirect?: boolean
  oidcHidePassword?: boolean
  /** Email (SMTP) alert channel. */
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  smtpUser?: string
  smtpPass?: string
  smtpFrom?: string
  smtpTo?: string
  /** Proxy management (write side): credentials homeport uses to create/edit routes. */
  npmApiUrl?: string
  npmApiIdentity?: string
  npmApiSecret?: string
  caddyAdminUrl?: string
  /** Public status page at /status (off by default; HOMEPORT_STATUS_PAGE locks it). */
  statusPageEnabled?: boolean
  /** What the status page shows: only what is picked here (sanitised on save and on read). */
  statusPage?: StatusPageConfig
}

export interface SettingsHost {
  id?: string
  name: string
  dockerHost?: string // '' local, tcp://…, ssh://user@host
  dockerSshKey?: string
  sshFingerprint?: string // SHA256:… of the remote host key (optional)
  domainProvider?: string
  npmConfDir?: string
  caddyfilePath?: string
  nginxConfDir?: string
  traefikFilePath?: string
  traefikApiUrl?: string
  traefikApiUser?: string
  traefikApiPassword?: string
  npmApiUrl?: string
  npmApiIdentity?: string
  npmApiSecret?: string
  caddyAdminUrl?: string
}

const dataDir = () => process.env.HOMEPORT_DATA_DIR || '/data'
const settingsFile = () => join(dataDir(), 'settings.json')

let cache: PersistedSettings | null = null

export function readSettings(): PersistedSettings {
  if (cache) return cache
  try {
    cache = JSON.parse(readFileSync(settingsFile(), 'utf8'))
  } catch {
    cache = {}
  }
  return cache!
}

// Write to a temp file and rename over the real one. A write that fails partway
// (disk full) used to leave settings.json truncated, and on the next start every
// setting (hosts, channels, credentials) silently fell back to defaults.
// Falls back to the old in-place write where a rename can't work: a settings.json
// bind-mounted on its own (EBUSY), or a data dir only the file itself is writable in.
function writeSettingsFile(next: PersistedSettings): void {
  const dir = dataDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const text = JSON.stringify(next, null, 2)
  const tmp = `${settingsFile()}.tmp`
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, settingsFile())
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      // never created
    }
    writeFileSync(settingsFile(), text)
  }
}

export function writeSettings(patch: PersistedSettings): PersistedSettings {
  const next = { ...readSettings(), ...patch }
  writeSettingsFile(next)
  cache = next
  return next
}

/** Replace the whole persisted settings object (backup restore) — no merge. */
export function replaceSettings(next: PersistedSettings): void {
  writeSettingsFile(next)
  cache = next
}

export function settingsWritable(): boolean {
  try {
    if (existsSync(settingsFile())) {
      accessSync(settingsFile(), constants.W_OK)
      return true
    }
    // Dir may not exist yet — we can create it if the nearest existing ancestor is writable.
    let p = dataDir()
    while (!existsSync(p)) {
      const parent = dirname(p)
      if (parent === p) return false
      p = parent
    }
    accessSync(p, constants.W_OK)
    return true
  } catch {
    return false
  }
}
