/**
 * Vast.ai preparation in progress, surviving a reload.
 *
 * The setup script runs on the GPU and does not stop when the page is closed: without this
 * reminder the UI, once reopened, no longer knew what it was following and showed "not prepared"
 * while the server was being installed. It contains no secrets: only which instance, which SSH
 * endpoint and which served name to wait for.
 */
const VAST_JOB_KEY = 'tabularium.vast.job'

export interface VastJob {
  instanceId: string
  host: string
  port: number
  servedName: string
  adapterId: string
}

export function readVastJob(): VastJob | null {
  try {
    const raw = localStorage.getItem(VAST_JOB_KEY)
    if (!raw) return null
    const job = JSON.parse(raw) as Partial<VastJob>
    if (!job.host || !job.port || !job.instanceId) return null
    return {
      instanceId: String(job.instanceId),
      host: String(job.host),
      port: Number(job.port),
      servedName: String(job.servedName || ''),
      adapterId: String(job.adapterId || ''),
    }
  } catch {
    return null
  }
}

export function writeVastJob(job: VastJob | null) {
  try {
    if (job) localStorage.setItem(VAST_JOB_KEY, JSON.stringify(job))
    else localStorage.removeItem(VAST_JOB_KEY)
  } catch {
    /* storage not available: resuming after a refresh goes through the log probe */
  }
}
