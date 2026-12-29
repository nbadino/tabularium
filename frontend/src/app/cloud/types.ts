/** A rented instance (Vast.ai or RunPod): the same shape for both providers. */
export interface RentedInstance {
  id: number | string
  status: string
  gpu_name: string | null
  num_gpus: number
  dph_total: number | null
  ssh_host: string | null
  ssh_port: number | null
  // Vast.ai publishes two different ways to the same instance: the machine's IP ("Direct SSH
  // Connect") and the ssh*.vast.ai forwarder. The backend keeps them separate because they cannot
  // be combined and do not fail in the same way.
  ssh_direct_host?: string | null
  ssh_direct_port?: number | null
  ssh_proxy_host?: string | null
  ssh_proxy_port?: number | null
  ssh_via?: 'direct' | 'proxy' | 'unknown'
  is_running: boolean
  /** Vast.ai reports a container error: the instance will never start, and it is billed. */
  start_failed?: boolean
  status_message?: string
  label: string
  cost_estimate?: { estimated_usd: number; hours: number; hourly_rate: number }
}
