import type { AlertKind } from '../alerts-core'

export interface AlertEvent {
  id: string
  name: string
  host?: string
  kind: AlertKind
  from: string
  to: string
  at: number // unix ms
  /** down/unhealthy: Docker's explanation, e.g. "out of memory, exit code 137" */
  why?: string
  /** the app's last output, cleaned for outside services (setting alertLogs); sent, never stored */
  log?: string
  /** happened during a pause or maintenance window: logged at once, sent when it ended */
  held?: boolean
}

export interface Notifier {
  name: string
  send(event: AlertEvent): Promise<{ ok: boolean; error?: string }>
}

export type WebhookPreset = 'discord' | 'slack' | 'ntfy' | 'apprise' | 'custom'

export interface WebhookChannel {
  name: string
  url: string
  preset: WebhookPreset
  template?: string // used when preset === 'custom'
  urls?: string // apprise: stateless service URLs (comma/space separated); blank = config key in the URL
}
