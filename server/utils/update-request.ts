import type { ApplyStep } from './recreate-core'
import { getDockerFor, oneShot } from './docker'
import { getHosts } from './hosts'
import { startOp } from './ops'
import { splitServiceId } from './service-id'

type Emit = (line: string) => void
type Result = { steps: ApplyStep[]; newId?: string }

/** The host and container a request's service id points at, with the name for its operation. */
export async function updateTarget(id: unknown) {
  if (typeof id !== 'string' || !/^([\w.-]{1,64}::)?[A-Za-z0-9][\w.-]{0,127}$/.test(id)) {
    throw createError({ statusCode: 400, statusMessage: 'Expected the id of a container' })
  }
  const { hostId, containerId } = splitServiceId(id)
  const host = getHosts().find((h) => h.id === hostId)
  if (!host) throw createError({ statusCode: 404, statusMessage: 'Unknown host' })
  let name = containerId.slice(0, 12)
  try {
    const info: any = await (getDockerFor(host).getContainer(containerId).inspect as any)(oneShot())
    name = String(info.Name || name).replace(/^\//, '')
  } catch {
    // only the title: the update itself reports a container it can't read
  }
  return { host, containerId, name }
}

/**
 * Answer an update request. The web app asks for `background`: the health check
 * can take ten minutes, longer than many reverse proxies keep a request open, so
 * it gets an operation to follow (its result carries the steps and the new id).
 * Scripts keep the plain answer once it is done.
 */
export async function runUpdate(title: string, update: (emit: Emit) => Promise<Result>, background: boolean) {
  if (background) {
    return {
      opId: startOp(title, async (emit) => {
        try {
          return { ok: true, result: await update(emit) }
        } catch (e: any) {
          emit(`✗ ${e?.message || 'update failed'}`)
          return { ok: false, result: { steps: e?.steps ?? [], error: e?.message || 'update failed' } }
        }
      }),
    }
  }
  try {
    // the container gets a new id: the client follows it to the fresh page
    return { ok: true, ...(await update(() => {})) }
  } catch (e: any) {
    throw createError({
      statusCode: e?.statusCode === 409 ? 409 : 502,
      statusMessage: e?.message || 'update failed',
      data: { steps: e?.steps },
    })
  }
}
