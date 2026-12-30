/**
 * Model registry and model ↔ destination compatibility rules.
 *
 * Everything that decides "can this model run there?" lives here, in pure functions: the model
 * selector, the destination selector and the configuration read the same answer, so no step
 * offers what the next one will refuse.
 */
import { apiGet } from '../../lib/api'

export interface ModelItem {
  adapter_id: string
  display_name: string
  tasks: string[]
  table_format: string | null
  hf_repo: string
  /** Name the endpoint wants to be asked for (the request's `model` field). */
  served_model_name?: string | null
  approx_size_gb: number | null
  license_note: string
  train_toolchain: string
  serve_backend: string
  maturity: 'supported' | 'experimental' | 'catalog' | 'unavailable' | string
  supports_native: boolean
  supports_two_stage: boolean
  supports_end2end: boolean
  export_ready: boolean
  local_serve_ready: boolean
  /**
   * Where this model runs *on this machine*, with the cause when it does not. It cannot be
   * deduced from the operating system: it depends on the model's architecture (an MLX port exists
   * for some, not for all).
   */
  local: {
    runnable: boolean
    runtime: string | null
    reason: string | null
    mlx_repo: string | null
    /** Published MLX variants of the same conversion (e.g. bf16, 8-bit). */
    /** `fits` = it fits in this machine's memory (the backend's estimate). */
    mlx_repo_choices?: { variant: string; repo: string; fits?: boolean }[]
    mlx_repetition_penalty?: number | null
  }
  /** Public score that orders the catalog (backend `models/benchmarks.py`): one
   *  benchmark for every model, with its provenance; `value: null` carries the reason. */
  benchmark?: PublicBenchmark
  cloud_serve_ready: boolean
  /** A rented Vast.ai GPU can serve it from its serve recipe, Modal template or not. */
  vast_serve_ready: boolean
  /** Modal template that serves this model; `null` = no recipe. */
  cloud_template: string | null
  download_only: boolean
  downloadable?: boolean
  checkpoint_detached?: boolean
  installed: boolean
  downloading: boolean
  /**
   * Estimate of the total to download, for the bar. Approximate: it is the size the adapter
   * declares, not a measurement of the remote repo.
   */
  expected_bytes: number | null
  path: string | null
  size_bytes: number
  state: string
  error: string | null
  vram_warning: string | null
  /** Why nothing on this host can run the model, wherever it is served (detected by the server). */
  host_blocker?: string | null
  /** Parses consecutive pages in one request, with cross-page context (e.g. Unlimited-OCR 2). */
  document_parsing?: boolean
  /** On dense pages it can return the text without block positions: those pages are refused. */
  may_omit_layout?: boolean
  runtime_ready?: boolean
  runtime_state?: string | null
  runtime_error?: string | null
}

export type Destination = 'local' | 'llamaindex' | 'vast' | 'runpod' | 'modal' | 'manual'

/**
 * Order of presentation and recommendation: first what costs nothing, then serverless (it turns
 * itself off), then rented GPUs, finally the existing endpoint, which presupposes someone else's
 * server.
 */
export const DESTINATIONS: readonly Destination[] = [
  'local',
  'llamaindex',
  'modal',
  'vast',
  'runpod',
  'manual',
]

export const CUSTOM_ID_PREFIX = 'custom-'

export const isCustom = (m: Pick<ModelItem, 'adapter_id'>) =>
  m.adapter_id.startsWith(CUSTOM_ID_PREFIX)

export const isDestination = (v: string | null | undefined): v is Destination =>
  v != null && (DESTINATIONS as readonly string[]).includes(v)

/**
 * The destination that corresponds to the persisted provider.
 *
 * The external gateway (OpenCode/Google) and every OpenAI-compatible endpoint are recorded as
 * `custom` — it is the schema constraint of the compute profile — but in the hub they stay
 * "Endpoint". Without this mapping the hub, reading the saved configuration again, no longer
 * recognised the chosen destination and showed "to be chosen" right after a successful save.
 */
export interface PublicBenchmark {
  benchmark: string
  metric: string
  value: number | null
  reported_by: 'leaderboard' | 'vendor' | null
  source: string | null
  note: string
}

/** Catalog order: highest public score first; models without one keep their order, last. */
export function byPublicScore(a: ModelItem, b: ModelItem): number {
  const va = a.benchmark?.value ?? null
  const vb = b.benchmark?.value ?? null
  if (va == null && vb == null) return 0
  if (va == null) return 1
  if (vb == null) return -1
  return vb - va
}

export function destinationForProvider(provider: string | null | undefined): Destination | null {
  if (!provider) return null
  if (provider === 'custom') return 'manual'
  return isDestination(provider) ? provider : null
}

export interface DestinationVerdict {
  ok: boolean
  /** i18n key of the cause when `ok` is false. */
  reasonKey?: string
  /** A custom checkpoint is not deployed: it is published. */
  publish?: boolean
}

/**
 * Can `model` run on `dest`? It mirrors the rules the providers' panels really apply: a Modal
 * recipe exists only for the models with `cloud_template`, while Vast runs the serving recipe
 * (`vast_serve_ready`); a custom checkpoint is published on Vast or Modal but has no RunPod way;
 * local is the backend's verdict for *this* machine.
 */
export function destinationVerdict(model: ModelItem, dest: Destination): DestinationVerdict {
  // A model the Tabularium host itself cannot run fits no destination: a remote
  // GPU would not help (e.g. a pipeline that runs PaddlePaddle on this server).
  if (model.host_blocker)
    return { ok: false, reasonKey: `modelsHub.why.host.${model.host_blocker}` }
  switch (dest) {
    case 'local':
      return model.local?.runnable
        ? { ok: true }
        : {
            ok: false,
            reasonKey: `localCompute.reason.${model.local?.reason ?? 'no_local_runtime'}`,
          }
    case 'llamaindex':
      return model.serve_backend === 'llamaindex-api'
        ? { ok: true }
        : { ok: false, reasonKey: 'modelsHub.why.notLlamaIndexModel' }
    case 'vast':
      if (isCustom(model)) return { ok: true, publish: !model.cloud_serve_ready }
      return model.vast_serve_ready
        ? { ok: true }
        : { ok: false, reasonKey: 'modelsHub.why.noCloudRecipe' }
    case 'modal':
      if (isCustom(model)) return { ok: true, publish: true }
      return model.cloud_template
        ? { ok: true }
        : { ok: false, reasonKey: 'modelsHub.why.noModalTemplate' }
    case 'runpod':
      if (isCustom(model)) return { ok: false, reasonKey: 'modelsHub.why.customNoRunpod' }
      return model.cloud_serve_ready
        ? { ok: true }
        : { ok: false, reasonKey: 'modelsHub.why.noCloudRecipe' }
    case 'manual':
      // An external endpoint serves any model, but without a parsing path recognition could not
      // read its output. A gateway with a protocol of its own (Google `generateContent` through
      // OpenCode) has its parser in the adapter and at least the verified text/table prompts.
      if (model.serve_backend === 'llamaindex-api') {
        return { ok: false, reasonKey: 'modelsHub.why.useLlamaIndexDestination' }
      }
      if (model.serve_backend === 'opencode-gateway') return { ok: true }
      return model.supports_native
        ? { ok: true }
        : { ok: false, reasonKey: 'modelsHub.why.noParser' }
  }
}

/** The first practicable destination in the order of `DESTINATIONS`. */
/** The destinations that can host the model first, the others (greyed, with their reason) after. */
export function orderedDestinations(model: ModelItem): Destination[] {
  const ok = DESTINATIONS.filter((d) => destinationVerdict(model, d).ok)
  return [...ok, ...DESTINATIONS.filter((d) => !ok.includes(d))]
}

export function recommendedDestination(model: ModelItem): Destination | null {
  return DESTINATIONS.find((d) => destinationVerdict(model, d).ok) ?? null
}

/**
 * A model can be chosen only when at least one destination accepts it: otherwise the second step
 * would be a dead end.
 */
export function isSelectable(model: ModelItem): boolean {
  return recommendedDestination(model) !== null
}

export type StepId = 'model' | 'destination' | 'configure'

/**
 * The step shown: the one asked for, but never one whose prerequisites are missing (a shared URL
 * or a removed model must not open a configuration without a model).
 */
export function resolveStep(
  requested: StepId | null,
  model: ModelItem | null,
  dest: Destination | null,
): StepId {
  if (!model) return 'model'
  const destOk = dest != null && destinationVerdict(model, dest).ok
  if (requested === 'model') return 'model'
  if (requested === 'destination' || !destOk) return 'destination'
  return 'configure'
}

// --- Registry cache ----------------------------------------------------------

// The catalog changes only after an explicit action of the user (installation, deploy or
// removal); five minutes cover a work session without making those changes invisible, because
// mutations force the reload.
const MODEL_REGISTRY_CACHE_TTL_MS = 5 * 60_000
// v2 invalidates the pre-registry TeleOCR cache: the list of adapters the backend serves can
// change with an app update without user mutations.
const MODEL_REGISTRY_STORAGE_KEY = 'tabularium.models.registry.v2'
let modelRegistryCache: { items: ModelItem[]; loadedAt: number } | null = null
let modelRegistryRequest: Promise<ModelItem[]> | null = null

export function readStoredModelRegistry(): ModelItem[] {
  try {
    const raw = localStorage.getItem(MODEL_REGISTRY_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as { items?: ModelItem[]; loadedAt?: number }
    if (!Array.isArray(parsed.items)) return []
    if (modelRegistryCache === null) {
      modelRegistryCache = { items: parsed.items, loadedAt: Number(parsed.loadedAt) || 0 }
    }
    return parsed.items
  } catch {
    return []
  }
}

function storeModelRegistry(items: ModelItem[]) {
  try {
    localStorage.setItem(
      MODEL_REGISTRY_STORAGE_KEY,
      JSON.stringify({ items, loadedAt: Date.now() }),
    )
  } catch {
    /* storage not available: the in-memory registry is still enough */
  }
}

export async function fetchModelRegistry(force = false): Promise<ModelItem[]> {
  if (
    !force &&
    modelRegistryCache &&
    Date.now() - modelRegistryCache.loadedAt < MODEL_REGISTRY_CACHE_TTL_MS
  ) {
    return modelRegistryCache.items
  }
  if (!modelRegistryRequest) {
    modelRegistryRequest = apiGet<{ items: ModelItem[] }>('/models')
      .then((res) => {
        modelRegistryCache = { items: res.items, loadedAt: Date.now() }
        storeModelRegistry(res.items)
        return res.items
      })
      .finally(() => {
        modelRegistryRequest = null
      })
  }
  return modelRegistryRequest
}

// --- Formati -----------------------------------------------------------------

export function fmtBytes(n: number): string {
  if (n <= 0) return '0 B'
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(0)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
}

/** Durata leggibile: `45 s`, `2 min 14 s`, `1 h 07 min`. */
export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`
}
