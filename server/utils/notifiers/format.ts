import type { AlertEvent, WebhookChannel } from './types'

// Pure formatting for webhook payloads (no I/O, no runtime imports) so it stays
// unit-testable in isolation. {{placeholder}} substitution mirrors alerts-core's
// renderTemplate (kept local to avoid a runtime cross-import).

const ICON: Record<string, string> = { down: '🔴', unhealthy: '🟠', recovered: '🟢', update: '🔵', 'domain-down': '🔴', 'domain-recovered': '🟢', 'cert-expiring': '🟠', 'cert-renewed': '🟢', 'cert-invalid': '🔴', 'disk-low': '🟠', 'disk-ok': '🟢', silence: '🔕' }

// `from` of an 'updated' event raised by a git stack update (git-webhooks.ts)
const GIT_SOURCES: Record<string, string> = { 'git push': 'on push', 'auto-sync': 'auto-sync' }

const render = (tpl: string, vars: Record<string, string>) =>
  tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (k in vars ? vars[k] : ''))

// Custom templates are posted as JSON, and alert text quotes names
// ("update failed and ROLLBACK FAILED: "web" is down"), so a raw value broke the
// body exactly for the alerts that mattered most. Values are escaped for a JSON
// string, which is where every placeholder sits in a working template.
const jsonEscaped = (v: unknown) => JSON.stringify(String(v ?? '')).slice(1, -1)

/**
 * HTTP header values are bytes: Node throws on anything past Latin-1, so an emoji
 * or CJK text in a service name meant the ntfy alert never left, and even the "·"
 * in the title arrived as mojibake. ntfy decodes RFC 2047 encoded words (server
 * v2.4.0+); plain ASCII is left readable.
 */
export function headerValue(v: string): string {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`
}

/** Human-readable one-liner for an alert. */
export function eventText(e: AlertEvent): string {
  const where = e.host ? ` on ${e.host}` : ''
  if (e.kind === 'domain-down') return `🔴 ${e.name} is not answering properly (${e.to}), served by ${e.from}${where}`
  if (e.kind === 'domain-recovered') return `🟢 ${e.name} answers again (${e.to})${where}`
  if (e.kind === 'recovered') return `🟢 ${e.name} recovered (${e.from} → ${e.to})${where}`
  if (e.kind === 'update') return `🔵 ${e.name}: image update available (${e.from})${where}`
  // certificate events: name lists the domains the certificate covers
  if (e.kind === 'cert-expiring') return `🟠 Certificate for ${e.name} ${e.to}${where} (${e.from})`
  if (e.kind === 'cert-renewed') return `🟢 Certificate for ${e.name} renewed, ${e.to}${where}`
  if (e.kind === 'cert-invalid') return `🔴 Certificate for ${e.name} is no longer trusted: ${e.to}${where}`
  if (e.kind === 'disk-low') return `🟠 ${e.name}${where} is ${e.to}`
  if (e.kind === 'disk-ok') return `🟢 ${e.name}${where} has space again: ${e.to}`
  if (e.kind === 'cleanup') return `🧹 ${e.name}${where}: ${e.to}`
  if (e.kind === 'silence') return `🔕 ${e.name}: ${e.to}`
  if (e.kind === 'updated') {
    // deploy on push and auto-sync of git stacks report through the same kind
    const git = GIT_SOURCES[e.from]
    if (git) return e.to ? `🔴 ${e.name}: update from git (${git}) failed: ${e.to}${where}` : `🟢 ${e.name} updated from git (${git})${where}`
    return e.to ? `🔴 ${e.name} auto-update failed — ${e.to}${where}` : `🟢 ${e.name} auto-updated${where}`
  }
  const verb = e.kind === 'down' ? 'is down' : 'is unhealthy'
  return `${ICON[e.kind] || '⚠️'} ${e.name} ${verb}${e.why ? `: ${e.why}` : ''} (${e.from} → ${e.to})${where}`
}

/** The text with the app's last output under it, for channels without markup. */
export const plainText = (e: AlertEvent) => (e.log ? `${eventText(e)}\n\n${e.log}` : eventText(e))

const slackEscaped = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Build the request body + extra headers for a channel. */
export function buildBody(ch: WebhookChannel, e: AlertEvent): { body: string; headers?: Record<string, string> } {
  const text = eventText(e)
  switch (ch.preset) {
    case 'discord':
      // names and errors come from containers too: never let any of it notify people
      return { body: JSON.stringify({ content: e.log ? `${text}\n\`\`\`\n${e.log}\n\`\`\`` : text, allowed_mentions: { parse: [] } }) }
    case 'slack':
      return { body: JSON.stringify({ text: slackEscaped(e.log ? `${text}\n\`\`\`\n${e.log}\n\`\`\`` : text) }) }
    case 'ntfy':
      return { body: plainText(e), headers: { 'content-type': 'text/plain', Title: headerValue(`homeport · ${e.name}`), Tags: e.kind } }
    case 'apprise': {
      // POST to an Apprise API server (caronc/apprise-api). One integration reaches
      // 100+ services (Gotify/Pushover/Telegram/Matrix/…). `url` is the /notify
      // endpoint (a config key in the path = stateful; otherwise pass service `urls`).
      const type =
        e.kind === 'recovered' || e.kind === 'domain-recovered' || e.kind === 'disk-ok' ? 'success'
          : e.kind === 'update' ? 'info'
            : e.kind === 'updated' ? (e.to ? 'failure' : 'success')
              : e.kind === 'unhealthy' || e.kind === 'disk-low' ? 'warning'
                : 'failure' // down
      const payload: Record<string, string> = { body: plainText(e), title: `homeport · ${e.name}`, type, tag: e.kind }
      if (ch.urls) payload.urls = ch.urls
      return { body: JSON.stringify(payload) }
    }
    case 'custom':
    default: {
      const raw = { name: e.name, kind: e.kind, host: e.host || '', from: e.from, to: e.to, id: e.id, text, why: e.why || '', log: e.log || '' }
      const vars = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, jsonEscaped(v)]))
      return { body: render(ch.template || '{"text":"{{text}}"}', vars) }
    }
  }
}
