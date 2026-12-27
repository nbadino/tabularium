/**
 * Centralised management of the inference endpoint (Local or Cloud).
 *
 * It synchronises the state between the backend (SQLite / env) and the local UI. It supports SSH
 * tunnels (Vast.ai), HTTPS proxies (RunPod), API keys and real-time latency checks.
 */
import { useSyncExternalStore } from 'react'
import { apiGet, apiPost, apiPut } from '../lib/api'
import type { InferenceConfig, InferenceTestResult } from '../lib/types'
import { DEFAULT_MODEL_ID } from '../lib/constants'

const KEY = 'tabularium.inference.preferences'

export interface InferenceCfg {
  enabled: boolean
  /** A model endpoint was chosen; false means the built-in default is untouched. */
  configured: boolean
  url: string
  model: string
  adapterId: string
  provider: string | null
  apiKey: string
  hasApiKey: boolean
  extraHeaders: Record<string, string>
  timeout: number
  maxPixels: number | null
  isCloud: boolean
  available: boolean
  latencyMs: number | null
  modelsAvailable: string[]
  error: string | null
}

const EMPTY: InferenceCfg = {
  enabled: true,
  configured: false,
  url: '',
  model: '',
  adapterId: DEFAULT_MODEL_ID,
  provider: null,
  apiKey: '',
  hasApiKey: false,
  extraHeaders: {},
  timeout: 180,
  maxPixels: null,
  isCloud: false,
  available: false,
  latencyMs: null,
  modelsAvailable: [],
  error: null,
}

/**
 * Connection presets: the labels are i18n keys (`cloud.presets.*`), translated by the UI when
 * used.
 */
export const INFERENCE_PRESETS = [
  {
    id: 'local',
    labelKey: 'cloud.presets.local',
    hintKey: 'cloud.presets.localHint',
    url: 'http://127.0.0.1:8888/v1',
    model: 'MonkeyOCRv2',
  },
  {
    id: 'vast_ssh',
    labelKey: 'cloud.presets.vastSsh',
    hintKey: 'cloud.presets.vastSshHint',
    url: 'http://127.0.0.1:8888/v1',
    model: 'MonkeyOCRv2',
  },
  {
    id: 'runpod_proxy',
    labelKey: 'cloud.presets.runpodProxy',
    hintKey: 'cloud.presets.runpodProxyHint',
    url: 'https://<POD_ID>-8888.proxy.runpod.net/v1',
    model: 'MonkeyOCRv2',
  },
  {
    id: 'vast_direct',
    labelKey: 'cloud.presets.vastDirect',
    hintKey: 'cloud.presets.vastDirectHint',
    url: 'http://<IP_PUBBLICO>:<PORTA>/v1',
    model: 'MonkeyOCRv2',
  },
  {
    id: 'modal_serverless',
    labelKey: 'cloud.presets.modalServerless',
    hintKey: 'cloud.presets.modalServerlessHint',
    url: 'https://<WORKSPACE>--tabularium-vllm-serve.modal.run/v1',
    model: 'MonkeyOCRv2',
  },
  {
    id: 'runpod_serverless',
    labelKey: 'cloud.presets.runpodServerless',
    hintKey: 'cloud.presets.runpodServerlessHint',
    url: 'https://api.runpod.ai/v2/<ENDPOINT_ID>/openai/v1',
    model: 'MonkeyOCRv2',
  },
] as const

function loadLocal(): InferenceCfg {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return EMPTY
    const parsed = JSON.parse(raw) as Partial<InferenceCfg>
    return {
      ...EMPTY,
      ...parsed,
      enabled: parsed.enabled ?? true,
      url: String(parsed.url ?? ''),
      model: String(parsed.model ?? ''),
      // The credentials are no longer persisted in the browser. They stay only in memory for the
      // current session and the backend does not return them.
      apiKey: '',
    }
  } catch {
    return EMPTY
  }
}

let current: InferenceCfg = loadLocal()
const listeners = new Set<() => void>()

function notify(): void {
  listeners.forEach((fn) => fn())
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function getInference(): InferenceCfg {
  return current
}

export function setInference(patch: Partial<InferenceCfg>): void {
  current = { ...current, ...patch }
  try {
    const { apiKey: _secret, ...safe } = current
    localStorage.setItem(KEY, JSON.stringify(safe))
  } catch {
    /* storage not available */
  }
  notify()
}

/** Load the effective configuration from the backend */
export async function syncInferenceFromBackend(signal?: AbortSignal): Promise<InferenceCfg> {
  try {
    const res = await apiGet<InferenceConfig>('/system/inference', signal ? { signal } : undefined)
    current = {
      ...current,
      enabled: res.enabled ?? true,
      configured: res.configured ?? true,
      url: res.url,
      model: res.model,
      adapterId: res.adapter_id ?? current.adapterId,
      provider: res.provider ?? null,
      hasApiKey: res.has_api_key ?? false,
      extraHeaders: res.extra_headers ?? {},
      timeout: res.timeout ?? 180,
      maxPixels: res.max_pixels ?? null,
      isCloud: res.is_cloud ?? false,
      available: res.available ?? false,
      latencyMs: res.latency_ms ?? null,
      modelsAvailable: res.models_available ?? [],
      error: res.error ?? null,
    }
    notify()
    return current
  } catch (e) {
    if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) throw e
    return current
  }
}

/** Save and apply the configuration in the backend's SQLite */
export async function saveInferenceToBackend(cfg: {
  enabled?: boolean
  url?: string
  model?: string
  apiKey?: string
  extraHeaders?: Record<string, string>
  timeout?: number
  /**
   * Which adapter interprets prompts/table format for the served endpoint (`monkeyocrv2-parsing`,
   * `paddleocr-vl`, `mineru2.5`, ...). Omitted = leaves the current adapter on the backend
   * unchanged.
   */
  adapterId?: string
  /**
   * Persisted provider: for LlamaIndex it is a first-class identity, not a generic
   * OpenAI-compatible endpoint.
   */
  provider?: string
}): Promise<InferenceCfg> {
  const payload: Record<string, unknown> = {
    enabled: cfg.enabled !== undefined ? cfg.enabled : current.enabled,
    url: (cfg.url !== undefined ? cfg.url : current.url).trim(),
    model: (cfg.model !== undefined ? cfg.model : current.model).trim() || 'MonkeyOCRv2',
    timeout: cfg.timeout ?? current.timeout ?? 180,
  }
  if (cfg.apiKey !== undefined) {
    payload.api_key = cfg.apiKey.trim()
  }
  if (cfg.extraHeaders !== undefined) {
    payload.extra_headers = cfg.extraHeaders
  }
  if (cfg.adapterId !== undefined) {
    payload.adapter_id = cfg.adapterId
  }
  if (cfg.provider !== undefined) {
    payload.provider = cfg.provider
  }

  const res = await apiPut<InferenceConfig>('/system/inference', payload)
  current = {
    ...current,
    enabled: res.enabled ?? true,
    url: res.url,
    model: res.model,
    adapterId: res.adapter_id ?? current.adapterId,
    provider: res.provider ?? null,
    apiKey: cfg.apiKey ?? current.apiKey,
    hasApiKey: res.has_api_key ?? false,
    extraHeaders: res.extra_headers ?? {},
    timeout: res.timeout ?? 180,
    maxPixels: res.max_pixels ?? null,
    isCloud: res.is_cloud ?? false,
    available: res.available ?? false,
    latencyMs: res.latency_ms ?? null,
    modelsAvailable: res.models_available ?? [],
    error: res.error ?? null,
  }
  setInference(current)
  return current
}

export async function toggleInferenceEnabled(enabled: boolean): Promise<InferenceCfg> {
  return saveInferenceToBackend({ enabled })
}

/** Run a real-time connection test against the given endpoint */
export async function testInferenceConnection(
  opts: {
    url: string
    model?: string
    apiKey?: string
    extraHeaders?: Record<string, string>
    timeout?: number
    /**
     * The endpoint's adapter: it decides the protocol of the test (OpenAI vs Google
     * `generateContent`). Omitted = the historical OpenAI test.
     */
    adapterId?: string
    provider?: string
    /** Use the key in the vault without asking the browser for a new one. */
    useSavedCredentials?: boolean
  },
  signal?: AbortSignal,
): Promise<InferenceTestResult> {
  return apiPost<InferenceTestResult>(
    '/system/inference/test',
    {
      url: opts.url.trim(),
      model: opts.model?.trim() || 'MonkeyOCRv2',
      api_key: opts.apiKey?.trim() || '',
      extra_headers: opts.extraHeaders ?? {},
      timeout: opts.timeout ?? 10,
      adapter_id: opts.adapterId,
      provider: opts.provider,
      use_saved_credentials: opts.useSavedCredentials ?? false,
    },
    signal ? { signal } : undefined,
  )
}

/** The test answers 200 even when the endpoint does not: this one throws, before anything is saved. */
export async function requireInferenceConnection(opts: Parameters<typeof testInferenceConnection>[0]): Promise<void> {
  const result = await testInferenceConnection(opts)
  if (!result.ok) throw new Error(result.error || opts.url)
}

/** Subscribes a component to the shared configuration. */
export function useInference(): InferenceCfg {
  return useSyncExternalStore(subscribe, getInference, getInference)
}
