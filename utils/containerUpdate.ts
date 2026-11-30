export interface UpdateStep { step: string; ok: boolean; detail?: string }
export interface UpdateOutcome {
  /** unknown: the connection dropped; the update keeps running on the server */
  state: 'ok' | 'failed' | 'unknown'
  steps: UpdateStep[]
  newId?: string
  error: string
}

export const UPDATE_LOST = 'Lost the connection. The update may still be running: reload to check.'

/**
 * Update a container (or switch its version) and follow it to the end. It runs
 * as an operation because the health check after it can take ten minutes, which
 * a reverse proxy rarely allows a plain request. Never throws.
 */
export async function runContainerUpdate(
  path: '/api/updates/apply' | '/api/updates/switch',
  body: Record<string, unknown>,
  onLine: (line: string) => void = () => {},
): Promise<UpdateOutcome> {
  let opId: string
  try {
    opId = (await $fetch<{ opId: string }>(path, { method: 'POST', body: { ...body, background: true } })).opId
  } catch (e: any) {
    return { state: 'failed', steps: e?.data?.data?.steps ?? [], error: errMsg(e, 'update failed') }
  }
  return new Promise((resolve) => {
    const es = new EventSource(`/api/ops/${opId}`)
    es.onmessage = (e) => {
      const msg = JSON.parse(e.data)
      if (msg.line) onLine(msg.line)
      if (!msg.done) return
      es.close()
      const r = msg.result ?? {}
      resolve({ state: msg.ok ? 'ok' : 'failed', steps: r.steps ?? [], newId: r.newId, error: r.error ?? (msg.ok ? '' : 'update failed') })
    }
    es.onerror = () => {
      es.close()
      resolve({ state: 'unknown', steps: [], error: UPDATE_LOST })
    }
  })
}
