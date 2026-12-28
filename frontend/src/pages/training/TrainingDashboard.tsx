import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { DataTable, Th } from '../../app/DataTable'
import type { StepStatus } from '../../app/ui'
import { AccessibleChart, Badge, ErrorNotice, Module, Progress, StepList } from '../../app/ui'
import { useI18n } from '../../i18n'
import { apiGet } from '../../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../lib/queries'
import type { AutoTrainingJob, TrainingRunItem, TrainingStatus } from '../../lib/types'
import { familyLabel, RUN_STATE_TONE, runStateLabel } from '../../lib/vocab'
import { GoldEvalPanel } from './GoldEvalPanel'

export interface GpuPoint {
  i: number
  util: number
  mem: number
}

export interface PreparePoint {
  i: number
  percent: number
}

interface Props {
  projectId?: number | null
  status: TrainingStatus | null
  autoJob: AutoTrainingJob | null
  metricsData: Array<{ i: number; loss?: number; evalLoss?: number; lr?: number }>
  gpuHistory: GpuPoint[]
  prepareHistory: PreparePoint[]
  runs: TrainingRunItem[]
  remote: boolean
  onRecover?: () => void
  recoverBusy?: boolean
  recoverError?: unknown
  onDismissRecoverError?: () => void
}

function seconds(value: string | null | undefined, end?: string | null): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  const until = end ? Date.parse(end) : Date.now()
  return Number.isFinite(ms) && Number.isFinite(until) ? Math.max(0, (until - ms) / 1000) : null
}

function duration(value: number | null): string {
  if (value == null) return '—'
  if (value < 60) return `${Math.round(value)} s`
  const minutes = Math.floor(value / 60)
  if (minutes < 60) return `${minutes} min ${Math.round(value % 60)} s`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

function money(value: number | null, secondsValue: number | null): string {
  if (value == null || secondsValue == null) return '—'
  return `$${((value * secondsValue) / 3600).toFixed(2)}`
}

function bytes(value: number | null | undefined): string {
  if (!value) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let amount = value
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`
}

const AUTO_PHASES = ['rent', 'ssh', 'env', 'sync', 'train', 'prepare', 'done'] as const

function phaseKey(phase: string): string {
  const map: Record<string, string> = {
    rent: 'training.auto.phaseRent',
    ssh: 'training.auto.phaseSsh',
    env: 'training.auto.phaseEnv',
    sync: 'training.auto.phaseSync',
    train: 'training.dashboard.phaseTrain',
    prepare: 'training.dashboard.phasePrepare',
    done: 'training.auto.phaseDone',
  }
  return map[phase] ?? 'training.dashboard.phaseTrain'
}

export default function TrainingDashboard({
  projectId,
  status,
  autoJob,
  metricsData,
  gpuHistory,
  prepareHistory,
  runs,
  remote,
  onRecover,
  recoverBusy = false,
  recoverError,
  onDismissRecoverError,
}: Props) {
  const { t } = useI18n()
  const [, setTick] = useState(0)
  const [showRunLog, setShowRunLog] = useState(false)
  const [prepareLog, setPrepareLog] = useState('')

  const run = status?.run
  useEffect(() => setShowRunLog(false), [run?.run_id])
  const job =
    autoJob && (!run?.run_id || !autoJob.run_id || autoJob.run_id === run.run_id) ? autoJob : null
  const terminalJob = job && ['finished', 'failed', 'cancelled'].includes(job.state)
  const comparisonJob = run?.comparison_job
  const comparing = comparisonJob?.state === 'running'
  const hasActiveClock = Boolean(
    status?.active ||
      (run && !run.ended_at && !['finished', 'failed', 'stopped'].includes(run.state)) ||
      ['running', 'queued', 'starting'].includes(run?.prepare_job?.state ?? '') ||
      comparing ||
      (job && !terminalJob),
  )

  useEffect(() => {
    if (!hasActiveClock) return
    let timer: number | null = null
    const stop = () => {
      if (timer != null) {
        window.clearInterval(timer)
        timer = null
      }
    }
    const start = () => {
      if (timer == null && document.visibilityState !== 'hidden') {
        timer = window.setInterval(() => setTick((n) => n + 1), 5000)
      }
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stop()
      } else {
        setTick((n) => n + 1)
        start()
      }
    }
    start()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [hasActiveClock])

  const summary = run?.summary ?? null
  const sourceSteps = runs.find((item) => item.run_id === run?.resumed_from)?.summary?.steps
  const checkpointOnly = Boolean(
    run?.resumed_from && sourceSteps != null && summary?.steps === sourceSteps,
  )
  const latest = [...metricsData].reverse().find((item) => item.loss != null)
  const latestEval = [...(status?.metrics ?? [])]
    .reverse()
    .find((item) => item.eval_loss != null)?.eval_loss
  const evaluation = run?.evaluation
  const comparison = evaluation?.comparison
  const gold = run?.gold_eval
  const goldPlan = job?.gold_eval
  const goldExact =
    gold?.state === 'finished' && gold.aggregate?.cell_exact != null
      ? `${(gold.aggregate.cell_exact * 100).toFixed(1)}%`
      : '—'
  const recoveringComparison = comparing && comparisonJob?.instance_id != null
  const gpu = gpuHistory[gpuHistory.length - 1]
  const gpuName = comparing
    ? (comparisonJob.gpu ?? job?.offer?.gpu_name ?? status?.gpu?.[0]?.name)
    : (job?.offer?.gpu_name ?? status?.gpu?.[0]?.name)
  const dph = comparisonJob?.hourly_rate ?? job?.offer?.dph_total ?? null
  const elapsed = comparisonJob?.started_at
    ? seconds(comparisonJob.started_at, comparisonJob.ended_at)
    : seconds(
        run?.started_at ?? job?.created_at,
        run?.ended_at ?? (terminalJob ? job.updated_at : undefined),
      )
  const rentalElapsed = comparisonJob?.hourly_rate
    ? seconds(comparisonJob.started_at, comparisonJob.ended_at)
    : job
      ? seconds(job.created_at, terminalJob ? job.updated_at : undefined)
      : elapsed
  const prepareFailed = run?.prepare_job?.state === 'failed'
  const rawPhase = prepareFailed
    ? 'prepare'
    : job?.state === 'finished'
      ? 'done'
      : (job?.phase ?? (run?.state === 'finished' ? 'done' : run ? 'train' : 'rent'))
  const failedPhase = job?.failure_stage === 'training' ? 'train' : job?.failure_stage
  const phase =
    rawPhase === 'failed'
      ? (failedPhase ??
        (summary?.steps && summary.steps === summary.total_steps ? 'prepare' : 'train'))
      : rawPhase === 'training'
        ? 'train'
        : rawPhase === 'gold_eval'
          ? 'prepare'
          : rawPhase
  const phaseIndex = AUTO_PHASES.indexOf(phase as (typeof AUTO_PHASES)[number])
  const failed = job?.state === 'failed' || run?.state === 'failed' || prepareFailed
  const reason =
    run?.error ?? (run?.state === 'failed' && run.exit_code ? `exit ${run.exit_code}` : null)
  const prepare = run?.prepare_job
  const prepareLogEnabled = Boolean(showRunLog && prepare && projectId && run?.run_id)
  const prepareLogQuery = useQuery({
    queryKey: queryKeys.trainingPrepareLog(projectId ?? 0, run?.run_id ?? ''),
    enabled: prepareLogEnabled,
    queryFn: ({ signal }) =>
      apiGet<{ log_tail?: string }>(
        `/projects/${projectId}/training/prepare-checkpoint?run_id=${encodeURIComponent(run!.run_id)}`,
        { signal },
      ),
    refetchInterval: prepare?.state === 'finished' || prepare?.state === 'failed' ? false : 5000,
    ...POLLING_QUERY_DEFAULTS,
  })
  useEffect(() => {
    if (!prepareLogEnabled) {
      setPrepareLog('')
      return
    }
    if (prepareLogQuery.data) {
      setPrepareLog(prepareLogQuery.data.log_tail ?? '')
    } else if (prepareLogQuery.error) {
      setPrepareLog(t('training.noLog'))
    }
  }, [prepareLogEnabled, prepareLogQuery.data, prepareLogQuery.error, t])
  const prepareProgress = prepare?.progress
  const preparePhase = prepare?.phase
  const preparePercent =
    prepareProgress?.percent ?? (prepare?.state === 'finished' || preparePhase === 'done' ? 100 : 0)
  const prepareSteps = ['merge', 'evaluate', 'download', 'register', 'done'] as const
  const prepareIndex = prepareSteps.indexOf(preparePhase as (typeof prepareSteps)[number])
  const hasMetrics = !checkpointOnly && metricsData.length > 0
  const fetchMatches = [
    ...(status?.log_tail ?? '').matchAll(
      /Fetching\s+(\d+)\s+files:\s*(\d+)%[^\r\n]*?(\d+)\/(\d+)/g,
    ),
  ]
  const fetch = status?.active && !hasMetrics ? fetchMatches[fetchMatches.length - 1] : undefined

  const progressLines = [
    ...(status?.log_tail ?? '').matchAll(/global_step\/max_steps['"]?\s*:\s*['"](\d+)\/(\d+)/g),
  ]
  const recorded = progressLines[progressLines.length - 1]
  const trainLines = [
    ...(status?.log_tail ?? '').matchAll(/Train:\s*\d+%[^\r\n]*?\|\s*(\d+)\/(\d+)/g),
  ]
  const trainProgress = trainLines[trainLines.length - 1]
  const currentStep =
    summary?.steps != null || recorded || trainProgress
      ? Math.max(
          summary?.steps ?? 0,
          recorded ? Number(recorded[1]) : 0,
          trainProgress ? Number(trainProgress[1]) : 0,
        )
      : undefined
  const totalSteps =
    summary?.total_steps ??
    (recorded ? Number(recorded[2]) : trainProgress ? Number(trainProgress[2]) : undefined)
  const trainingComplete = Boolean(totalSteps && currentStep === totalSteps)
  const active = Boolean(
    status?.active || (job && !terminalJob) || comparing || prepare?.state === 'running',
  )
  const providerText = (job?.provider_message ?? '').toLowerCase()
  const providerActivity =
    phase === 'ssh'
      ? /verifying|checksum/.test(providerText)
        ? 'imageVerify'
        : /extract/.test(providerText)
          ? 'imageExtract'
          : /download|pulling/.test(providerText)
            ? 'imageDownload'
            : null
      : null
  const counts = run?.data_view_manifest?.counts
  const sampleCounts = counts
    ? Object.values(counts).reduce(
        (sum, item) => ({ train: sum.train + item.train, val: sum.val + item.val }),
        { train: 0, val: 0 },
      )
    : null
  const modelLoading = phase === 'sync' && run?.activity?.stage === 'model_loading'
  const stage = modelLoading
    ? t('training.dashboard.activity.modelLoading')
    : comparing
      ? t(`training.comparison.phases.${comparisonJob.phase}`)
      : prepare?.state === 'running'
        ? t(`training.dashboard.prepare_${preparePhase}`)
        : failed
          ? t('training.dashboard.interrupted')
          : providerActivity
            ? t(`training.dashboard.activity.${providerActivity}`)
            : phase === 'done' && prepare?.state !== 'finished' && !run?.checkpoint?.layout
              ? runStateLabel('finished')
              : t(phaseKey(phase))
  const remainingMatches = [
    ...(status?.log_tail ?? '').matchAll(/remaining_time['"]?\s*:\s*['"]([^'"]+)/g),
  ]
  const lastMetric = remainingMatches[remainingMatches.length - 1]
  const nextPhase = AUTO_PHASES[phaseIndex + 1]
  const observationTimes = [
    job?.updated_at ? Date.parse(job.updated_at) : 0,
    (status?.metrics?.[status.metrics.length - 1]?.t ?? 0) * 1000,
    (run?.activity?.updated_at ?? 0) * 1000,
  ]
  const lastObserved = Math.max(...observationTimes)

  if (!run && !job) return null

  return (
    <div className="mb-6 space-y-8">
      <Module
        tab={t('training.dashboard.title')}
        aux={
          <span className="flex items-center gap-2">
            <Badge
              tone={
                active
                  ? 'neutral'
                  : (RUN_STATE_TONE[run?.state ?? job?.state ?? 'queued'] ?? 'neutral')
              }
            >
              {active
                ? runStateLabel('running')
                : runStateLabel(run?.state ?? job?.state ?? 'queued')}
            </Badge>
            {run?.run_id && (
              <button
                type="button"
                className="btn btn-sm"
                aria-expanded={showRunLog}
                aria-controls="training-run-log"
                onClick={() => setShowRunLog((visible) => !visible)}
              >
                {showRunLog ? t('training.hideLogs') : t('training.showLogs')}
              </button>
            )}
          </span>
        }
      >
        <div role="status" aria-live="polite" className="mb-4 space-y-2">
          {failed && (trainingComplete || run?.recoverable) ? (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border-l-4 border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] px-4 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-semibold text-[color:var(--color-ink)]">{stage}</p>
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {t('training.dashboard.completedButInterrupted')}
                </p>
              </div>
              {run?.recoverable && onRecover && (
                <button
                  type="button"
                  className="btn btn-primary shrink-0"
                  disabled={recoverBusy}
                  onClick={onRecover}
                >
                  {recoverBusy
                    ? t('training.dashboard.recoveringCheckpoint')
                    : t('training.dashboard.recoverCheckpoint')}
                </button>
              )}
            </div>
          ) : (
            <>
              <p className="text-sm font-semibold">{stage}</p>
              <p className="text-[12px] text-[color:var(--color-ink-2)]">
                {modelLoading
                  ? t('training.dashboard.activity.modelLoadingDetail')
                  : active &&
                      !hasMetrics &&
                      !comparing &&
                      !prepare &&
                      AUTO_PHASES.includes(phase as (typeof AUTO_PHASES)[number]) &&
                      phase !== 'done'
                    ? t(`training.dashboard.activity.${phase}`)
                    : comparing
                      ? t('training.dashboard.sameGpuComparison')
                      : active && nextPhase
                        ? t('training.dashboard.nextStage', { stage: t(phaseKey(nextPhase)) })
                        : null}
              </p>
            </>
          )}
          {recoverError != null && (
            <ErrorNotice error={recoverError} onDismiss={onDismissRecoverError} />
          )}
          {reason && (
            <p className="mono break-words text-[12px] text-[color:var(--color-sig-text)]">
              {reason}
            </p>
          )}
          {comparison && !comparing && (
            <p
              className={`text-[13px] font-semibold ${comparison.verdict === 'regressed' || comparison.verdict === 'mixed' ? 'text-[color:var(--color-warn)]' : comparison.verdict === 'improved' ? 'text-[color:var(--color-ok)]' : ''}`}
            >
              {t(`training.comparison.verdicts.${comparison.verdict}`)}
              {comparison.deltas.table_teds &&
                ` · TEDS ${(comparison.deltas.table_teds.baseline * 100).toFixed(2)}% → ${(comparison.deltas.table_teds.fine_tuned * 100).toFixed(2)}%`}
            </p>
          )}
          {comparing && comparisonJob.phase === 'environment' && comparisonJob.download && (
            <div>
              <p className="mono text-[11px] break-all">
                {comparisonJob.download.name} · {bytes(comparisonJob.download.done)} / ~
                {bytes(comparisonJob.download.total)}
              </p>
              <progress
                className="h-1.5 w-full"
                aria-label={comparisonJob.download.name}
                value={comparisonJob.download.done}
                max={Math.max(1, comparisonJob.download.total)}
              />
            </div>
          )}
          {providerActivity && active && (
            <p className="text-[11px] text-[color:var(--color-ink-2)]">
              {t('training.dashboard.activity.unknownProgress')}
            </p>
          )}
          {sampleCounts && (
            <p className="text-[12px] text-[color:var(--color-ink-2)]">
              {t('training.dashboard.activity.samples', {
                ...sampleCounts,
                tablesTrain: counts?.table?.train ?? 0,
                tablesVal: counts?.table?.val ?? 0,
              })}
            </p>
          )}
          {trainingComplete && phase !== 'train' ? (
            <p className="text-[12px]">
              {t('training.dashboard.trainingFinished', { steps: currentStep ?? 0 })}
            </p>
          ) : (
            currentStep != null &&
            totalSteps != null &&
            totalSteps > 0 && (
              <div>
                <div className="flex justify-between text-[12px] mono">
                  <span>
                    {t('training.dashboard.trainingProgress')}: {currentStep}/{totalSteps}
                  </span>
                  <span>{((currentStep / totalSteps) * 100).toFixed(0)}%</span>
                </div>
                <progress
                  className="mt-1 h-1.5 w-full accent-[color:var(--color-sig)]"
                  aria-label={t('training.dashboard.trainingProgress')}
                  value={currentStep}
                  max={totalSteps}
                />
                {active && phase === 'train' && lastMetric && (
                  <p className="text-[11px] text-[color:var(--color-ink-2)]">
                    {t('training.dashboard.remainingTraining', { time: lastMetric[1] })}
                  </p>
                )}
              </div>
            )
          )}
          {active && phase === 'sync' && run?.activity?.stage === 'sync' && (
            <div>
              <p className="mono text-[12px]">
                {run.activity.files_done}/{run.activity.files_total} file ·{' '}
                {bytes(run.activity.bytes_done)} / {bytes(run.activity.bytes_total)}
              </p>
              <progress
                className="h-1.5 w-full"
                aria-label={stage}
                value={run.activity.bytes_done}
                max={Math.max(1, run.activity.bytes_total)}
              />
            </div>
          )}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[color:var(--color-ink-2)]">
            {active && job?.phase_started_at && (
              <span>
                {t('training.dashboard.stageDuration', {
                  time: duration(seconds(job.phase_started_at)),
                })}
              </span>
            )}
            {active && lastObserved > 0 && (
              <span>
                {t('training.dashboard.lastUpdate', {
                  time: duration(Math.max(0, (Date.now() - lastObserved) / 1000)),
                })}
              </span>
            )}
            {job && (
              <span>
                {t('training.dashboard.rentalDuration', { time: duration(rentalElapsed) })} · $
                {dph?.toFixed(3) ?? '—'}/h
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-x-10 gap-y-4">
          {[
            [t('training.dashboard.gpu'), gpuName ?? '—'],
            [t('training.dashboard.cost'), job?.cost_unknown ? '—' : money(dph, rentalElapsed)],
            [
              t('training.dashboard.loss'),
              checkpointOnly ? '—' : ((latest?.loss ?? summary?.train_loss)?.toFixed(4) ?? '—'),
            ],
            [t('training.evalLoss'), (latestEval ?? summary?.eval_loss)?.toFixed(4) ?? '—'],
            [t('training.gold.cellExact'), goldExact],
            [
              t(summary?.peak_gib != null ? 'training.peakMemory' : 'training.dashboard.memory'),
              summary?.peak_gib != null
                ? `${summary.peak_gib.toFixed(1)} GiB`
                : gpu
                  ? `${gpu.mem}%`
                  : '—',
            ],
          ]
            .filter(([, value]) => value !== '—')
            .map(([label, value]) => (
              <div key={label} className="min-w-24">
                <div className="lbl">{label}</div>
                <div className="mono mt-1 truncate text-[15px] font-semibold" title={String(value)}>
                  {value}
                </div>
              </div>
            ))}
        </div>

        {checkpointOnly && (
          <p className="mt-2 text-[12px] text-[color:var(--color-ink-2)]">
            {t('training.dashboard.checkpointOnly')}
          </p>
        )}
        {(comparisonJob?.instance_id
          ? comparisonJob.cleanup_confirmed
          : job?.instance_destroyed) && (
          <p className="mt-2 text-[12px] text-[color:var(--color-ok)]">
            {t('training.auto.released')}
          </p>
        )}

        {fetch && (
          <div className="mt-3">
            <p className="text-[12px]">
              {t('training.dashboard.modelDownload', {
                done: Number(fetch[3]),
                total: Number(fetch[4]),
              })}
            </p>
            <Progress
              value={Number(fetch[3])}
              min={0}
              max={Number(fetch[4])}
              label={t('training.dashboard.modelDownload', {
                done: Number(fetch[3]),
                total: Number(fetch[4]),
              })}
              valueText={`${Math.max(0, Math.min(100, Number(fetch[2])))}%`}
              tone="accent"
              className="mt-2"
            />
          </div>
        )}
        {job && !recoveringComparison && (
          <div className="mt-3 border-t border-[color:var(--color-rule)] pt-2">
            <StepList
              label={t('common.stepListLabel')}
              steps={AUTO_PHASES.map((item, index) => {
                const done = phaseIndex >= 0 && index < phaseIndex
                const isCurrent = index === phaseIndex
                const statusKind: StepStatus =
                  failed && isCurrent ? 'failed' : done ? 'done' : isCurrent ? 'active' : 'pending'
                const statusLabel =
                  statusKind === 'done'
                    ? t('common.stepStatusDone')
                    : statusKind === 'failed'
                      ? t('common.stepStatusFailed')
                      : statusKind === 'active'
                        ? t('common.stepStatusActive')
                        : t('common.stepStatusPending')
                return {
                  id: item,
                  label: t(`training.dashboard.shortPhases.${item}`),
                  title: t(phaseKey(item)),
                  status: statusKind,
                  statusLabel,
                  current: isCurrent,
                }
              })}
            />
            {(job.log || job.error || job.message) && (
              <details className="mt-2">
                <summary className="w-fit cursor-pointer text-[12px]">
                  {t('training.auto.details')}
                </summary>
                <pre className="mono mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-[11px]">
                  {[job.message, job.provider_message, job.error, job.log]
                    .filter(Boolean)
                    .join('\n')}
                </pre>
              </details>
            )}
          </div>
        )}

        {prepare && prepare.state !== 'finished' && !recoveringComparison && (
          <div className="mt-2 border-t border-[color:var(--color-rule)] pt-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="lbl">{t('training.dashboard.prepare')}</span>
              {prepareSteps.map((item, index) => (
                <span
                  key={item}
                  className={`text-[11px] ${
                    prepareIndex >= index ? 'font-semibold' : 'text-[color:var(--color-ink-3)]'
                  }`}
                >
                  {t(`training.dashboard.prepare_${item}`)}
                  {index < prepareSteps.length - 1 ? ' →' : ''}
                </span>
              ))}
            </div>
          </div>
        )}

        {prepare &&
          !recoveringComparison &&
          preparePhase === 'download' &&
          prepare.state !== 'finished' && (
            <div className="mt-3 border-t border-[color:var(--color-rule)] pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="lbl">
                  {prepare?.state === 'failed'
                    ? t('training.dashboard.prepareFailed')
                    : t('training.dashboard.download')}
                </span>
                <span className="mono text-[11px]">
                  {`${preparePercent.toFixed(1)}%`}
                  {prepareProgress?.done
                    ? ` · ${bytes(prepareProgress.done)} / ${bytes(prepareProgress.total)}`
                    : ''}
                  {prepareProgress?.bytes_per_s ? ` · ${bytes(prepareProgress.bytes_per_s)}/s` : ''}
                </span>
              </div>
              <Progress
                value={preparePercent}
                min={0}
                max={100}
                label={
                  prepare?.state === 'failed'
                    ? t('training.dashboard.prepareFailed')
                    : t('training.dashboard.download')
                }
                valueText={`${preparePercent.toFixed(1)}%`}
                tone="sig"
                className="mt-1"
              />
              {prepareHistory.length > 1 ? (
                (() => {
                  const values = prepareHistory.map((p) => p.percent)
                  const lastPercent = values[values.length - 1] ?? 0
                  return (
                    <AccessibleChart
                      label={t('training.dashboard.download')}
                      summary={t('common.chartDownloadSummary', {
                        latest: lastPercent.toFixed(1),
                        min: Math.min(...values).toFixed(1),
                        max: Math.max(...values).toFixed(1),
                        count: prepareHistory.length,
                      })}
                      legend={[
                        {
                          label: t('training.dashboard.download'),
                          color: '#111',
                          strokeStyle: 'solid',
                        },
                      ]}
                      columns={[t('common.chartSample'), t('training.dashboard.download')]}
                      rows={prepareHistory.map((p) => [p.i, `${p.percent.toFixed(1)}%`])}
                      chartClassName="h-24"
                      className="mt-2"
                    >
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart
                          data={prepareHistory}
                          margin={{ top: 4, right: 4, bottom: 0, left: 0 }}
                        >
                          <XAxis dataKey="i" hide />
                          <YAxis
                            domain={[0, 100]}
                            unit="%"
                            width={32}
                            fontSize={10}
                            tickLine={false}
                          />
                          <Tooltip
                            contentStyle={{
                              background: '#fff',
                              border: '1px solid #111',
                              borderRadius: 0,
                              fontSize: 11,
                            }}
                            formatter={(value) => [
                              `${Number(value).toFixed(1)}%`,
                              t('training.dashboard.download'),
                            ]}
                          />
                          <Area
                            type="monotone"
                            dataKey="percent"
                            stroke="#111"
                            fill="#111"
                            fillOpacity={0.08}
                            strokeWidth={1.3}
                            isAnimationActive={false}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </AccessibleChart>
                  )
                })()
              ) : prepareProgress?.done ? null : (
                <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
                  {t('training.dashboard.downloadHint')}
                </p>
              )}
            </div>
          )}

        {showRunLog && (
          <div
            id="training-run-log"
            className="mt-3 border-t border-[color:var(--color-rule)] pt-2"
          >
            <pre className="mono max-h-64 overflow-auto bg-[color:var(--color-fill)] p-2 text-2xs leading-relaxed">
              {(prepare ? prepareLog : status?.log_tail) || t('training.noLog')}
            </pre>
          </div>
        )}
      </Module>

      {(status?.active || hasMetrics || gpuHistory.length > 1) && (
        <div className={`grid gap-8 ${gpuHistory.length > 1 ? 'lg:grid-cols-2' : ''}`}>
          {!checkpointOnly && (
            <Module tab={t('training.dashboard.metrics')} quiet>
              {hasMetrics ? (
                (() => {
                  const lossVals = metricsData
                    .map((d) => d.loss)
                    .filter((v): v is number => v != null)
                  const evalVals = metricsData
                    .map((d) => d.evalLoss)
                    .filter((v): v is number => v != null)
                  const lastLoss = lossVals[lossVals.length - 1]
                  const lastEval = evalVals[evalVals.length - 1]
                  const minLoss = lossVals.length ? Math.min(...lossVals).toFixed(4) : '—'
                  const maxLoss = lossVals.length ? Math.max(...lossVals).toFixed(4) : '—'
                  const lossSummary =
                    lastEval != null
                      ? t('common.chartLossWithEvalSummary', {
                          latest: lastLoss != null ? lastLoss.toFixed(4) : '—',
                          min: minLoss,
                          max: maxLoss,
                          evalLatest: lastEval.toFixed(4),
                          count: metricsData.length,
                        })
                      : t('common.chartLossSummary', {
                          latest: lastLoss != null ? lastLoss.toFixed(4) : '—',
                          min: minLoss,
                          max: maxLoss,
                          count: metricsData.length,
                        })
                  return (
                    <AccessibleChart
                      label={t('training.dashboard.metrics')}
                      summary={lossSummary}
                      legend={[
                        { label: t('training.loss'), color: '#a3000e', strokeStyle: 'solid' },
                        { label: t('training.evalLoss'), color: '#326b85', strokeStyle: 'dashed' },
                      ]}
                      columns={[t('common.chartStep'), t('training.loss'), t('training.evalLoss')]}
                      rows={metricsData.map((d) => [
                        d.i,
                        d.loss != null ? d.loss.toFixed(4) : '—',
                        d.evalLoss != null ? d.evalLoss.toFixed(4) : '—',
                      ])}
                    >
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart
                          data={metricsData}
                          margin={{ top: 8, right: 12, bottom: 18, left: 0 }}
                        >
                          <defs>
                            <linearGradient id="lossFill" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="0%" stopColor="#a3000e" stopOpacity={0.25} />
                              <stop offset="100%" stopColor="#a3000e" stopOpacity={0.02} />
                            </linearGradient>
                          </defs>
                          <CartesianGrid stroke="#e6e8eb" strokeDasharray="2 2" />
                          <XAxis dataKey="i" stroke="#736d69" fontSize={11} tickLine={false} />
                          <YAxis
                            stroke="#736d69"
                            fontSize={11}
                            width={44}
                            domain={['auto', 'auto']}
                            tickLine={false}
                          />
                          <Tooltip
                            contentStyle={{
                              background: '#fff',
                              border: '1px solid #111',
                              borderRadius: 0,
                              fontSize: 12,
                            }}
                            formatter={(value, name) => [
                              Number(value).toFixed(4),
                              t(name === 'evalLoss' ? 'training.evalLoss' : 'training.loss'),
                            ]}
                            labelFormatter={(value) => t('training.step', { v: String(value) })}
                          />
                          <Area
                            type="monotone"
                            dataKey="loss"
                            stroke="#a3000e"
                            strokeWidth={1.5}
                            fill="url(#lossFill)"
                            connectNulls
                            isAnimationActive={false}
                          />
                          <Area
                            type="monotone"
                            dataKey="evalLoss"
                            stroke="#326b85"
                            strokeWidth={1.5}
                            strokeDasharray="4 3"
                            fill="none"
                            dot={{ r: 3 }}
                            connectNulls
                            isAnimationActive={false}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </AccessibleChart>
                  )
                })()
              ) : (
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {t('training.dashboard.noMetrics')}
                </p>
              )}
            </Module>
          )}

          {(gpuHistory.length > 1 || status?.active) && (
            <Module tab={t('training.dashboard.gpuHistory')} quiet>
              {gpuHistory.length > 1 ? (
                (() => {
                  const utilVals = gpuHistory.map((p) => p.util)
                  const memVals = gpuHistory.map((p) => p.mem)
                  const latestPoint = gpuHistory[gpuHistory.length - 1]
                  return (
                    <AccessibleChart
                      label={t('training.dashboard.gpuHistory')}
                      summary={t('common.chartGpuSummary', {
                        util: latestPoint.util,
                        utilMin: Math.min(...utilVals),
                        utilMax: Math.max(...utilVals),
                        mem: latestPoint.mem,
                        memMin: Math.min(...memVals),
                        memMax: Math.max(...memVals),
                        count: gpuHistory.length,
                      })}
                      legend={[
                        {
                          label: t('training.dashboard.utilization'),
                          color: '#111',
                          strokeStyle: 'solid',
                        },
                        {
                          label: t('training.dashboard.memory'),
                          color: '#a3000e',
                          strokeStyle: 'dashed',
                        },
                      ]}
                      columns={[
                        t('common.chartSample'),
                        t('training.dashboard.utilization'),
                        t('training.dashboard.memory'),
                      ]}
                      rows={gpuHistory.map((p) => [p.i, `${p.util}%`, `${p.mem}%`])}
                    >
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart
                          data={gpuHistory}
                          margin={{ top: 8, right: 12, bottom: 18, left: 0 }}
                        >
                          <CartesianGrid stroke="#e6e8eb" strokeDasharray="2 2" />
                          <XAxis dataKey="i" hide />
                          <YAxis
                            domain={[0, 100]}
                            unit="%"
                            stroke="#736d69"
                            fontSize={11}
                            width={36}
                            tickLine={false}
                          />
                          <Tooltip
                            contentStyle={{
                              background: '#fff',
                              border: '1px solid #111',
                              borderRadius: 0,
                              fontSize: 12,
                            }}
                            formatter={(value, name) => [
                              `${value}%`,
                              name === 'util'
                                ? t('training.dashboard.utilization')
                                : t('training.dashboard.memory'),
                            ]}
                          />
                          <Area
                            type="monotone"
                            dataKey="util"
                            stroke="#111"
                            fill="#111"
                            fillOpacity={0.08}
                            strokeWidth={1.5}
                            isAnimationActive={false}
                          />
                          <Area
                            type="monotone"
                            dataKey="mem"
                            stroke="#a3000e"
                            fill="#a3000e"
                            fillOpacity={0.05}
                            strokeWidth={1.2}
                            strokeDasharray="4 3"
                            isAnimationActive={false}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </AccessibleChart>
                  )
                })()
              ) : (
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {!status?.active
                    ? t('training.dashboard.noRecordedGpu')
                    : remote
                      ? t('training.dashboard.noGpuHistoryRemote')
                      : t('training.dashboard.noGpuHistory')}
                </p>
              )}
            </Module>
          )}
        </div>
      )}

      {(evaluation || summary?.eval_token_acc != null || comparisonJob || gold || goldPlan) && (
        <Module tab={t('training.dashboard.performance')}>
          <GoldEvalPanel record={gold} plan={goldPlan} />
          {comparisonJob && (
            <div className="mb-4 space-y-2">
              <p className="text-[13px] font-semibold">{t('training.comparison.title')}</p>
              <p className="text-[12px]">
                {t(`training.comparison.phases.${comparisonJob.phase}`)}
                {comparisonJob.target
                  ? ` · ${t(`training.comparison.${comparisonJob.target}`)}`
                  : ''}
              </p>
              {comparing && (
                <>
                  {comparisonJob.family && comparisonJob.sample_state === 'running' && (
                    <p className="text-[12px]">
                      {familyLabel(comparisonJob.family)} · {comparisonJob.sample_number}/
                      {comparisonJob.target_total} ·{' '}
                      {duration(seconds(comparisonJob.sample_started_at))}
                    </p>
                  )}
                  <p className="mono text-[12px]">
                    {t('training.comparison.progress', {
                      done: comparisonJob.completed ?? 0,
                      total: comparisonJob.total ?? 0,
                    })}
                  </p>
                  <Progress
                    value={comparisonJob.completed ?? 0}
                    min={0}
                    max={comparisonJob.total ?? 16}
                    label={t('training.comparison.title')}
                    valueText={t('training.comparison.progress', {
                      done: comparisonJob.completed ?? 0,
                      total: comparisonJob.total ?? 0,
                    })}
                    tone="sig"
                  />
                  {comparisonJob.transfer && comparisonJob.phase === 'upload' && (
                    <p className="mono text-[11px]">
                      {bytes(comparisonJob.transfer.done)} / {bytes(comparisonJob.transfer.total)}
                    </p>
                  )}
                </>
              )}
              {(comparisonJob.error || comparisonJob.log_tail) && (
                <details>
                  <summary className="w-fit cursor-pointer text-[12px]">
                    {t('training.showLogs')}
                  </summary>
                  <pre className="mono mt-2 max-h-64 overflow-auto whitespace-pre-wrap text-[11px]">
                    {[comparisonJob.error, comparisonJob.log_tail].filter(Boolean).join('\n')}
                  </pre>
                </details>
              )}
            </div>
          )}
          {comparison && (
            <div className="space-y-3">
              <DataTable
                caption={t('training.comparison.title')}
                className="w-full text-left text-[12px]"
              >
                <thead>
                  <tr>
                    <Th className="py-2">{t('training.comparison.metric')}</Th>
                    <Th>{t('training.comparison.base')}</Th>
                    <Th>{t('training.comparison.fine_tuned')}</Th>
                    <Th>{t('training.comparison.change')}</Th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(comparison.deltas).map(([key, metric]) => (
                    <tr key={key} className="border-t border-[color:var(--color-rule)]">
                      <Th scope="row" className="py-2 font-normal">
                        {t(`training.comparison.metrics.${key}`)}
                      </Th>
                      <td className="mono">{(metric.baseline * 100).toFixed(2)}%</td>
                      <td className="mono">{(metric.fine_tuned * 100).toFixed(2)}%</td>
                      <td
                        className={`mono ${metric.result === 'improved' ? 'text-[color:var(--color-ok)]' : metric.result === 'regressed' ? 'text-[color:var(--color-warn)]' : ''}`}
                      >
                        {metric.delta > 0 ? '+' : ''}
                        {(metric.delta * 100).toFixed(2)} pp
                      </td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
              {comparison.training_context &&
                comparison.training_context.optimizer_steps != null && (
                  <p className="text-[12px]">
                    {t('training.comparison.trainingContext', {
                      pages: comparison.training_context.pages,
                      samples: comparison.training_context.samples,
                      steps: comparison.training_context.optimizer_steps,
                    })}
                  </p>
                )}
              {comparison.output_changes && (
                <p className="text-[12px]">
                  {t('training.comparison.outputChanges', {
                    changed: comparison.output_changes.changed,
                    total: comparison.output_changes.total,
                  })}
                </p>
              )}
              <p className="text-[11px] text-[color:var(--color-ink-3)]">
                {t('training.comparison.scope', {
                  pages: comparison.counts.layout ?? 0,
                  text: comparison.counts.text ?? 0,
                })}
              </p>
              {!comparison.counts.table && (
                <p className="text-[11px] text-[color:var(--color-ink-3)]">
                  {t('training.comparison.noTables')}
                </p>
              )}
            </div>
          )}
          {!comparing && evaluation?.error && (
            <div className="mt-2 text-[12px] text-[color:var(--color-warn)]">
              <p>
                {t(
                  prepare?.state === 'finished'
                    ? 'training.evaluationRuntimeFailed'
                    : 'training.evaluationFailed',
                )}
              </p>
              <details className="mt-1">
                <summary className="cursor-pointer font-semibold">{t('training.showLogs')}</summary>
                <pre className="mono mt-2 overflow-auto whitespace-pre-wrap text-[11px]">
                  {evaluation.error}
                </pre>
              </details>
            </div>
          )}
          {!comparison && evaluation?.aggregates && (
            <div className="mt-3 grid grid-cols-2 gap-2 border-t border-[color:var(--color-rule)] pt-2 sm:grid-cols-4">
              {[
                [t('evaluate.precision'), evaluation.aggregates.layout?.precision],
                [t('evaluate.recall'), evaluation.aggregates.layout?.recall],
                [t('evaluate.textCer'), evaluation.aggregates.text?.mean_cer],
                [t('evaluate.tablesStruct'), evaluation.aggregates.tables?.structure_ok_pct],
              ].map(([label, value]) => (
                <div key={String(label)}>
                  <div className="lbl">{label}</div>
                  <div className="mono text-[14px] font-semibold">
                    {value == null ? '—' : `${(Number(value) * 100).toFixed(1)}%`}
                  </div>
                </div>
              ))}
              <p className="col-span-full text-[11px] text-[color:var(--color-ink-3)]">
                {t('training.dashboard.evalPages', { n: evaluation.pages_evaluated ?? 0 })}
              </p>
            </div>
          )}
          {summary?.eval_token_acc != null && (
            <details className="mt-3">
              <summary className="w-fit cursor-pointer text-[12px]">
                {t('training.dashboard.trainingDiagnostics')}
              </summary>
              <div className="mt-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span>{t('training.tokenAccuracy')}</span>
                  <span className="mono">{(summary.eval_token_acc * 100).toFixed(1)}%</span>
                </div>
                <Progress
                  value={summary.eval_token_acc * 100}
                  min={0}
                  max={100}
                  label={t('training.tokenAccuracy')}
                  valueText={`${(summary.eval_token_acc * 100).toFixed(1)}%`}
                  tone="ok"
                  className="mt-1"
                />
                <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
                  {t('training.dashboard.tokenAccuracyHint')}
                </p>
              </div>
            </details>
          )}
          {runs.filter(
            (item) =>
              item.summary?.train_loss != null ||
              item.summary?.eval_loss != null ||
              item.gold_eval?.aggregate,
          ).length > 1 && (
            <details className="mt-5">
              <summary className="w-fit cursor-pointer text-[12px] font-medium text-[color:var(--color-ink-2)]">
                {t('training.dashboard.compareRuns')}
              </summary>
              <DataTable
                caption={t('training.dashboard.compareRuns')}
                className="mt-1 w-full text-[11px]"
              >
                <thead>
                  <tr className="text-left text-[color:var(--color-ink-3)]">
                    <Th className="py-1">{t('training.dashboard.run')}</Th>
                    <Th className="py-1">{t('training.trainLoss')}</Th>
                    <Th className="py-1">{t('training.evalLoss')}</Th>
                    <Th className="py-1">{t('training.tokenAccuracy')}</Th>
                    <Th className="py-1">{t('training.gold.columnExact')}</Th>
                    <Th className="py-1">{t('training.gold.columnCer')}</Th>
                  </tr>
                </thead>
                <tbody>
                  {runs
                    .filter(
                      (item) =>
                        item.summary?.train_loss != null ||
                        item.summary?.eval_loss != null ||
                        item.gold_eval?.aggregate,
                    )
                    .slice(0, 5)
                    .map((item) => (
                      <tr key={item.run_id} className="border-t border-[color:var(--color-rule)]">
                        <td className="mono py-1">{item.run_id}</td>
                        <td className="mono py-1">{item.summary?.train_loss?.toFixed(4) ?? '—'}</td>
                        <td className="mono py-1">{item.summary?.eval_loss?.toFixed(4) ?? '—'}</td>
                        <td className="mono py-1">
                          {item.summary?.eval_token_acc != null
                            ? `${(item.summary.eval_token_acc * 100).toFixed(1)}%`
                            : '—'}
                        </td>
                        <td className="mono py-1">
                          {item.gold_eval?.aggregate?.cell_exact != null
                            ? `${(item.gold_eval.aggregate.cell_exact * 100).toFixed(1)}%${item.gold_eval.complete === false ? '*' : ''}`
                            : '—'}
                        </td>
                        <td className="mono py-1">
                          {item.gold_eval?.aggregate?.cer != null
                            ? `${(item.gold_eval.aggregate.cer * 100).toFixed(1)}%`
                            : '—'}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </DataTable>
            </details>
          )}
        </Module>
      )}
    </div>
  )
}
