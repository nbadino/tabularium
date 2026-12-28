import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import { useConfirm } from '../app/confirm'
import { useLiveAnnounce } from '../app/LiveAnnouncer'
import { useModelNames } from '../app/models/names'
import { PipelineStrip } from '../app/PipelineView'
import { buildPipeline, datasetUsable, usePipelineState } from '../app/pipeline'
import { ErrorNotice, Field, Module, Notice, PageHeader, Select } from '../app/ui'
import { useI18n } from '../i18n'
import { ApiError, apiGet, apiPost } from '../lib/api'
import { formatShortDate } from '../lib/dates'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type {
  AutoTrainingJob,
  GpuInfo,
  TrainConfigBody,
  TrainingPreflight,
  TrainingRun,
  TrainingRunItem,
  TrainingStatus,
} from '../lib/types'
import { runStateLabel } from '../lib/vocab'
import { BASE_CFG } from './training/presets'
import TrainingConfigForm, { effectiveExecutor } from './training/TrainingConfigForm'
import TrainingDashboard, { type GpuPoint, type PreparePoint } from './training/TrainingDashboard'
import TrainingStatusPanel from './training/TrainingStatusPanel'

const ACTIVE_AUTO_STATES = [
  'queued',
  'renting',
  'waiting_ssh',
  'provisioning',
  'starting',
  'running',
] as const
const AUTO_POLL_BACKOFF_MS = [4000, 8000, 16000, 30000] as const

function isActiveAutoState(state?: string | null): boolean {
  return Boolean(state && (ACTIVE_AUTO_STATES as readonly string[]).includes(state))
}

function autoPhaseKey(phase?: string | null): string {
  if (phase === 'ssh') return 'training.auto.phaseSsh'
  if (phase === 'env') return 'training.auto.phaseEnv'
  if (phase === 'sync') return 'training.auto.phaseSync'
  if (phase === 'train' || phase === 'training') return 'training.dashboard.phaseTrain'
  if (phase === 'prepare' || phase === 'gold_eval') return 'training.dashboard.phasePrepare'
  if (phase === 'done') return 'training.auto.phaseDone'
  return 'training.auto.phaseRent'
}

export default function TrainingPage() {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const announce = useLiveAnnounce()
  const nameOf = useModelNames()
  const [params, setParams] = useSearchParams()
  const [view, setViewState] = useState<'monitor' | 'configure'>(() =>
    params.get('view') === 'new' ? 'configure' : 'monitor',
  )
  const setView = (next: 'monitor' | 'configure') => {
    setViewState(next)
    setParams(
      (current) => {
        const updated = new URLSearchParams(current)
        if (next === 'configure') updated.set('view', 'new')
        else updated.delete('view')
        return updated
      },
      { replace: true },
    )
  }
  useEffect(() => setViewState(params.get('view') === 'new' ? 'configure' : 'monitor'), [params])
  const [projectId, setProjectId] = useState<number | ''>('')
  const [cfg, setCfg] = useState<TrainConfigBody>(BASE_CFG)
  const [status, setStatus] = useState<TrainingStatus | null>(null)
  const [runs, setRuns] = useState<TrainingRunItem[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [gpuInfo, setGpuInfo] = useState<GpuInfo[]>([])
  /** `null` until nvidia-smi has answered: "no GPU" is a verdict, not a default. */
  const [gpuChecked, setGpuChecked] = useState(false)
  const [preflight, setPreflight] = useState<TrainingPreflight | null>(null)
  const [preflightError, setPreflightError] = useState<unknown>(null)
  const [preflightLoading, setPreflightLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [stopArmed, setStopArmed] = useState(false)
  const stopArmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [cleanupArmed, setCleanupArmed] = useState(false)
  const cleanupArmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [autoJob, setAutoJob] = useState<AutoTrainingJob | null>(null)
  const [autoBusy, setAutoBusy] = useState(false)
  const [autoCancelBusy, setAutoCancelBusy] = useState(false)
  const [autoReconnecting, setAutoReconnecting] = useState(false)
  const autoRetryAttemptRef = useRef(0)
  const [autoError, setAutoError] = useState<unknown>(null)
  const [recoverBusy, setRecoverBusy] = useState(false)
  const [recoverError, setRecoverError] = useState<unknown>(null)
  const [gpuHistory, setGpuHistory] = useState<GpuPoint[]>([])
  const [prepareHistory, setPrepareHistory] = useState<PreparePoint[]>([])

  useEffect(() => {
    apiGet<{ gpus: GpuInfo[] }>('/system/gpu')
      .then((r) => setGpuInfo(r.gpus))
      .catch(() => setGpuInfo([]))
      .finally(() => setGpuChecked(true))
  }, [])

  useEffect(
    () => () => {
      if (stopArmTimer.current) clearTimeout(stopArmTimer.current)
      if (cleanupArmTimer.current) clearTimeout(cleanupArmTimer.current)
    },
    [],
  )

  // Active automatic jobs are discovered from `/training/status` (`status.auto_job`).
  // `localStorage` stays only as a secondary pointer for recently finished jobs and is cleared
  // only when the server explicitly returns HTTP 404.
  useEffect(() => {
    if (projectId === '') return
    const saved = window.localStorage.getItem(`tabularium.auto.${projectId}`)
    if (!saved) return
    let alive = true
    apiGet<AutoTrainingJob>(`/projects/${projectId}/training/auto/${saved}`)
      .then((job) => {
        if (!alive) return
        setAutoJob((prev) =>
          prev && isActiveAutoState(prev.state) && prev.id !== job.id ? prev : job,
        )
        if (isActiveAutoState(job.state)) setView('monitor')
        if (job.run_id) setSelectedRunId(job.run_id)
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 404) {
          window.localStorage.removeItem(`tabularium.auto.${projectId}`)
        }
      })
    return () => {
      alive = false
    }
  }, [projectId])

  const autoJobPollEnabled = Boolean(
    autoJob && projectId !== '' && autoJob.id && isActiveAutoState(autoJob.state),
  )

  useEffect(() => {
    if (!autoJobPollEnabled) {
      autoRetryAttemptRef.current = 0
      setAutoReconnecting(false)
    }
  }, [autoJobPollEnabled])

  const autoJobQuery = useQuery({
    queryKey: queryKeys.trainingAutoJob(projectId === '' ? -1 : projectId, autoJob?.id ?? ''),
    enabled: autoJobPollEnabled,
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        let job = await apiGet<AutoTrainingJob>(
          `/projects/${projectId}/training/auto/${autoJob!.id}`,
          { signal },
        )
        let matchedRuns: TrainingRunItem[] | null = null
        let matchedRunId: string | null = null
        if (job.state === 'starting' && !job.run_id) {
          const history = await apiGet<{ items: TrainingRunItem[] }>(
            `/projects/${projectId}/training/runs`,
            { signal },
          )
          const candidate = history.items.find(
            (item) =>
              item.adapter_id === job.adapter_id &&
              item.started_at &&
              Date.parse(item.started_at) >= Date.parse(job.created_at),
          )
          if (candidate) {
            job = { ...job, run_id: candidate.run_id, phase: 'sync' }
            matchedRuns = history.items
            matchedRunId = candidate.run_id
          }
        }
        autoRetryAttemptRef.current = 0
        return { job, matchedRuns, matchedRunId }
      } catch (e) {
        if (signal.aborted || (e instanceof Error && e.name === 'AbortError')) throw e
        if (!(e instanceof ApiError && e.status === 404)) {
          autoRetryAttemptRef.current += 1
        }
        throw e
      }
    },
    refetchInterval: (query) => {
      if (!autoJobPollEnabled) return false
      if (query.state.status === 'error') {
        const err = query.state.error
        if (err instanceof ApiError && err.status === 404) return false
        const idx = Math.min(
          Math.max(0, autoRetryAttemptRef.current - 1),
          AUTO_POLL_BACKOFF_MS.length - 1,
        )
        return AUTO_POLL_BACKOFF_MS[idx]
      }
      const nextState = query.state.data?.job.state
      if (nextState === 'failed' || nextState === 'cancelled' || nextState === 'finished') {
        return false
      }
      return 4000
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    if (!autoJobPollEnabled || projectId === '') return
    if (autoJobQuery.errorUpdatedAt > autoJobQuery.dataUpdatedAt && autoJobQuery.error) {
      const e = autoJobQuery.error
      if (e instanceof ApiError && e.status === 404) {
        window.localStorage.removeItem(`tabularium.auto.${projectId}`)
        setAutoReconnecting(false)
        setAutoError(e)
        return
      }
      setAutoReconnecting(true)
      return
    }
    const result = autoJobQuery.data
    if (!result || autoJobQuery.dataUpdatedAt === 0) return
    const { job, matchedRuns, matchedRunId } = result
    if (matchedRuns) setRuns(matchedRuns)
    if (matchedRunId) setSelectedRunId(matchedRunId)
    setAutoReconnecting(false)
    setAutoError(null)
    setAutoJob((prev) => {
      if (job.run_id && (job.run_id !== prev?.run_id || prev?.state !== job.state)) {
        setSelectedRunId(job.run_id)
        void loadRuns(projectId)
      }
      return job
    })
  }, [
    autoJobPollEnabled,
    projectId,
    autoJobQuery.data,
    autoJobQuery.dataUpdatedAt,
    autoJobQuery.error,
    autoJobQuery.errorUpdatedAt,
  ]) // eslint-disable-line react-hooks/exhaustive-deps

  const onProject = (pid: number | '') => {
    setProjectId(pid)
    writeActiveProject(pid === '' ? null : pid)
    setStatus(null)
    setRuns([])
    setSelectedRunId(null)
    setCleanupArmed(false)
    setAutoJob(null)
    setAutoReconnecting(false)
    setAutoError(null)
    setRecoverError(null)
    setGpuHistory([])
    setPrepareHistory([])
  }

  useEffect(() => {
    setGpuHistory([])
    setPrepareHistory([])
    setRecoverError(null)
  }, [selectedRunId])

  // GPU telemetry sampled by the polling: the chart shows the history, not only the last value.
  // For remote the backend reads nvidia-smi over SSH.
  useEffect(() => {
    const gpu = (status?.gpu ?? gpuInfo)[0]
    if (!gpu) return
    const point: GpuPoint = {
      i: Date.now(),
      util: gpu.utilization,
      mem: gpu.memory_total ? Math.round((gpu.memory_used / gpu.memory_total) * 100) : 0,
    }
    setGpuHistory((prev) => [...prev.slice(-119), point])
  }, [status?.gpu, gpuInfo])

  useEffect(() => {
    const percent = status?.run?.prepare_job?.progress?.percent
    if (percent == null) return
    setPrepareHistory((prev) => [...prev.slice(-119), { i: Date.now(), percent }])
  }, [status?.run?.prepare_job?.progress?.percent])

  const routeProjectId = useRouteProjectId()

  const projects = useProjects(onProject, setError)

  /** History of the runs: without it, the last one was the only one that could be known. */
  const loadRuns = async (pid: number) => {
    try {
      const out = await apiGet<{ items: TrainingRunItem[] }>(`/projects/${pid}/training/runs`)
      setRuns(out.items ?? [])
    } catch {
      // The history must not prevent starting or watching the current run.
    }
  }

  useEffect(() => {
    if (projectId === '') return
    void loadRuns(projectId)
  }, [projectId])

  // After a state transition the history changes (finished/failed/stopped).
  useEffect(() => {
    if (projectId === '' || !status?.run?.state) return
    void loadRuns(projectId)
  }, [projectId, status?.run?.state]) // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Polling of the state. It stops by itself when the run reaches a terminal state, so a page
   * left open does not query the backend forever. When an old run is selected, that one is read.
   */
  const statusSuffix = selectedRunId ? `?run_id=${encodeURIComponent(selectedRunId)}` : ''
  const trainingStatusQuery = useQuery({
    queryKey: queryKeys.trainingStatus(projectId === '' ? -1 : projectId, selectedRunId),
    enabled: projectId !== '',
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<TrainingStatus>(`/projects/${projectId}/training/status${statusSuffix}`, { signal }),
    refetchInterval: (query) => {
      // Network temporarily absent: retry, without noise on screen.
      if (query.state.status === 'error') return 5000
      const s = query.state.data
      if (!s) return false
      const automaticActive =
        isActiveAutoState(autoJob?.state) || isActiveAutoState(s.auto_job?.state)
      const terminal =
        !automaticActive &&
        !s.active &&
        !['running', 'queued', 'starting'].includes(s.run?.prepare_job?.state ?? '') &&
        !['running', 'queued'].includes(s.run?.comparison_job?.state ?? '') &&
        (!s.run ||
          s.run.state === 'finished' ||
          s.run.state === 'failed' ||
          s.run.state === 'stopped')
      return terminal ? false : 2500
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    if (projectId === '') return
    const s = trainingStatusQuery.data
    if (!s || trainingStatusQuery.dataUpdatedAt === 0) return
    if (!selectedRunId && s.run?.run_id) setSelectedRunId(s.run.run_id)
    if (s.auto_job) {
      const incoming = s.auto_job
      setAutoJob((prev) => {
        if (!prev || prev.id !== incoming.id) return incoming
        const prevTs = Date.parse(prev.updated_at || '')
        const nextTs = Date.parse(incoming.updated_at || '')
        if (Number.isFinite(prevTs) && Number.isFinite(nextTs) && nextTs < prevTs) return prev
        return incoming
      })
      window.localStorage.setItem(`tabularium.auto.${projectId}`, incoming.id)
      if (!selectedRunId && incoming.run_id) setSelectedRunId(incoming.run_id)
    }
    setStatus(s)
  }, [projectId, selectedRunId, trainingStatusQuery.data, trainingStatusQuery.dataUpdatedAt])

  const set = (patch: Partial<TrainConfigBody>) => setCfg((c) => ({ ...c, ...patch }))

  const onResumeRun = (runId: string) => {
    setCfg((c) => ({ ...c, ...status?.run?.config, resume_run_id: runId }))
    setView('configure')
  }

  // Until nvidia-smi has answered the GPU is considered present: better not to switch off "Local"
  // for an instant on a machine that has one.
  const localGpu = !gpuChecked || gpuInfo.length > 0
  const executor = effectiveExecutor(cfg, localGpu)
  const requestBody = (): TrainConfigBody => ({
    ...cfg,
    executor: executor ?? cfg.executor,
    model_path: cfg.model_path?.trim() ? cfg.model_path.trim() : undefined,
  })

  const startAuto = async (
    maxDph: number,
    hosts: {
      datacenterOnly: boolean
      verifiedOnly: boolean
      goldEval: boolean
      goldEvalMinutes: number
    },
  ) => {
    if (projectId === '') return
    const dph = Math.max(0.1, Number(maxDph) || 1)
    const modelName = nameOf(cfg.adapter_id ?? '') ?? cfg.adapter_id ?? '—'
    const activeFilters = [
      hosts.datacenterOnly ? t('training.auto.datacenterOnly') : null,
      hosts.verifiedOnly ? t('training.auto.verifiedOnly') : null,
    ].filter(Boolean)
    const hostsLabel =
      activeFilters.length > 0 ? activeFilters.join(', ') : t('training.auto.hostsAny')
    const baseConfirmMessage = t('training.auto.confirmMessage', {
      model: modelName,
      dph: dph.toFixed(2),
      disk: '100',
      hosts: hostsLabel,
    })
    // A snapshot older than the latest approval or edit is refused by the
    // server unless the person says, here, to train on it anyway.
    const stale = preflight?.dataset.stale ?? null
    const staleMessage = stale
      ? t('training.auto.staleConfirm', {
          built: stale.built_at,
          snapshot: String(stale.snapshot_pages),
          eligible: String(stale.eligible_pages),
          changed: String(stale.changed_pages),
        })
      : null
    const ok = await confirm({
      title: stale ? t('training.auto.staleTitle') : t('training.auto.confirmTitle'),
      message: staleMessage ? `${baseConfirmMessage}\n\n${staleMessage}` : baseConfirmMessage,
      acceptLabel: stale ? t('training.auto.staleAccept') : t('training.auto.button'),
    })
    if (!ok) return
    setAutoBusy(true)
    setAutoError(null)
    try {
      const job = await apiPost<AutoTrainingJob>(`/projects/${projectId}/training/auto`, {
        allow_stale_dataset: stale !== null,
        config: requestBody(),
        credential_ref: 'vault:vast_api_key',
        max_dph: dph,
        min_gpu_ram_gb: 24,
        datacenter_only: hosts.datacenterOnly,
        verified_only: hosts.verifiedOnly,
        gold_eval: hosts.goldEval,
        gold_eval_max_minutes: hosts.goldEvalMinutes,
        lang: document.documentElement.lang || 'en',
      })
      setAutoJob(job)
      setAutoReconnecting(false)
      window.localStorage.setItem(`tabularium.auto.${projectId}`, job.id)
      void queryClient.invalidateQueries({
        queryKey: queryKeys.trainingStatus(projectId, selectedRunId),
      })
      setView('monitor')
    } catch (e) {
      setAutoError(e)
    } finally {
      setAutoBusy(false)
    }
  }

  const cancelAuto = async () => {
    if (!autoJob || projectId === '' || autoCancelBusy) return
    const ok = await confirm({
      title: t('training.auto.cancelConfirmTitle'),
      message: t('training.auto.cancelConfirmMessage', {
        id: autoJob.instance_id != null ? String(autoJob.instance_id) : autoJob.id,
      }),
      acceptLabel: t('training.auto.cancelConfirmTitle'),
    })
    if (!ok) return
    setAutoCancelBusy(true)
    setAutoError(null)
    try {
      const job = await apiPost<AutoTrainingJob>(
        `/projects/${projectId}/training/auto/${autoJob.id}/cancel`,
        {
          credential_ref: 'vault:vast_api_key',
        },
      )
      setAutoJob(job)
      setAutoReconnecting(false)
      window.localStorage.removeItem(`tabularium.auto.${projectId}`)
    } catch (e) {
      setAutoError(e)
    } finally {
      setAutoCancelBusy(false)
    }
  }

  const recoverRun = async () => {
    if (projectId === '' || !status?.run?.run_id || recoverBusy) return
    setRecoverBusy(true)
    setRecoverError(null)
    try {
      await apiPost<{ run: TrainingRun }>(`/projects/${projectId}/training/recover`, {
        run_id: status.run.run_id,
      })
      const suffix = selectedRunId ? `?run_id=${encodeURIComponent(selectedRunId)}` : ''
      const [refreshed] = await Promise.all([
        apiGet<TrainingStatus>(`/projects/${projectId}/training/status${suffix}`),
        loadRuns(projectId),
      ])
      setStatus(refreshed)
    } catch (e) {
      setRecoverError(e)
    } finally {
      setRecoverBusy(false)
    }
  }

  // The preliminary checks are read while filling in the form, not at the click: what will block
  // the run is written next to the button, with the cause.
  const { workflow, dataset } = usePipelineState(projectId === '' ? null : projectId, {
    training: false,
    runs: false,
  })
  useEffect(() => {
    if (projectId === '' || executor === null) {
      setPreflight(null)
      setPreflightError(null)
      return
    }
    let alive = true
    setPreflightLoading(true)
    const timer = setTimeout(() => {
      apiPost<TrainingPreflight>(`/projects/${projectId}/training/preflight`, requestBody())
        .then((out) => {
          if (alive) {
            setPreflight(out)
            setPreflightError(null)
          }
        })
        .catch((e) => {
          if (alive) {
            setPreflight(null)
            setPreflightError(e)
          }
        })
        .finally(() => alive && setPreflightLoading(false))
    }, 400)
    return () => {
      alive = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, JSON.stringify(cfg), executor, dataset?.built])

  const start = async () => {
    if (projectId === '') return
    setBusy(true)
    setError(null)
    try {
      const started = await apiPost<TrainingStatus>(
        `/projects/${projectId}/training/start`,
        requestBody(),
      )
      setStatus(started)
      // A new run must not stay hidden behind the old run chosen in the history.
      const nextRunId = started.run?.run_id ?? null
      setSelectedRunId(nextRunId)
      queryClient.setQueryData(queryKeys.trainingStatus(projectId, nextRunId), started)
      void queryClient.invalidateQueries({
        queryKey: queryKeys.trainingStatus(projectId, nextRunId),
      })
      setView('monitor')
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  /** Stopping a run throws away hours of GPU: it takes a second press. */
  const stop = async () => {
    if (projectId === '') return
    if (!stopArmed) {
      setStopArmed(true)
      announce(t('training.stopNote'))
      if (stopArmTimer.current) clearTimeout(stopArmTimer.current)
      stopArmTimer.current = setTimeout(() => setStopArmed(false), 5000)
      return
    }
    if (stopArmTimer.current) clearTimeout(stopArmTimer.current)
    setStopArmed(false)
    setBusy(true)
    try {
      setStatus(await apiPost<TrainingStatus>(`/projects/${projectId}/training/stop`))
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const cleanupRemote = async () => {
    if (projectId === '' || !status?.run?.run_id) return
    const onlyCopy = !status.run.checkpoint
    if (onlyCopy) {
      // Two quick clicks are not enough to delete what may be the only copy.
      const ok = await confirm({
        title: t('training.cleanupRemote'),
        message: t('training.cleanupOnlyCopy'),
        acceptLabel: t('training.confirmCleanupRemote'),
      })
      if (!ok) return
    } else if (!cleanupArmed) {
      setCleanupArmed(true)
      if (cleanupArmTimer.current) clearTimeout(cleanupArmTimer.current)
      cleanupArmTimer.current = setTimeout(() => setCleanupArmed(false), 5000)
      return
    }
    if (cleanupArmTimer.current) clearTimeout(cleanupArmTimer.current)
    setCleanupArmed(false)
    setBusy(true)
    try {
      await apiPost(`/projects/${projectId}/training/cleanup`, {
        run_id: status.run.run_id,
        discard_unrecovered: onlyCopy,
      })
      const suffix = selectedRunId ? `?run_id=${encodeURIComponent(selectedRunId)}` : ''
      setStatus(await apiGet<TrainingStatus>(`/projects/${projectId}/training/status${suffix}`))
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const project = projects.find((p) => p.id === projectId) ?? null
  const stages = buildPipeline({ project, workflow, dataset, training: status })

  const state = status?.run?.state ?? '—'
  const metricsData = (status?.metrics ?? []).map((m, i) => ({
    i: m.step ?? i,
    loss: m.eval_loss == null ? m.loss : undefined,
    evalLoss: m.eval_loss,
    lr: m.lr,
  }))
  const gpuList = gpuInfo.length ? gpuInfo : (status?.gpu ?? [])
  const provisioning = Boolean(
    autoJob &&
      ['queued', 'renting', 'waiting_ssh', 'provisioning', 'starting'].includes(autoJob.state),
  )
  const autoActive = Boolean(autoJob && isActiveAutoState(autoJob.state))
  const autoWithoutRun = Boolean(autoJob && !autoJob.run_id && autoJob.state !== 'finished')
  const remoteRun = status?.run?.config?.executor != null && status.run.config.executor !== 'local'
  const autoBarMeta = autoJob
    ? [
        autoJob.instance_id != null ? `ID ${autoJob.instance_id}` : null,
        autoJob.offer?.gpu_name ?? null,
        autoJob.offer?.dph_total != null ? `$${autoJob.offer.dph_total.toFixed(3)}/h` : null,
        t(autoPhaseKey(autoJob.phase)),
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  useEffect(() => {
    const key = 'training-page-auto-job'
    if (!autoActive || !autoJob) {
      announce('', { dedupeKey: key })
      return
    }
    announce(`${t('training.auto.activeBannerTitle')} — ${t(autoPhaseKey(autoJob.phase))}`, {
      dedupeKey: key,
    })
  }, [autoActive, autoJob, announce, t])

  return (
    <div className="p-3">
      <PageHeader
        title={t('training.pageTitle')}
        aux={
          routeProjectId == null ? (
            <div className="w-[min(24rem,100%)]">
              <Field label={t('training.project')}>
                <Select
                  ariaLabel={t('training.project')}
                  value={String(projectId)}
                  onChange={(v) => onProject(v === '' ? '' : Number(v))}
                  options={[
                    { value: '', label: t('common.chooseProject') },
                    ...projects.map((project) => ({
                      value: String(project.id),
                      label: project.name,
                    })),
                  ]}
                />
              </Field>
            </div>
          ) : undefined
        }
      />

      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      {projectId !== '' && <PipelineStrip stages={stages} here="train" />}

      <div role="group" aria-label={t('training.workspace')} className="mb-3 flex flex-wrap gap-2">
        <button
          type="button"
          aria-pressed={view === 'monitor'}
          className={`workspace-tab ${view === 'monitor' ? 'is-active' : ''}`}
          onClick={() => setView('monitor')}
        >
          {t('training.monitor')}
        </button>
        <button
          type="button"
          aria-pressed={view === 'configure'}
          className={`workspace-tab ${view === 'configure' ? 'is-active' : ''}`}
          onClick={() => setView('configure')}
        >
          {t('training.newTraining')}
        </button>
      </div>

      {view === 'monitor' && projectId !== '' && (
        <>
          {!provisioning && runs.length > 0 && (
            <div className="mb-3 flex flex-wrap items-end gap-3">
              <div className="min-w-0 flex-1">
                <Field label={t('training.runHistory')}>
                  <Select
                    ariaLabel={t('training.runHistory')}
                    value={selectedRunId ?? ''}
                    onChange={(v) => {
                      setStatus(null)
                      setSelectedRunId(v)
                      if (autoWithoutRun) setAutoJob(null)
                    }}
                    options={runs.map((item) => ({
                      value: item.run_id,
                      label: `${formatShortDate(item.started_at, locale) || item.run_id} · ${nameOf(item.adapter_id ?? '') ?? item.adapter_id} · ${item.run_id === status?.run?.run_id && ['running', 'queued', 'starting'].includes(status?.run?.prepare_job?.state ?? '') ? t('training.dashboard.phasePrepare') : runStateLabel(item.state)}`,
                    }))}
                  />
                </Field>
              </div>
              {selectedRunId &&
                status?.run?.checkpoint &&
                !status.active &&
                !['running', 'queued', 'starting'].includes(
                  status?.run?.prepare_job?.state ?? '',
                ) && (
                  <button
                    type="button"
                    className="btn mb-1"
                    onClick={() => onResumeRun(selectedRunId)}
                  >
                    {t('training.resumeThisRun')}
                  </button>
                )}
              {status?.active && (
                <button
                  type="button"
                  className="btn btn-danger mb-1"
                  disabled={busy}
                  onClick={() => void stop()}
                >
                  {stopArmed ? t('training.confirmStop') : t('training.stopRun')}
                </button>
              )}
            </div>
          )}
          {autoError != null && (
            <ErrorNotice error={autoError} onDismiss={() => setAutoError(null)} />
          )}
          {autoActive && autoJob && (
            <section className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-[13px] font-semibold text-[color:var(--color-ink)]">
                  {t('training.auto.activeBannerTitle')}
                </span>
                {autoBarMeta && (
                  <span className="mono text-[12px] text-[color:var(--color-ink-2)]">
                    {autoBarMeta}
                  </span>
                )}
                {autoReconnecting && (
                  <button
                    type="button"
                    className="text-[12px] text-[color:var(--color-ink-2)] underline underline-offset-2 hover:text-[color:var(--color-ink)]"
                    onClick={() => void autoJobQuery.refetch()}
                  >
                    {t('training.auto.reconnectingRetry')}
                  </button>
                )}
              </div>
              <button
                type="button"
                className="btn shrink-0"
                disabled={autoCancelBusy}
                onClick={() => void cancelAuto()}
              >
                {autoCancelBusy ? t('training.auto.cancelling') : t('training.auto.cancel')}
              </button>
            </section>
          )}
          {!autoWithoutRun &&
            status?.run?.state === 'finished' &&
            !['running', 'queued', 'starting', 'finished'].includes(
              status.run.prepare_job?.state ?? '',
            ) && (
              <div className="mb-3">
                <Notice tone={status.run.prepare_job?.state === 'failed' ? 'warn' : 'neutral'}>
                  {t('ux.nextPrepareBody')}{' '}
                  <a
                    href="#training-checkpoint"
                    className="font-semibold underline underline-offset-2"
                  >
                    {t('training.prepareCheckpoint')}
                  </a>
                </Notice>
              </div>
            )}
          <TrainingDashboard
            projectId={projectId}
            status={autoWithoutRun ? null : status}
            autoJob={autoJob}
            metricsData={autoWithoutRun ? [] : metricsData}
            gpuHistory={autoWithoutRun ? [] : gpuHistory}
            prepareHistory={autoWithoutRun ? [] : prepareHistory}
            runs={autoWithoutRun ? [] : runs}
            remote={remoteRun}
            onRecover={() => void recoverRun()}
            recoverBusy={recoverBusy}
            recoverError={recoverError}
            onDismissRecoverError={() => setRecoverError(null)}
          />
          {!status?.run && !provisioning && (
            <Module tab={t('training.monitor')} quiet>
              <p className="mb-3 text-[13px]">{t('training.noRun')}</p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setView('configure')}
              >
                {t('training.newTraining')}
              </button>
            </Module>
          )}
        </>
      )}

      {view === 'configure' && (
        <div className="max-w-5xl">
          <TrainingConfigForm
            hideProject
            projects={projects}
            projectId={projectId}
            cfg={cfg}
            busy={busy}
            isActive={status?.active === true}
            datasetReady={datasetUsable(dataset)}
            stopArmed={stopArmed}
            localGpu={localGpu}
            preflight={preflight}
            preflightError={preflightError}
            preflightLoading={preflightLoading}
            onProjectChange={onProject}
            onConfigChange={set}
            onStart={() => void start()}
            onStop={() => void stop()}
            autoJob={autoJob && isActiveAutoState(autoJob.state) ? autoJob : null}
            autoBusy={autoBusy}
            autoCancelBusy={autoCancelBusy}
            autoError={autoError}
            onAutoStart={(maxDph, hosts) => void startAuto(maxDph, hosts)}
            onAutoCancel={() => void cancelAuto()}
          />
        </div>
      )}
      {view === 'monitor' &&
        !autoWithoutRun &&
        status?.run &&
        status.run.comparison_job?.state !== 'running' &&
        ['finished', 'failed', 'stopped', 'error'].includes(status.run.state) && (
          <div id="training-checkpoint" className="scroll-mt-3">
            <TrainingStatusPanel
              hideRunSelector
              projectId={projectId}
              status={status}
              gpuList={gpuList}
              state={state}
              canCleanup={Boolean(
                status?.run &&
                  !status.run.remote_cleaned_at &&
                  status.run.state !== 'running' &&
                  status.run.state !== 'starting' &&
                  status.run.config?.executor &&
                  status.run.config.executor !== 'local',
              )}
              cleanupArmed={cleanupArmed}
              onCleanup={() => void cleanupRemote()}
              remote={remoteRun}
              runs={runs}
              selectedRunId={selectedRunId}
              onSelectRun={setSelectedRunId}
              onResumeRun={onResumeRun}
            />
          </div>
        )}
    </div>
  )
}
