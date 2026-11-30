import { readFileSync, statSync } from 'node:fs'
import { parseYAML } from 'confbox/yaml'
import { upstreamOf } from './traefik-api.ts'
import type { Route } from './types.ts'

// Cloudflare Tunnel (cloudflared) as a domain source. A tunnel's routes live in
// one of two places: cloudflared's own config.yml (a locally managed tunnel), or
// in Cloudflare's account, set up in its dashboard and read through its API.
// Read-only either way.

export const CLOUDFLARE_SOURCE = 'Cloudflare Tunnel'

export interface TunnelConfig {
  configPath: string
  accountId: string
  tunnelId: string
  token: string
}

export const tunnelConfigured = (t: TunnelConfig) => !!(t.configPath || t.accountId || t.tunnelId || t.token)

/**
 * Ingress rules into routes, the way cloudflared picks them: the first rule that
 * matches, so a wildcard above an exact hostname takes its traffic. Every exact
 * hostname becomes a route to what serves its site; when that isn't a website
 * (ssh://, unix:, http_status:404) there is none. A wildcard alone is no
 * address anyone can open.
 */
export function parseIngress(input: unknown): Route[] {
  const rules = (Array.isArray(input) ? input : []).map((r) => {
    const service = typeof r?.service === 'string' ? r.service.trim() : ''
    return {
      host: typeof r?.hostname === 'string' ? r.hostname.trim().toLowerCase() : '',
      whole: !r?.path,
      up: /^https?:\/\//i.test(service) ? upstreamOf(service) : null,
    }
  })
  // localhost is the machine cloudflared runs on: the join then goes by published port
  const upstream = (h: string) => (h === 'localhost' || h === 'host.docker.internal' ? '127.0.0.1' : h)

  const hosts = new Set(rules.map((r) => r.host).filter((h) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)))
  const routes: Route[] = []
  for (const host of hosts) {
    const matches = rules.filter((r) => r.host === host || !r.host || r.host === '*' || (r.host.startsWith('*.') && host.endsWith(r.host.slice(1))))
    // only paths of it go anywhere (the catch-all answers the rest with an error): show the first
    const rule = matches.find((r) => r.whole && (r.up || r.host === host)) ?? matches.find((r) => r.host === host)
    // visitors always reach Cloudflare over HTTPS, whatever the tunnel speaks to the app
    if (rule?.up) routes.push({ domains: [host], upstreamHost: upstream(rule.up.host), upstreamPort: rule.up.port, ssl: true, source: CLOUDFLARE_SOURCE })
  }
  return routes
}

/** The routes in a cloudflared config.yml. Throws a readable message. */
export function readTunnelFile(path: string): Route[] {
  let text: string
  try {
    const st = statSync(path)
    if (!st.isFile() || st.size > 1024 * 1024) throw { code: 'not a config file' } // e.g. a device that never ends
    text = readFileSync(path, 'utf8')
  } catch (e: any) {
    throw new Error(`could not read ${path} (${e?.code || 'error'}): is it mounted into the homeport container?`)
  }
  let doc: any
  try {
    doc = parseYAML(text)
  } catch {
    throw new Error(`${path} is not valid YAML`)
  }
  if (!Array.isArray(doc?.ingress)) {
    throw new Error(`${path} has no ingress rules: a tunnel set up in the Cloudflare dashboard keeps them there, so use the API instead`)
  }
  return parseIngress(doc.ingress)
}

// fixed on purpose: the token can't be sent anywhere else
const API = 'https://api.cloudflare.com/client/v4'

type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/** The routes of a dashboard-managed tunnel. Throws a readable message, never with the token in it. */
export async function fetchTunnelRoutes(t: TunnelConfig, fetchImpl: FetchLike = fetch): Promise<Route[]> {
  if (!/^[0-9a-f]{32}$/i.test(t.accountId)) throw new Error('the Cloudflare account ID must be 32 letters and digits')
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(t.tunnelId)) throw new Error('the Cloudflare tunnel ID must look like f70ff985-a4ef-4643-bbbc-4a0ed4fc8415')
  // checked first: fetch puts an invalid header value, so the token, in its error
  if (!/^[\w.-]{20,256}$/.test(t.token)) throw new Error('the Cloudflare API token is missing or has characters a token never has')

  let res: Response
  try {
    res = await fetchImpl(`${API}/accounts/${t.accountId}/cfd_tunnel/${t.tunnelId}/configurations`, {
      headers: { authorization: `Bearer ${t.token}`, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    })
  } catch (e: any) {
    throw new Error(`could not reach Cloudflare's API (${e?.name === 'TimeoutError' ? 'no answer within 8 s' : e?.cause?.code || 'unreachable'})`)
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`Cloudflare refused the API token (HTTP ${res.status}): it needs the account permission "Cloudflare Tunnel: Read" for this account`)
  }
  if (res.status === 404) throw new Error('Cloudflare knows no such tunnel in this account: check both IDs')
  let body: any
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (!res.ok || !body?.success) {
    const why = body?.errors?.[0]?.message
    throw new Error(`Cloudflare's API answered HTTP ${res.status}${typeof why === 'string' ? `: ${why.slice(0, 200)}` : ''}`)
  }
  if (body.result?.source === 'local') {
    throw new Error("this tunnel is managed by a config file on its own machine: mount cloudflared's config.yml and use that instead")
  }
  return parseIngress(body.result?.config?.ingress)
}

// The services list is built on every dashboard refresh, for every open tab.
const FRESH_MS = 5 * 60_000
const RETRY_MS = 60_000

let cached: { key: string; until: number; read: Promise<{ routes: Route[]; error?: string }> } | null = null
let lastGood: { key: string; routes: Route[] } | null = null

/** The tunnel's routes; an error keeps the last known ones. `fresh` skips the cache (the settings test). */
export async function readTunnelRoutes(t: TunnelConfig, fresh = false, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<{ routes: Route[]; error?: string }> {
  if (t.configPath) {
    try {
      return { routes: readTunnelFile(t.configPath) }
    } catch (e: any) {
      return { routes: [], error: e.message }
    }
  }
  const key = `${t.accountId}|${t.tunnelId}|${t.token}`
  if (!fresh && cached?.key === key && now < cached.until) return cached.read
  const entry = {
    key,
    until: now + FRESH_MS,
    read: fetchTunnelRoutes(t, fetchImpl).then(
      (routes) => {
        if (!fresh) lastGood = { key, routes }
        return { routes }
      },
      (e: any) => {
        entry.until = now + RETRY_MS
        return { routes: !fresh && lastGood?.key === key ? lastGood.routes : [], error: String(e?.message || e) }
      },
    ) as Promise<{ routes: Route[]; error?: string }>,
  }
  // a test of values that aren't saved must not replace the cache of those in use
  if (!fresh) cached = entry
  return entry.read
}

/**
 * The tunnel's routes without the domains another source already maps. A tunnel
 * often just points at Traefik or Nginx Proxy Manager, and that source knows
 * which app the domain ends at.
 */
export function withoutKnown(routes: Route[], others: Route[]): Route[] {
  const known = new Set(others.flatMap((r) => r.domains.map((d) => d.toLowerCase())))
  return routes.filter((r) => !known.has(r.domains[0]!))
}
