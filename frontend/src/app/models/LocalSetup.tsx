/**
 * Step 3 of the Models hub, local destination: a checklist.
 *
 * Three entries in order — weights, server, check — each with its written state and a single
 * gesture. An entry does not activate until the previous one is satisfied, so the page always
 * says what the next thing to do is instead of offering seven equivalent buttons.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../../i18n'
import { apiDelete, apiGet, apiPost, apiPut } from '../../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../lib/queries'
import type { InferenceConfig } from '../../lib/types'
import { localRuntimeLabel } from '../../lib/vocab'
import { useCanAdminister } from '../auth'
import { IconWarn } from '../icons'
import { syncInferenceFromBackend } from '../inference'
import { ErrorNotice, Loading, Module, Notice, Progress } from '../ui'
import { ChecklistItem, type ChecklistState } from './Checklist'
import { fmtBytes, fmtDuration, type ModelItem } from './registry'

/**
 * State of the local server. Two distinct truths, and the distinction matters: `running` = the
 * process is alive, `ready` = the endpoint really answers. Between the two pass the minutes in
 * which vLLM loads the weights.
 */
interface ServeStatus {
  running: boolean
  starting?: boolean
  ready?: boolean
  adapter_id: string | null
  port: number | null
  pid: number | null
  error: string | null
  phase?: string | null
  elapsed_s?: number | null
  log_tail?: string
}

interface HuggingFaceAuthState {
  state: 'disconnected' | 'awaiting_authorization' | 'connected' | 'error' | string
  verification_uri_complete?: string | null
  user_code?: string | null
  username?: string | null
  error?: string | null
}

/** i18n key of the phase label: no raw enum on the screen. */
const SERVE_PHASE_KEY: Record<string, string> = {
  preparing: 'cloud.models.servePhasePreparing',
  preparing_repo: 'cloud.models.servePhasePreparingRepo',
  preparing_runtime: 'cloud.models.servePhasePreparingRuntime',
  preparing_draft: 'cloud.models.servePhasePreparingDraft',
  preparing_image: 'cloud.models.servePhasePreparingImage',
  launching: 'cloud.models.servePhaseLaunching',
  loading: 'cloud.models.servePhaseLoading',
  ready: 'cloud.models.servePhaseReady',
  failed: 'cloud.models.servePhaseFailed',
}

/**
 * Tail of the log that stays glued to the last line: during a long wait the live line is the last
 * one, and having to chase it by hand is a small cruelty.
 */
function LogTail({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => {
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
  }, [text])
  return (
    <pre
      ref={ref}
      className="mono mt-1 max-h-40 overflow-auto whitespace-pre-wrap border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[11px] leading-relaxed"
    >
      {text}
    </pre>
  )
}

interface LocalSetupProps {
  model: ModelItem
  /** Read the registry again (download, deletion) forcing the cache. */
  onChanged: () => Promise<void>
}

const EMPTY_SERVE: ServeStatus = {
  running: false,
  adapter_id: null,
  port: null,
  pid: null,
  error: null,
}
const EMPTY_HF: HuggingFaceAuthState = { state: 'disconnected' }

export function LocalSetup({ model, onChanged }: LocalSetupProps) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [port, setPort] = useState('8889')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<unknown>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [rate, setRate] = useState<number | null>(null)
  const firstSample = useRef<{ t: number; bytes: number } | null>(null)
  const [registryPollStart] = useState(() => Date.now())

  const isAdmin = useCanAdminister()
  const mlx = model.local.runtime === 'mlx-vlm'
  // Published MLX variants (e.g. bf16 vs 8-bit): the choice is the effective variant, the one the
  // server loads.
  const variants = model.local.mlx_repo_choices ?? []
  // A fine-tuned checkpoint is a folder on this machine: nothing to download.
  const localCheckpoint = model.local.mlx_repo?.startsWith('/') ? model.local.mlx_repo : null
  const serverBody = localCheckpoint
    ? 'serverBodyLocal'
    : model.local.runtime === 'mlx-vlm'
      ? 'serverBodyMlx'
      : model.local.runtime === 'onnxruntime'
        ? 'serverBodyOnnx'
        : 'serverBodyVllm'
  const [variant, setVariant] = useState(model.local.mlx_repo ?? '')
  useEffect(() => {
    setVariant(model.local.mlx_repo ?? '')
  }, [model.local.mlx_repo])

  const serveQuery = useQuery({
    queryKey: queryKeys.serveStatus(model.adapter_id),
    queryFn: async ({ signal }) => {
      const status = await apiGet<ServeStatus>('/models/serve/status', { signal })
      // The endpoint check also validates the served model. A stale startup
      // phase must not override a verified endpoint on the same local port.
      if (
        status.adapter_id === model.adapter_id &&
        status.running &&
        !status.ready &&
        status.port
      ) {
        try {
          const endpoint = await apiGet<InferenceConfig>('/system/inference', { signal })
          const url = new URL(endpoint.url)
          const sameEndpoint =
            ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
            Number(url.port) === status.port &&
            url.pathname.replace(/\/$/, '') === '/v1'
          if (
            sameEndpoint &&
            endpoint.adapter_id === status.adapter_id &&
            !endpoint.is_cloud &&
            endpoint.enabled &&
            endpoint.available
          ) {
            return { ...status, ready: true, starting: false, phase: 'ready' }
          }
        } catch (e) {
          if (signal.aborted || (e instanceof Error && e.name === 'AbortError')) throw e
          /* Keep the process status if endpoint verification fails. */
        }
      }
      return status
    },
    // Only poll every 3s while a local server is actively starting/loading; stop rapid polling when idle or ready.
    refetchInterval: (q) => {
      const s = q.state.data
      if (!s) return false
      return (s.starting || (s.running && !s.ready)) && s.phase !== 'failed' ? 3000 : false
    },
    ...POLLING_QUERY_DEFAULTS,
  })
  const serve = serveQuery.data ?? EMPTY_SERVE
  const serveLoaded = serveQuery.data !== undefined
  const serveLoading = serveQuery.isPending
  const serveRetrying = serveQuery.isFetching
  const serveLoadError = serveQuery.error ?? null
  const loadServe = async (_manual?: boolean) => {
    await serveQuery.refetch()
  }

  const hfQuery = useQuery({
    queryKey: queryKeys.hfAuth,
    queryFn: async ({ signal }) => {
      try {
        return await apiGet<HuggingFaceAuthState>('/models/huggingface/auth', { signal })
      } catch (e) {
        if (signal.aborted || (e instanceof Error && e.name === 'AbortError')) throw e
        /* Hub authentication is an accessory */
        return EMPTY_HF
      }
    },
    refetchInterval: (q) => (q.state.data?.state === 'awaiting_authorization' ? 3000 : false),
    ...POLLING_QUERY_DEFAULTS,
  })
  const hf = hfQuery.data ?? EMPTY_HF

  // During the download the registry is read again every 2 s; the speed is the average since the
  // first sample, not the last jump.
  const runtimeInstalling = model.runtime_state === 'installing'
  const registryActive = Boolean(model.downloading || runtimeInstalling)
  useEffect(() => {
    if (!registryActive) {
      firstSample.current = null
      setRate(null)
    }
  }, [registryActive])

  useQuery({
    queryKey: queryKeys.modelRegistryPoll(model.adapter_id),
    enabled: registryActive,
    queryFn: async () => {
      await onChanged()
      return Date.now()
    },
    initialData: 0,
    initialDataUpdatedAt: registryPollStart,
    refetchInterval: registryActive ? 2000 : false,
    ...POLLING_QUERY_DEFAULTS,
    staleTime: 2000,
  })

  useEffect(() => {
    if (!model.downloading) return
    const now = Date.now()
    const first = firstSample.current
    if (!first || model.size_bytes < first.bytes) {
      firstSample.current = { t: now, bytes: model.size_bytes }
      setRate(null)
      return
    }
    const seconds = (now - first.t) / 1000
    if (seconds >= 3) setRate((model.size_bytes - first.bytes) / seconds)
  }, [model.downloading, model.size_bytes])

  const thisServing = serve.adapter_id === model.adapter_id
  const ready = thisServing && !!serve.ready
  const starting =
    thisServing && !ready && (!!serve.starting || serve.running) && serve.phase !== 'failed'
  const failed = thisServing && serve.phase === 'failed'
  const otherServing = !thisServing && serve.adapter_id && (serve.running || serve.starting)

  // When the server becomes ready the backend has already written the active profile
  // (`serve/start`): the global indicator is realigned.
  const wasReady = useRef(false)
  useEffect(() => {
    if (ready && !wasReady.current) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.inference })
      void syncInferenceFromBackend().catch(() => {})
    }
    wasReady.current = ready
  }, [ready, queryClient])

  const weightsReady = mlx || model.installed
  const weightsState: ChecklistState = weightsReady
    ? 'done'
    : model.state === 'failed'
      ? 'failed'
      : 'active'
  const serverState: ChecklistState = !weightsReady
    ? 'waiting'
    : ready
      ? 'done'
      : failed
        ? 'failed'
        : 'active'
  const verifyState: ChecklistState = ready ? 'done' : 'waiting'

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setNotice(null)
    setActionError(null)
    try {
      await fn()
    } catch (e) {
      setActionError(e)
    } finally {
      setBusy(false)
    }
  }

  const download = () =>
    run(async () => {
      await apiPost(`/models/${model.adapter_id}/download`, {})
      await onChanged()
    })

  const cancelDownload = () =>
    run(async () => {
      await apiPost(`/models/${model.adapter_id}/download/cancel`, {})
      await onChanged()
    })

  const deleteWeights = () => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      setTimeout(() => setConfirmDelete(false), 5000)
      return
    }
    setConfirmDelete(false)
    void run(async () => {
      await apiDelete(`/models/${model.adapter_id}`)
      await onChanged()
    })
  }

  const start = () => {
    const parsed = Number(port)
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      setActionError(null)
      setNotice(t('cloud.models.invalidPort'))
      return
    }
    void run(async () => {
      const next = await apiPost<ServeStatus>(`/models/${model.adapter_id}/serve/start`, {
        port: parsed,
      })
      queryClient.setQueryData(queryKeys.serveStatus(model.adapter_id), next)
      await queryClient.invalidateQueries({ queryKey: queryKeys.serveStatus(model.adapter_id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.inference })
    })
  }

  const stop = () =>
    run(async () => {
      await apiPost('/models/serve/stop', {})
      await queryClient.invalidateQueries({ queryKey: queryKeys.serveStatus(model.adapter_id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.inference })
    })

  const changeVariant = (repo: string) =>
    run(async () => {
      // The PUT replaces the whole block of overrides: it is read again and merged, so changing
      // variant does not erase the model's other settings. `onChanged` reads the registry again
      // and realigns the selection.
      const current = await apiGet<{ overrides: Record<string, Record<string, unknown>> }>(
        `/system/model-settings/${model.adapter_id}`,
      )
      await apiPut(`/system/model-settings/${model.adapter_id}`, {
        ...current.overrides,
        mlx: { ...(current.overrides.mlx ?? {}), repo },
      })
      await onChanged()
    })

  const connectHf = async () => {
    // The popup must be reserved synchronously from the click, or the browser blocks the OAuth
    // tab opened after the request.
    const popup = window.open('', '_blank', 'noopener,noreferrer')
    setActionError(null)
    try {
      const next = await apiPost<HuggingFaceAuthState>('/models/huggingface/auth/start', {})
      queryClient.setQueryData(queryKeys.hfAuth, next)
      if (next.verification_uri_complete) {
        if (popup) popup.location.href = next.verification_uri_complete
        else window.open(next.verification_uri_complete, '_blank', 'noopener,noreferrer')
      } else popup?.close()
    } catch (e) {
      popup?.close()
      setActionError(e)
    }
  }

  const expected =
    model.expected_bytes ?? (model.approx_size_gb ? model.approx_size_gb * 1024 ** 3 : null)
  // Never 100% until the registry declares it installed.
  const pct = expected ? Math.min(99, (model.size_bytes / expected) * 100) : undefined
  const eta = rate && rate > 0 && expected ? Math.max(0, expected - model.size_bytes) / rate : null

  const hfLine = (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
      <span>
        {hf.state === 'connected'
          ? t('cloud.models.hfConnected', { username: hf.username || '' })
          : hf.state === 'awaiting_authorization'
            ? t('cloud.models.hfAwaiting', { code: hf.user_code || '' })
            : t('cloud.models.hfNotConnected')}
      </span>
      {hf.state === 'awaiting_authorization' && hf.verification_uri_complete && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={() =>
            window.open(hf.verification_uri_complete!, '_blank', 'noopener,noreferrer')
          }
        >
          {t('cloud.models.hfOpenLogin')}
        </button>
      )}
      {hf.state !== 'connected' && hf.state !== 'awaiting_authorization' && (
        <button type="button" className="btn btn-sm" onClick={() => void connectHf()}>
          {t('cloud.models.hfConnect')}
        </button>
      )}
      {hf.error && <span className="text-[color:var(--color-sig-text)]">{hf.error}</span>}
    </div>
  )

  if (!serveLoaded)
    return (
      <Module tab={t('modelsHub.local.serverTitle')} quiet>
        {serveLoadError ? (
          <ErrorNotice
            error={serveLoadError}
            onRetry={() => void loadServe(true)}
            retrying={serveRetrying}
          />
        ) : serveLoading ? (
          <Loading label={t('common.loading')} />
        ) : null}
      </Module>
    )

  return (
    <Module
      tab={`3 · ${t('modelsHub.step.configure')}`}
      aux={
        <span className="text-[11px] font-semibold">
          {model.display_name} · {t('recognition.provider.local')} ·{' '}
          {localRuntimeLabel(model.local.runtime)}
        </span>
      }
    >
      {actionError != null && (
        <ErrorNotice error={actionError} onDismiss={() => setActionError(null)} />
      )}
      {notice && <Notice tone="warn">{notice}</Notice>}
      {model.vram_warning && (
        <p className="mb-2 flex items-start gap-1 text-[11px] text-[color:var(--color-warn)]">
          <IconWarn size={12} />
          <span>{model.vram_warning}</span>
        </p>
      )}

      <ol>
        {/* 1 — Pesi */}
        <ChecklistItem
          n={1}
          title={t('modelsHub.local.weightsTitle')}
          state={weightsState}
          stateLabel={
            mlx
              ? t('modelsHub.local.weightsAuto')
              : model.installed
                ? t('cloud.models.installed', { size: fmtBytes(model.size_bytes) })
                : model.downloading
                  ? t('cloud.models.downloading', { size: fmtBytes(model.size_bytes) })
                  : model.state === 'failed'
                    ? t('cloud.models.failed')
                    : t('cloud.models.notInstalled')
          }
        >
          {mlx ? (
            <div>
              <p className="[overflow-wrap:anywhere]">
                {localCheckpoint
                  ? t('modelsHub.local.weightsLocalBody', { path: localCheckpoint })
                  : t('modelsHub.local.weightsMlxBody', {
                      repo: model.local.mlx_repo ?? model.hf_repo,
                    })}
              </p>
              {variants.length > 0 && (
                <label className="mt-2 block max-w-md">
                  <span className="lbl">{t('settings.mlxField.repo')}</span>
                  <select
                    className="fld mt-1 w-full"
                    value={variant}
                    disabled={!isAdmin || busy || ready || starting}
                    onChange={(event) => {
                      const next = event.target.value
                      if (next && next !== variant) void changeVariant(next)
                    }}
                  >
                    {variants.map((choice) => (
                      <option
                        key={choice.repo}
                        value={choice.repo}
                        disabled={choice.fits === false}
                      >
                        {choice.variant} · {choice.repo}
                        {choice.fits === false ? ` — ${t('modelsHub.variantTooBig')}` : ''}
                      </option>
                    ))}
                  </select>
                  <span className="mt-1 block text-[10px] text-[color:var(--color-ink-3)]">
                    {t('settings.mlxRepoHint')}
                  </span>
                </label>
              )}
            </div>
          ) : model.installed ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="mono text-[11px]">{model.path ?? model.hf_repo}</span>
              <button
                type="button"
                className={`btn btn-sm ${confirmDelete ? 'text-[color:var(--color-sig-text)]' : ''}`}
                disabled={busy || starting || ready}
                onClick={deleteWeights}
              >
                {confirmDelete
                  ? t('cloud.models.confirmDelete')
                  : t('modelsHub.local.deleteWeights')}
              </button>
            </div>
          ) : model.downloading ? (
            <div>
              <Progress
                value={pct}
                indeterminate={pct == null}
                label={t('cloud.models.downloadProgressAria', { name: model.display_name })}
              />
              <div className="mt-1 flex flex-wrap items-baseline gap-x-3 text-[11px]">
                <span className="mono">
                  {expected
                    ? t('cloud.models.downloadedOf', {
                        done: fmtBytes(model.size_bytes),
                        total: fmtBytes(expected),
                      })
                    : t('cloud.models.downloadedSoFar', { done: fmtBytes(model.size_bytes) })}
                </span>
                {pct != null && <span className="mono">{Math.round(pct)}%</span>}
                {rate != null && (
                  <span className="mono">
                    {t('cloud.models.downloadRate', { rate: fmtBytes(rate) })}
                  </span>
                )}
                <span>
                  {eta != null
                    ? t('cloud.models.downloadEta', { time: fmtDuration(eta) })
                    : t('cloud.models.downloadEtaUnknown')}
                </span>
                <button
                  type="button"
                  className="btn btn-sm ml-auto"
                  disabled={busy}
                  onClick={() => void cancelDownload()}
                >
                  {t('cloud.models.cancel')}
                </button>
              </div>
            </div>
          ) : (
            <div>
              {/* A model without a repository is installed from a folder on the server. */}
              <p>
                {model.hf_repo
                  ? t('modelsHub.local.weightsVllmBody', {
                      repo: model.hf_repo,
                      size: model.approx_size_gb != null ? `~${model.approx_size_gb} GB` : '—',
                    })
                  : t('modelsHub.local.weightsImportBody', { adapter: model.adapter_id })}
              </p>
              {model.checkpoint_detached && (
                <p className="mt-1 text-[color:var(--color-warn)]">
                  {t('cloud.models.checkpointDetached')}
                </p>
              )}
              {model.downloadable !== false && (
                <button
                  type="button"
                  className="btn btn-primary mt-2"
                  disabled={busy}
                  onClick={() => void download()}
                >
                  {busy ? t('cloud.models.downloadStarting') : t('modelsHub.local.downloadCta')}
                </button>
              )}
            </div>
          )}
          {model.error && (
            <p className="mt-1 text-[11px] text-[color:var(--color-sig-text)]">{model.error}</p>
          )}
          {model.adapter_id === 'paddleocr-vl' &&
            model.runtime_state &&
            model.runtime_state !== 'ready' && (
              <p className="mt-1 text-[11px]">
                {t('cloud.models.paddleRuntime', { state: model.runtime_state })}
              </p>
            )}
          {model.runtime_error && (
            <p className="mt-1 text-[11px] text-[color:var(--color-sig-text)]">
              {model.runtime_error}
            </p>
          )}
          {/* The Hub account is not a prerequisite: it removes the limits of anonymous downloads
              and opens the repos whose licence must be accepted. */}
          {(!weightsReady || mlx) && !localCheckpoint ? hfLine : null}
        </ChecklistItem>

        {/* 2 — Server */}
        <ChecklistItem
          n={2}
          title={t('modelsHub.local.serverTitle')}
          state={serverState}
          stateLabel={
            ready
              ? t('cloud.models.serving', { port: String(serve.port) })
              : starting
                ? t(
                    SERVE_PHASE_KEY[serve.phase ?? 'preparing'] ??
                      'cloud.models.servePhasePreparing',
                  )
                : failed
                  ? t('cloud.models.servePhaseFailed')
                  : weightsReady
                    ? t('modelsHub.local.serverStopped')
                    : t('modelsHub.local.waitingWeights')
          }
        >
          {otherServing && (
            <p className="mb-2 text-[color:var(--color-warn)]">
              {t('modelsHub.local.otherServing', { model: serve.adapter_id ?? '' })}
            </p>
          )}
          {ready || starting ? (
            <div>
              {starting && (
                <Progress
                  indeterminate
                  label={t('cloud.models.serveProgressAria', { name: model.display_name })}
                />
              )}
              <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px]">
                <span className="mono">http://127.0.0.1:{serve.port ?? port}/v1</span>
                {serve.elapsed_s != null && starting && (
                  <span className="mono text-[color:var(--color-ink-3)]">
                    {t('cloud.models.serveElapsed', { time: fmtDuration(serve.elapsed_s) })}
                  </span>
                )}
                <button
                  type="button"
                  className="btn btn-sm ml-auto"
                  disabled={busy}
                  onClick={() => void stop()}
                >
                  {t('cloud.models.serveStop')}
                </button>
              </div>
              {starting && (
                <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
                  {t('cloud.models.serveProgressHint')}
                </p>
              )}
            </div>
          ) : (
            <div>
              <p>{t(`modelsHub.local.${serverBody}`)}</p>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <label className="block">
                  <span className="lbl">{t('cloud.models.servePort')}</span>
                  <input
                    className="fld fld-mono w-24"
                    type="number"
                    min={1024}
                    max={65535}
                    value={port}
                    disabled={!weightsReady}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!weightsReady || busy || !model.local_serve_ready}
                  onClick={() => void start()}
                >
                  {busy
                    ? t('cloud.models.serveStarting')
                    : failed
                      ? t('modelsHub.local.retry')
                      : t('modelsHub.local.startCta')}
                </button>
              </div>
            </div>
          )}
          {thisServing && serve.error && (
            <p className="mt-1 text-[11px] text-[color:var(--color-sig-text)]">{serve.error}</p>
          )}
          {thisServing && serve.log_tail && (
            <details className="mt-1.5">
              <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
                {t('cloud.models.serveLog')}
              </summary>
              <LogTail text={serve.log_tail} />
            </details>
          )}
        </ChecklistItem>

        {/* 3 — Verifica */}
        <ChecklistItem
          n={3}
          title={t('modelsHub.local.readyTitle')}
          state={verifyState}
          stateLabel={ready ? t('recognition.modelReady') : t('modelsHub.local.notYet')}
        >
          {ready ? (
            <div className="flex flex-wrap items-center gap-2">
              <span>{t('modelsHub.local.readyBody', { model: model.display_name })}</span>
              <Link to="/playground" className="btn no-underline">
                {t('modelsHub.tryPlayground')}
              </Link>
            </div>
          ) : (
            <p>{t('modelsHub.local.readyPending')}</p>
          )}
        </ChecklistItem>
      </ol>
    </Module>
  )
}
