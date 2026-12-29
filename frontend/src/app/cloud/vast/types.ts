/** Preflight of the Vast.ai account: validates the key and shows the credit. */
export interface VastAccount {
  id: number | null
  email: string | null
  balance: number
  balance_ok: boolean
}

/** SSH key dedicated to the cloud: the backend never exposes the private part. */
export interface VastSshKey {
  exists: boolean
  fingerprint: string
  key_type: string
  public_key: string
  key_path: string
}

export interface VastOffer {
  id: number
  gpu_name: string | null
  num_gpus: number
  /** VRAM per GPU, in MB as the provider exposes it. */
  gpu_ram: number | null
  cpu_ram?: number | null
  /** Vast encodes compute capability as 750 for sm_75. */
  compute_cap?: number | null
  dph_total: number | null
  reliability: number | null
  location: string | null
  verified?: boolean | null
  disk_space?: number | null
  inet_down?: number | null
  cuda_max_good?: number | null
  /** Host CPU architecture as Vast reports it ("amd64", "arm64"). */
  cpu_arch?: string | null
  /** Vast's `hosting_type`: 1 for a datacenter (Secure Cloud) host, 0 for community. */
  hosting_type?: number | null
  datacenter?: boolean
  /** $ for a session (`VastOffers.session_hours`), the setup's downloads included. */
  session_cost?: number | null
  /** The cheapest session on a host that meets the backend's floors. At most one, listed first. */
  recommended?: boolean
}

export interface VastOffers {
  items: VastOffer[]
  session_hours: number
  /** What the setup downloads on the instance, in GB. */
  download_gb: number
}

/**
 * Model that can be served on a rented GPU, with the official recipe that governs it
 * (`backend/app/services/serve_recipes.py`): framework, vLLM version and flags that determine the
 * accuracy. `supported: false` = it requires a dedicated Docker image, so it goes through the
 * Modal templates.
 */
export interface VastModel {
  adapter_id: string
  hf_repo: string
  served_model_name: string
  runtime: string
  supported: boolean
  /**
   * The architecture lives in a dedicated image: the instance must be rented with it, which makes
   * the choice of the model a step *before* the rental.
   */
  needs_own_image: boolean
  docker_image: string
  /** Free space to have in the container before provisioning. */
  min_free_disk_gb: number
  /** Minimum free VRAM recommended by the model's preset. */
  min_free_vram_gb: number
  min_free_ram_gb?: number
  min_compute_capability?: number
  min_cuda_driver?: number
  /** False when a rented GPU was measured slower than a CPU for this model. */
  gpu_helps?: boolean
}

export interface TunnelState {
  running: boolean
  host?: string | null
  port?: number | null
  local_port?: number
  native_local_port?: number | null
  pid?: number | null
  error?: string | null
}

/** What the backend reads from the setup log on the rented machine. */
export interface VastSetupLog {
  lines: string[]
  ready: boolean
  phase: string
  failed: boolean
  error: string
  present: boolean
  /** Minutes without use after which the instance pauses itself; null when it does not. */
  idle_stop_minutes?: number | null
  /** Model the log is about: there is one log per instance, not per model. */
  adapter_id?: string
}
