import { failureWhy } from './alert-why-core'
import { getConfig } from './config'
import { getDockerFor } from './docker'
import { getHosts } from './hosts'
import { outsideText } from './outside-text-core'
import { splitServiceId } from './service-id'
import { lastLogLines } from './update-guard'

// an alert is worth more on time than complete
const TIMEOUT_MS = 5_000

/**
 * What Docker knows about a failure, plus the app's own output if that setting
 * is on (it leaves for the alert channels, so it is off by default). Best-effort:
 * the alert goes out without it when Docker doesn't answer.
 */
export async function alertReason(id: string, kind: 'down' | 'unhealthy'): Promise<{ why?: string; log?: string }> {
  const { hostId, containerId } = splitServiceId(id)
  const host = getHosts().find((h) => h.id === hostId)
  if (!host) return {}
  try {
    const docker = getDockerFor(host)
    const info: any = await (docker.getContainer(containerId).inspect as any)({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) })
    const why = failureWhy(info.State ?? {}, kind)
    const cfg = getConfig()
    if (!cfg.alertLogs || !cfg.logsEnabled) return { why }
    const output: string = kind === 'unhealthy' ? (info.State?.Health?.Log?.at(-1)?.Output ?? '') : ''
    const check = output.length >= 4000 ? output.replace(/\S+$/, '') : output // Docker cuts it at 4096, maybe in a token
    const log = outsideText([...(await lastLogLines(docker, containerId, { timeoutMs: TIMEOUT_MS, full: true })), ...(check.trim() ? ['Health check output:', check] : [])])
    return { why, ...(log ? { log } : {}) }
  } catch {
    return {}
  }
}
