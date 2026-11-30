import type { DomainProvider } from './types'
import type { HostConfig } from '../hosts'
import type { RawContainer } from '../docker'
import { createNpmProvider } from './npm'
import { createCaddyProvider } from './caddy'
import { createNginxProvider } from './nginx'
import { createTraefikFileProvider } from './traefik-file'
import { createTraefikApiProvider } from './traefik-api'
import { CLOUDFLARE_SOURCE, readTunnelRoutes, tunnelConfigured, withoutKnown, type TunnelConfig } from './cloudflare'
import { planSources, readLabelSources, type SourcePlan, type SourceResult } from './sources-core'
import { getConfig } from '../config'
import { getHosts } from '../hosts'
import { log } from '../log'

// How sources are chosen and combined is decided in sources-core.ts (pure). This
// file turns that plan into readers: the primary one (a config file or an API) and
// the label sources, which parse the container list the caller already has.

/** The config-file or API reader for a host, or null when it reads labels only. */
export function primaryProviderFor(host: HostConfig, plan: SourcePlan = planSources(host)): DomainProvider | null {
  switch (plan.primary) {
    case 'npm':
      return createNpmProvider(host.npmConfDir!)
    case 'caddy':
      return createCaddyProvider(host.caddyfilePath!)
    case 'nginx':
      return createNginxProvider(host.nginxConfDir!)
    case 'traefik-file':
      return createTraefikFileProvider(host.traefikFilePath!)
    case 'traefik-api':
      return createTraefikApiProvider(host.traefikApiUrl!, { user: host.traefikApiUser, password: host.traefikApiPassword })
  }
  return null
}

export interface SourceRead extends SourceResult {
  /** why this source gave nothing (e.g. the Traefik API refused the login) */
  error?: string
}

// last error per host + source, so a proxy API that is down logs once, not every tick
const lastError = new Map<string, string>()

function noteError(host: HostConfig, name: string, error?: string) {
  const key = `${host.id}|${name}`
  if (!error) {
    if (lastError.delete(key)) log.info('domains', `${name} on ${host.name} answers again`)
    return
  }
  if (lastError.get(key) !== error) log.warn('domains', `${name} on ${host.name}: ${error}`)
  lastError.set(key, error)
}

/**
 * Read the primary source. Fails open: an unreachable Traefik API means no domains
 * from it, never a host marked offline (the domains are cosmetic, the containers
 * are not). The error is logged once and returned for the settings test.
 */
export async function readPrimary(host: HostConfig, provider: DomainProvider | null): Promise<SourceRead | null> {
  if (!provider) return null
  try {
    const routes = (await provider.getRoutes()).map((r) => (r.source ? r : { ...r, source: provider.name }))
    noteError(host, provider.name)
    return { name: provider.name, routes, configured: true }
  } catch (e: any) {
    const message = String(e?.message || e)
    noteError(host, provider.name, message)
    return { name: provider.name, routes: [], configured: true, error: message }
  }
}

/** The saved Cloudflare Tunnel. It is the first host's: homeport has one for the machine it runs with. */
export function savedTunnel(host: HostConfig): TunnelConfig | null {
  if (host.id !== getHosts()[0]?.id) return null
  const c = getConfig()
  return { configPath: c.cloudflaredConfigPath, accountId: c.cloudflareAccountId, tunnelId: c.cloudflareTunnelId, token: c.cloudflareApiToken }
}

/**
 * Every source of one host over its container list: the primary first, then
 * labels, then a Cloudflare Tunnel, which only adds domains the others don't
 * have. `test` tries tunnel settings that may not be saved, past the cache.
 */
export async function readHostSources(
  host: HostConfig,
  containers: RawContainer[] | Promise<RawContainer[]>,
  test?: { tunnel: TunnelConfig | null },
): Promise<SourceRead[]> {
  const plan = planSources(host)
  const tunnel = test ? test.tunnel : savedTunnel(host)
  const [list, primary, tunnelRead] = await Promise.all([
    containers,
    readPrimary(host, primaryProviderFor(host, plan)),
    tunnel && tunnelConfigured(tunnel) ? readTunnelRoutes(tunnel, !!test) : null,
  ])
  const out: SourceRead[] = [...(primary ? [primary] : []), ...readLabelSources(plan, list)]
  if (tunnelRead) {
    if (!test) noteError(host, CLOUDFLARE_SOURCE, tunnelRead.error)
    out.push({ name: CLOUDFLARE_SOURCE, configured: true, routes: withoutKnown(tunnelRead.routes, out.flatMap((s) => s.routes)), error: tunnelRead.error })
  }
  return out
}
