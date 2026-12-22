import type { RentedInstance } from '../types'

/**
 * SSH endpoint to act on: the user's override wins over the API's.
 *
 * It serves the case in which Vast.ai publishes only the `ssh*.vast.ai` forwarder (which may
 * refuse the key) and keeps `public_ipaddr` at `null`: the direct address then exists only in the
 * provider's console. The override holds in full or not at all — the host of one way and the port
 * of the other describe no real destination.
 */
export function resolveSshEndpoint(
  inst: Pick<RentedInstance, 'ssh_host' | 'ssh_port'>,
  overrideHost: string,
  overridePort: string,
): { host: string; port: number } | null {
  const host = overrideHost.trim()
  const port = parseInt(overridePort.trim(), 10)
  if (host && Number.isFinite(port) && port > 0 && port < 65536) return { host, port }
  if (inst.ssh_host && inst.ssh_port) return { host: inst.ssh_host, port: inst.ssh_port }
  return null
}
