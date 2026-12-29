import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { scopeLabel } from '../../app/collections'
import { DataTable, Th } from '../../app/DataTable'
import { IconDownload } from '../../app/icons'
import { Badge, Module, Notice, Select, WarnNotice } from '../../app/ui'
import { useI18n } from '../../i18n'
import { apiGet, apiPost } from '../../lib/api'
import { formatShortDate } from '../../lib/dates'
import { apiUrl } from '../../lib/endpoints'
import { describeError } from '../../lib/errors'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../lib/queries'
import type { GpuInfo, PrepareStatus, TrainingRunItem, TrainingStatus } from '../../lib/types'
import { RUN_STATE_TONE, runStateLabel } from '../../lib/vocab'

interface TrainingStatusPanelProps {
  hideRunSelector?: boolean
  projectId: number | ''
  status: TrainingStatus | null
  gpuList: GpuInfo[]
  state: string
  canCleanup: boolean
  cleanupArmed: boolean
  onCleanup: () => void
  /** The chosen training runs on a remote GPU: the local GPU does not count. */
  remote?: boolean
  runs: TrainingRunItem[]
  selectedRunId: string | null
  onSelectRun: (runId: string) => void
  onResumeRun: (runId: string) => void
}

/** What the state the run ended up in really means. */
function stateNote(t: (k: string) => string, state: string): string {
  const key: Record<string, string> = {
    running: 'training.stateNoteRunning',
    finished: 'training.stateNoteFinished',
    stopped: 'training.stateNoteStopped',
    failed: 'training.stateNoteFailed',
    starting: 'training.stateNoteStarting',
  }
  return key[state] ? t(key[state]) : ''
}

function formatBytes(value: number | null | undefined): string {
  if (!value) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let amount = value
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`
}

function phaseLabel(t: (k: string) => string, phase: string | undefined): string {
  const key: Record<string, string> = {
    merge: 'training.phaseMerge',
    download: 'training.phaseDownload',
    register: 'training.phaseRegister',
    done: 'training.phaseDone',
  }
  return phase && key[phase] ? t(key[phase]) : (phase ?? '')
}

export default function TrainingStatusPanel({
  hideRunSelector = false,
  projectId,
  status,
  gpuList,
  state,
  canCleanup,
  cleanupArmed,
  onCleanup,
  remote = false,
  runs,
  selectedRunId,
  onSelectRun,
  onResumeRun,
}: TrainingStatusPanelProps) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const note = stateNote(t, state)
  const runId = status?.run?.run_id ?? ''
  const qualityRegressed = status?.run?.evaluation?.comparison?.verdict === 'regressed'
  const checkpoint = status?.run?.checkpoint ?? null
  const [prepareError, setPrepareError] = useState<string | null>(null)
  const [prepareBusy, setPrepareBusy] = useState(false)
  const [showPrepareLog, setShowPrepareLog] = useState(false)

  const canPollPrepare =
    projectId !== '' && Boolean(runId) && state === 'finished' && !checkpoint?.layout

  // The merge plan is read before the click: where it runs, what is missing, how much it weighs.
  // The button must never lead to a shell error.
  const prepareQuery = useQuery({
    queryKey: queryKeys.trainingPrepareCheckpoint(projectId === '' ? -1 : projectId, runId),
    enabled: canPollPrepare,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<PrepareStatus>(
        `/projects/${projectId}/training/prepare-checkpoint?run_id=${encodeURIComponent(runId)}`,
        { signal },
      ),
    refetchInterval: (query) => {
      if (query.state.status === 'error') return false
      return query.state.data?.job?.state === 'running' ? 2000 : false
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  const prepare = canPollPrepare ? (prepareQuery.data ?? null) : null

  useEffect(() => {
    if (!canPollPrepare) {
      setPrepareError(null)
      return
    }
    if (prepareQuery.errorUpdatedAt > prepareQuery.dataUpdatedAt && prepareQuery.error) {
      setPrepareError(describeError(prepareQuery.error).messaggio)
    } else if (prepareQuery.dataUpdatedAt > 0 && !prepareQuery.isError) {
      setPrepareError(null)
    }
  }, [
    canPollPrepare,
    prepareQuery.dataUpdatedAt,
    prepareQuery.error,
    prepareQuery.errorUpdatedAt,
    prepareQuery.isError,
  ])

  const startPrepare = async () => {
    if (projectId === '' || !runId) return
    setPrepareBusy(true)
    setPrepareError(null)
    try {
      const out = await apiPost<PrepareStatus>(
        `/projects/${projectId}/training/prepare-checkpoint`,
        {
          run_id: runId,
        },
      )
      queryClient.setQueryData(queryKeys.trainingPrepareCheckpoint(projectId, runId), out)
      void prepareQuery.refetch()
    } catch (e) {
      setPrepareError(describeError(e).messaggio)
    } finally {
      setPrepareBusy(false)
    }
  }

  const latestRun = runs[0]?.run_id
  const selected = runs.find((item) => item.run_id === selectedRunId)
  const job = prepare?.job
  const plan = prepare?.plan
  const model = prepare?.model
  const jobRunning = job?.state === 'running'
  const jobFinished = job?.state === 'finished' || Boolean(model)
  const checkpointExportUrl =
    projectId !== '' && runId && checkpoint
      ? apiUrl(
          `/projects/${projectId}/training/runs/${encodeURIComponent(runId)}/checkpoint/export`,
        )
      : null

  return (
    <div className="space-y-3">
      <Module
        tab={t(hideRunSelector ? 'training.postRun' : 'training.stateTab')}
        aux={
          !hideRunSelector &&
          status?.run?.run_id && <span className="mono text-[11px]">{status.run.run_id}</span>
        }
      >
        {!hideRunSelector && runs.length > 0 && (
          <div className="mb-3 border-b border-[color:var(--color-rule)] pb-2">
            <span className="lbl">{t('training.runHistory')}</span>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <Select
                  ariaLabel={t('training.runHistory')}
                  value={selectedRunId ?? ''}
                  onChange={onSelectRun}
                  className="fld w-full"
                  options={runs.map((item) => ({
                    value: item.run_id,
                    label: `${formatShortDate(item.started_at, locale) || item.run_id} · ${item.adapter_id ?? item.run_id} · ${runStateLabel(item.state)}${item.collection_scope?.kind === 'collections' ? ` · ${scopeLabel(item.collection_scope)}` : ''}`,
                  }))}
                />
              </div>
              {selectedRunId && selectedRunId !== latestRun && checkpoint && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onResumeRun(selectedRunId)}
                >
                  {t('training.resumeThisRun')}
                </button>
              )}
            </div>
            {selected && selected.adapter_id && (
              <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
                {t('training.runHistoryHint', {
                  adapter: selected.adapter_id,
                  state: runStateLabel(selected.state),
                })}{' '}
                {t('scope.trainedOn', { scope: scopeLabel(selected.collection_scope) })}
              </p>
            )}
          </div>
        )}

        {!hideRunSelector && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={RUN_STATE_TONE[state] ?? 'neutral'}>{runStateLabel(state)}</Badge>
              {status?.run?.exit_code != null && state === 'failed' && (
                <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                  exit {status.run.exit_code}
                </span>
              )}
            </div>
            {note && (
              <p className="mt-1.5 max-w-[80ch] text-[12px] text-[color:var(--color-ink-2)]">
                {note}
              </p>
            )}
          </>
        )}

        {state === 'finished' && (
          <div className="space-y-4">
            <details>
              <summary className="w-fit cursor-pointer text-[12px] text-[color:var(--color-ink-2)]">
                {t('training.weightsLocal')}
              </summary>
              {checkpoint ? (
                <>
                  <p className="mono mt-1 break-all text-[11px]" title={checkpoint.path}>
                    {checkpoint.path}
                  </p>
                  <p className="text-[11px] text-[color:var(--color-ink-3)]">
                    {t('training.weightsSize', { size: formatBytes(checkpoint.bytes) })}
                    {checkpoint.merged_path
                      ? ` · ${t('training.mergedSize', { size: formatBytes(checkpoint.merged_bytes) })}`
                      : ''}
                  </p>
                </>
              ) : (
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {t('training.noCheckpoint')}
                </p>
              )}
            </details>

            {checkpoint?.layout ? (
              <div>
                <Notice tone="ok">{t('training.layoutCheckpointReady')}</Notice>
                {checkpointExportUrl && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <a href={checkpointExportUrl} download className="btn no-underline">
                      <IconDownload size={13} />
                      {t('training.downloadCheckpoint')}
                    </a>
                  </div>
                )}
                {(
                  [
                    ['eval_base', 'training.layoutEvalBase'],
                    ['eval_trained', 'training.layoutEvalTrained'],
                  ] as const
                ).map(([key, label]) => {
                  const metrics = checkpoint[key]?.metrics
                  return (
                    <p key={key} className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">
                      {t(label)}:{' '}
                      {metrics
                        ? Object.entries(metrics)
                            .map(([name, value]) => `${name} ${Number(value).toFixed(3)}`)
                            .join(' · ')
                        : t('training.layoutEvalMissing')}
                    </p>
                  )
                })}
              </div>
            ) : (
              <div>
                {jobRunning ? (
                  <Notice tone="neutral">
                    <span>{t('training.preparingCheckpoint')}</span>{' '}
                    <span className="text-[color:var(--color-ink-2)]">
                      {phaseLabel(t, job?.phase)}
                    </span>
                  </Notice>
                ) : jobFinished && model ? (
                  <>
                    <Notice tone={qualityRegressed ? 'warn' : 'ok'}>
                      {t(
                        qualityRegressed
                          ? 'training.modelSavedForReview'
                          : 'training.modelRegistered',
                        { name: model.display_name ?? model.id },
                      )}
                    </Notice>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Link
                        to={`/models?modello=${encodeURIComponent(model.id)}&passo=dove`}
                        className={`btn ${qualityRegressed ? '' : 'btn-primary'} no-underline`}
                      >
                        {t(qualityRegressed ? 'training.reviewModel' : 'training.serveModel')}
                      </Link>
                      {checkpointExportUrl && (
                        <a href={checkpointExportUrl} download className="btn no-underline">
                          <IconDownload size={13} />
                          {t('training.downloadCheckpoint')}
                        </a>
                      )}
                    </div>
                    {!status?.run?.comparison_job && !status?.run?.evaluation?.comparison && (
                      <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
                        {t('training.serveThenEvaluate')}
                      </p>
                    )}
                  </>
                ) : plan && !plan.ready ? (
                  <div className="space-y-2">
                    <WarnNotice title={t('training.prepareBlocked')}>
                      <ul className="list-disc space-y-1 pl-4">
                        {plan.blockers.map((blocker) => (
                          <li key={blocker}>{blocker}</li>
                        ))}
                      </ul>
                    </WarnNotice>
                    {checkpointExportUrl && (
                      <div className="flex flex-wrap gap-2">
                        <a href={checkpointExportUrl} download className="btn no-underline">
                          <IconDownload size={13} />
                          {t('training.downloadCheckpoint')}
                        </a>
                      </div>
                    )}
                  </div>
                ) : prepareError && !plan ? null : (
                  <>
                    <p className="text-[12px] text-[color:var(--color-ink-2)]">
                      {plan?.mode === 'remote'
                        ? t('training.prepareRemote')
                        : plan?.mode === 'local'
                          ? t('training.prepareLocal')
                          : t('training.prepareRegister')}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void startPrepare()}
                        disabled={prepareBusy || !plan?.ready}
                      >
                        {prepareBusy
                          ? t('training.preparingCheckpoint')
                          : plan?.needs_merge
                            ? t('training.prepareCheckpoint')
                            : t('training.registerCheckpoint')}
                      </button>
                      {checkpointExportUrl && (
                        <a href={checkpointExportUrl} download className="btn no-underline">
                          <IconDownload size={13} />
                          {t('training.downloadCheckpoint')}
                        </a>
                      )}
                      {prepare?.model && <Badge tone="ok">{prepare.model.display_name}</Badge>}
                    </div>
                    {plan?.local_toolchain &&
                      !plan.local_toolchain.available &&
                      plan.mode === 'local' && (
                        <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
                          {plan.local_toolchain.hint}
                        </p>
                      )}
                  </>
                )}
                {prepareError && <Notice tone="warn">{prepareError}</Notice>}
                {job?.state === 'failed' && (
                  <WarnNotice title={t('training.prepareFailed')}>
                    {job.error && <p className="mono break-words text-[12px]">{job.error}</p>}
                  </WarnNotice>
                )}
                {(jobRunning || job?.state === 'failed') && prepare?.log_tail && (
                  <div className="mt-2">
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-expanded={showPrepareLog}
                      aria-controls="training-prepare-log"
                      onClick={() => setShowPrepareLog((visible) => !visible)}
                    >
                      {showPrepareLog ? t('training.hideLogs') : t('training.prepareLog')}
                    </button>
                    {showPrepareLog && (
                      <pre
                        id="training-prepare-log"
                        className="mono mt-2 max-h-48 overflow-auto bg-[color:var(--color-fill)] p-2 text-2xs leading-relaxed"
                      >
                        {job?.error ? `${job.error}\n\n` : ''}
                        {prepare.log_tail}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {state === '—' && (
          <p className="mt-1.5 text-[12px] text-[color:var(--color-ink-2)]">
            {t('training.noRun')}
          </p>
        )}
        {canCleanup && !jobRunning && (
          <div className="mt-3 border-t border-[color:var(--color-rule)] pt-2">
            <button type="button" className="btn btn-sm" onClick={onCleanup}>
              {cleanupArmed ? t('training.confirmCleanupRemote') : t('training.cleanupRemote')}
            </button>
            <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
              {t(
                status?.run?.checkpoint ? 'training.cleanupRemoteNote' : 'training.cleanupOnlyCopy',
              )}
            </p>
          </div>
        )}
      </Module>

      {/* No local GPU is not an alarm: training has its remote way at step 1, and the panel says
          so instead of sending the user elsewhere. */}
      {remote ? null : gpuList.length === 0 ? (
        <WarnNotice title={t('training.noGpuTitle')}>
          <p>{t('training.noGpuBody', { cmd: 'nvidia-smi' })}</p>
          <p className="mt-1.5">
            <b className="font-semibold">{t('errors.whatToDo')}</b>
            {t('training.noGpuAction')}
          </p>
        </WarnNotice>
      ) : (
        <Module tab={t('training.gpuTab')} quiet flush>
          <DataTable caption={t('training.gpuTab')} className="w-full border-collapse text-[12px]">
            <thead className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]">
              <tr>
                <Th className="px-2 py-1 text-left text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                  {t('training.dev')}
                </Th>
                <Th className="px-2 py-1 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                  {t('training.mem')}
                </Th>
                <Th className="px-2 py-1 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                  {t('training.usage')}
                </Th>
                <Th className="px-2 py-1 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                  {t('training.temp')}
                </Th>
              </tr>
            </thead>
            <tbody className="ruled">
              {gpuList.map((g) => (
                <tr key={g.index}>
                  <td className="px-2 py-1">
                    <span className="mono text-[11px] text-[color:var(--color-ink-3)]">
                      {g.index}
                    </span>{' '}
                    {g.name}
                  </td>
                  <td className="mono px-2 py-1 text-right">
                    {g.memory_used} / {g.memory_total} MB
                  </td>
                  <td className="mono px-2 py-1 text-right">{g.utilization}%</td>
                  <td className="mono px-2 py-1 text-right">{g.temp}°C</td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </Module>
      )}
    </div>
  )
}
