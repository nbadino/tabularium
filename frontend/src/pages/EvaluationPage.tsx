import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import { scopeLabel } from '../app/collections'
import { DataTable, Th } from '../app/DataTable'
import { IconEvaluate, IconPlayground } from '../app/icons'
import { setInference, testInferenceConnection, useInference } from '../app/inference'
import { useModelNames } from '../app/models/names'
import { PipelineStrip } from '../app/PipelineView'
import { buildPipeline, usePipelineState } from '../app/pipeline'
import { projectPath } from '../app/projectPaths'
import { TextDiffPanel } from '../app/TextDiffPanel'
import {
  Collapsible,
  ErrorNotice,
  Field,
  Module,
  Notice,
  PageHeader,
  Progress,
  Select,
  SkeletonLines,
  WarnNotice,
} from '../app/ui'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { downloadCsv, formatEvaluationCsv, pageTextSummary } from '../lib/csvExport'
import { API_BASE } from '../lib/endpoints'
import { describeError } from '../lib/errors'
import { evaluationHeadline } from '../lib/evaluationHeadline'
import { pageLabel } from '../lib/pageLabel'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { EvalPage, EvalReport } from '../lib/types'
import { pages } from '../lib/vocab'

type EvalStatus = {
  state: 'idle' | 'running' | 'cancelling' | 'done' | 'cancelled' | 'error'
  report?: EvalReport | null
  error?: string | null
}

const pct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`)
const num = (v: number | null | undefined, d = 3) => (v == null ? '—' : v.toFixed(d))

/** A measure, with its meaning beside it: a number alone teaches nothing. */
function Metric({
  tab,
  value,
  sub,
  meaning,
}: {
  tab: string
  value: string
  sub?: string
  meaning?: string
}) {
  return (
    <Module tab={tab} quiet>
      <div className="mono text-[24px] font-semibold leading-none">{value}</div>
      {sub && <p className="mono mt-1 text-[11px] text-[color:var(--color-ink-3)]">{sub}</p>}
      {meaning && (
        <p className="mt-1 text-[11px] leading-snug text-[color:var(--color-ink-2)]">{meaning}</p>
      )}
    </Module>
  )
}

export default function EvaluationPage() {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const [projectId, setProjectId] = useState<number | ''>('')
  const inference = useInference()
  const nameOf = useModelNames()
  const [withText, setWithText] = useState(true)
  const [running, setRunning] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [report, setReport] = useState<EvalReport | null>(null)
  const [selPage, setSelPage] = useState<EvalPage | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [startingModel, setStartingModel] = useState(false)
  const [localStartPolling, setLocalStartPolling] = useState(false)
  const [localStartAllowed, setLocalStartAllowed] = useState(false)
  const localStartAttemptsRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let active = true
    setLocalStartAllowed(false)
    apiGet<{ items: { adapter_id: string; local?: { runnable: boolean } }[] }>('/models')
      .then(({ items }) => {
        if (active)
          setLocalStartAllowed(
            items.find((item) => item.adapter_id === inference.adapterId)?.local?.runnable === true,
          )
      })
      .catch(() => {
        /* Keep model setup available when runtime capabilities cannot be loaded. */
      })
    return () => {
      active = false
    }
  }, [inference.adapterId])

  const onProject = (pid: number | '') => {
    setProjectId(pid)
    writeActiveProject(pid === '' ? null : pid)
    setRunning(false)
    setCancelling(false)
    setCancelled(false)
    setReport(null)
    setSelPage(null)
  }

  const routeProjectId = useRouteProjectId()

  const projects = useProjects(onProject, setError)

  const modelCheckQuery = useQuery({
    queryKey: queryKeys.inferenceTest(inference.url, inference.model, inference.adapterId),
    queryFn: async ({ signal }) => {
      try {
        const health = await testInferenceConnection(
          {
            url: inference.url,
            model: inference.model,
            adapterId: inference.adapterId,
          },
          signal,
        )
        setInference({
          available: health.ok,
          latencyMs: health.latency_ms ?? null,
          modelsAvailable: health.models_available ?? [],
          error: health.error ?? null,
        })
        return health
      } catch (e) {
        if (signal.aborted || (e instanceof Error && e.name === 'AbortError')) throw e
        const msg = describeError(e).messaggio
        setInference({ available: false, error: msg })
        return {
          ok: false,
          url: inference.url,
          model: inference.model,
          models_available: [],
          latency_ms: null,
          error: msg,
        }
      }
    },
    // Stop periodic live probing once the endpoint is reachable and idle; Layout's shared
    // inference query tracks steady-state health, and focus/manual refresh re-probes on demand.
    refetchInterval: (query) =>
      startingModel || query.state.data?.ok === false || !inference.available ? 15_000 : false,
    ...POLLING_QUERY_DEFAULTS,
  })
  const checkingModel = modelCheckQuery.isFetching
  const refreshModel = async () => {
    await modelCheckQuery.refetch()
  }

  const localStartQuery = useQuery({
    queryKey: queryKeys.evaluationLocalStart(inference.adapterId, inference.url, inference.model),
    enabled: localStartPolling,
    retry: false,
    queryFn: async ({ signal }) => {
      localStartAttemptsRef.current += 1
      return testInferenceConnection(
        {
          url: inference.url,
          model: inference.model,
          adapterId: inference.adapterId,
        },
        signal,
      )
    },
    refetchInterval: (query) => {
      if (!localStartPolling) return false
      if (query.state.status === 'error') return false
      if (query.state.data?.ok) return false
      if (localStartAttemptsRef.current >= 150) return false
      return 2000
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    if (!localStartPolling) return
    if (localStartQuery.errorUpdatedAt > localStartQuery.dataUpdatedAt && localStartQuery.error) {
      setError(localStartQuery.error)
      setLocalStartPolling(false)
      setStartingModel(false)
      return
    }
    const health = localStartQuery.data
    if (!health || localStartQuery.dataUpdatedAt === 0) return
    if (health.ok) {
      setInference({
        available: true,
        latencyMs: health.latency_ms ?? null,
        error: null,
        modelsAvailable: health.models_available ?? [],
      })
      void queryClient.invalidateQueries({ queryKey: queryKeys.inference })
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inferenceTest(inference.url, inference.model, inference.adapterId),
      })
      setLocalStartPolling(false)
      setStartingModel(false)
    } else if (localStartAttemptsRef.current >= 150) {
      setLocalStartPolling(false)
      setStartingModel(false)
    }
  }, [
    localStartPolling,
    localStartQuery.data,
    localStartQuery.dataUpdatedAt,
    localStartQuery.error,
    localStartQuery.errorUpdatedAt,
    inference.adapterId,
    inference.model,
    inference.url,
    queryClient,
  ])

  const startLocalModel = async () => {
    setStartingModel(true)
    setLocalStartPolling(false)
    localStartAttemptsRef.current = 0
    setError(null)
    try {
      await apiPost(`/models/${encodeURIComponent(inference.adapterId)}/serve/start`, {})
      if (!mountedRef.current) return
      // The outcome of an earlier start must not end this one.
      queryClient.removeQueries({
        queryKey: queryKeys.evaluationLocalStart(
          inference.adapterId,
          inference.url,
          inference.model,
        ),
      })
      setLocalStartPolling(true)
    } catch (e) {
      if (!mountedRef.current) return
      setError(e)
      setStartingModel(false)
    }
  }

  const run = async () => {
    if (projectId === '') return
    const health = await testInferenceConnection({
      url: inference.url,
      model: inference.model,
      adapterId: inference.adapterId,
    }).catch((e) => ({ ok: false, error: describeError(e).messaggio }))
    if (!health.ok) {
      setInference({ available: false, error: health.error ?? null })
      setError(new Error(t('evaluate.modelUnreachableBody', { url: inference.url })))
      return
    }
    setError(null)
    setCancelling(false)
    setCancelled(false)
    setReport(null)
    setSelPage(null)
    try {
      await apiPost(`/projects/${projectId}/evaluate`, {
        server_url: inference.url.trim() || null,
        model: inference.model.trim() || null,
        with_text: withText,
        limit: 50,
      })
      // The cached status is still the one before this run: replace it, or it would end the run
      // on screen and bring the old report back until the next poll.
      const queryKey = queryKeys.evaluationStatus(projectId)
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData<EvalStatus>(queryKey, { state: 'running' })
      setRunning(true)
      void queryClient.invalidateQueries({ queryKey })
    } catch (e) {
      setError(e)
    }
  }

  const cancel = async () => {
    if (projectId === '' || cancelling) return
    setCancelling(true)
    try {
      const next = await apiPost<EvalStatus>(`/projects/${projectId}/evaluate/cancel`, {})
      const queryKey = queryKeys.evaluationStatus(projectId)
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData<EvalStatus>(queryKey, next ?? { state: 'cancelling' })
      void queryClient.invalidateQueries({ queryKey })
    } catch (e) {
      setError(e)
      setCancelling(false)
    }
  }

  // The evaluation is a background job (exact TEDS on large tables takes seconds per
  // table): poll its status, and pick up a run or a report that outlived a page refresh.
  const evalStatusQuery = useQuery({
    queryKey: queryKeys.evaluationStatus(projectId === '' ? -1 : projectId),
    enabled: projectId !== '',
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<EvalStatus>(`/projects/${projectId}/evaluate/status`, { signal }),
    refetchInterval: (query) => {
      if (query.state.status === 'error') return false
      const state = query.state.data?.state
      return running || cancelling || state === 'running' || state === 'cancelling' ? 2000 : false
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    if (projectId === '') return
    if (evalStatusQuery.errorUpdatedAt > evalStatusQuery.dataUpdatedAt && evalStatusQuery.error) {
      if (running) {
        setError(evalStatusQuery.error)
        setRunning(false)
        setCancelling(false)
      }
      return
    }
    const status = evalStatusQuery.data
    if (!status || evalStatusQuery.dataUpdatedAt === 0) return
    if (status.state === 'running') {
      if (!running) setRunning(true)
      if (cancelling) setCancelling(false)
      if (cancelled) setCancelled(false)
      return
    }
    if (status.state === 'cancelling') {
      if (!running) setRunning(true)
      if (!cancelling) setCancelling(true)
      if (cancelled) setCancelled(false)
      return
    }
    if (status.state === 'cancelled') {
      setRunning(false)
      setCancelling(false)
      setCancelled(true)
      return
    }
    if (status.state === 'done' && status.report) {
      setCancelled(false)
      setCancelling(false)
      const next = status.report
      setReport(next)
      // The status is read again on focus: the page being looked at stays open.
      setSelPage(
        (cur) => next.pages.find((p) => p.page_id === cur?.page_id) ?? next.pages[0] ?? null,
      )
    } else if (status.state === 'error' && running) {
      setCancelled(false)
      setCancelling(false)
      setError(new Error(status.error ?? ''))
    } else {
      setCancelling(false)
      setCancelled(false)
    }
    setRunning(false)
  }, [
    projectId,
    running,
    cancelling,
    cancelled,
    evalStatusQuery.data,
    evalStatusQuery.dataUpdatedAt,
    evalStatusQuery.error,
    evalStatusQuery.errorUpdatedAt,
  ])

  const project = projects.find((p) => p.id === projectId) ?? null
  const { workflow, dataset, training } = usePipelineState(projectId === '' ? null : projectId, {
    runs: false,
  })
  const stages = buildPipeline({ project, workflow, dataset, training })
  const trainingReady = workflow?.has_finished_training === true
  const inferenceReady = inference.enabled && inference.available
  // The truth is the approved pages, not the training: measuring the starting model on one's own
  // corpus is the reference fine-tuning must beat, and it also serves to choose among the models
  // in the catalog.
  const goldPages = workflow?.approved_pages ?? 0
  const goldReady = goldPages > 0
  const heldOutReady = !trainingReady || (dataset?.report?.pages.val ?? 0) > 0

  const a = report?.aggregates

  const exportCsv = () => {
    if (!report) return
    const csv = formatEvaluationCsv(report.pages)
    downloadCsv(`evaluation-project-${report.project_id}.csv`, csv)
  }

  return (
    <div className="p-3">
      <PageHeader
        title={t('evaluate.title')}
        aux={
          projectId !== '' || (report && report.pages.length > 0) ? (
            <div className="flex flex-wrap items-center gap-2">
              {report && report.pages.length > 0 && (
                <button type="button" className="btn btn-sm" onClick={exportCsv}>
                  {t('evaluate.exportCsv')}
                </button>
              )}
              {projectId !== '' && (
                <Link
                  to={projectPath(Number(projectId), 'fine-tuning/compare')}
                  className="btn btn-sm no-underline"
                >
                  {t('benchmark.title')}
                </Link>
              )}
            </div>
          ) : undefined
        }
      />

      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      {projectId !== '' && goldReady && <PipelineStrip stages={stages} here="evaluate" />}

      {!inference.enabled && (
        <div className="mb-3 flex items-center justify-between border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px] text-[color:var(--color-ink-2)]">
          <span>{t('cloud.card.inferenceDisabledNotice')}</span>
          {/* Model and destination are chosen in the same flow, from the Models page. */}
          <Link to="/models" className="btn btn-sm">
            {inference.model ? t('recognition.changeModel') : t('recognition.chooseModel')}
          </Link>
        </div>
      )}

      <div className="mb-3">
        <Module tab={t('evaluate.run')}>
          <div className="grid gap-3 sm:grid-cols-2">
            {routeProjectId == null && (
              <Field label={t('evaluate.project')}>
                <Select
                  value={projectId === '' ? '' : String(projectId)}
                  onChange={(v) => onProject(v === '' ? '' : Number(v))}
                  ariaLabel={t('evaluate.project')}
                  className="fld"
                  options={[
                    { value: '', label: t('common.chooseProject') },
                    ...projects.map((p) => ({ value: String(p.id), label: p.name })),
                  ]}
                />
              </Field>
            )}
            <div className="flex items-end pb-1.5">
              <label className="flex cursor-pointer items-center gap-2 text-[12px]">
                <input
                  type="checkbox"
                  checked={withText}
                  onChange={(e) => setWithText(e.target.checked)}
                />
                {t('evaluate.withText')}
              </label>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[color:var(--color-rule)] pt-2 text-[12px]">
            <span className="lbl !mb-0">{t('recognition.computeProfile')}</span>
            <strong title={inference.model || undefined}>
              {nameOf(inference.adapterId) ?? (inference.model || '—')}
            </strong>
            <span className="text-[color:var(--color-ink-2)]">
              ·{' '}
              {inference.provider
                ? t(`recognition.provider.${inference.provider}`)
                : t('recognition.locationLocal')}
            </span>
            <Link to="/models" className="font-semibold no-underline">
              {inference.model ? t('recognition.changeModel') : t('recognition.chooseModel')}
            </Link>
          </div>
          {projectId !== '' && workflow && !goldReady && (
            <Notice tone="warn">
              <span>{t('evaluate.needsGold')}</span>{' '}
              <Link
                to={
                  workflow.next_page
                    ? projectPath(Number(projectId), 'studio', { page: workflow.next_page.id })
                    : projectPath(Number(projectId), 'studio')
                }
                className="font-semibold underline underline-offset-2"
              >
                {t('dataset.material.openStudio')}
              </Link>
            </Notice>
          )}
          {projectId !== '' && goldReady && !trainingReady && (
            <Notice>{t('evaluate.baselineNote', { n: goldPages })}</Notice>
          )}
          {projectId !== '' && trainingReady && !heldOutReady && (
            <Notice tone="warn">
              {t('evaluate.needsHeldOut')}{' '}
              <Link
                to={projectPath(Number(projectId), 'fine-tuning/data')}
                className="font-semibold underline underline-offset-2"
              >
                {t('pipeline.steps.datasetAction')}
              </Link>
            </Notice>
          )}
          {inference.enabled && !inferenceReady && (
            <WarnNotice
              title={t('evaluate.modelUnreachableTitle', {
                model: nameOf(inference.adapterId) ?? inference.model,
              })}
            >
              <p>{t('evaluate.modelUnreachableBody', { url: inference.url })}</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {inference.provider === 'local' && localStartAllowed && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void startLocalModel()}
                    disabled={startingModel || checkingModel}
                  >
                    {startingModel ? t('evaluate.startingModel') : t('evaluate.startModel')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void refreshModel()}
                  disabled={checkingModel}
                >
                  {t('evaluate.recheckModel')}
                </button>
              </div>
            </WarnNotice>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void run()}
              disabled={
                running ||
                checkingModel ||
                projectId === '' ||
                !goldReady ||
                !heldOutReady ||
                !inferenceReady
              }
              className="btn btn-primary"
            >
              <IconPlayground size={13} />
              {running ? t('evaluate.running') : t('evaluate.runBtn')}
            </button>
            {running && (
              <button
                type="button"
                onClick={() => void cancel()}
                disabled={cancelling}
                className="btn"
              >
                {cancelling ? t('evaluate.cancelling') : t('evaluate.cancel')}
              </button>
            )}
          </div>
          {running && (
            <div className="mt-3 max-w-[80ch]">
              <Progress indeterminate label={t('evaluate.running')} />
              <p role="status" className="mt-2 text-[12px] text-[color:var(--color-ink-2)]">
                {cancelling ? t('evaluate.cancellingNote') : t('evaluate.runningNote')}
              </p>
            </div>
          )}
          {cancelled && !running && (
            <div className="mt-2">
              <Notice>{t('evaluate.cancelledNote')}</Notice>
            </div>
          )}
        </Module>
      </div>

      {report && a && (
        <div className="space-y-3">
          {/* Three plain answers first; the full metrics are one click away. */}
          <section
            aria-label={t('evaluate.headlineTitle')}
            className="grid gap-4 border-y border-[color:var(--color-rule)] py-4 sm:grid-cols-3"
          >
            {evaluationHeadline(a).map((item) => (
              <div key={item.key}>
                <div className="text-[28px] font-bold leading-none tracking-[-0.02em]">
                  {item.value.toLocaleString(locale, { maximumFractionDigits: 1 })}%
                </div>
                <div className="mt-1 text-[13px] font-semibold">
                  {t(`evaluate.headline.${item.key}`)}
                </div>
                <div className="text-[12px] text-[color:var(--color-ink-2)]">
                  {t(`evaluate.headline.${item.key}Hint`)}
                </div>
              </div>
            ))}
          </section>
          {report.collection_scope?.kind === 'collections' && (
            <p className="text-[12px] text-[color:var(--color-ink-2)]">
              {t('scope.measuredOn', { scope: scopeLabel(report.collection_scope) })}
            </p>
          )}
          <p className="text-[12px] text-[color:var(--color-ink-2)]">
            {t('evaluate.compareHint')}{' '}
            <Link
              to={projectPath(Number(projectId), 'fine-tuning/compare')}
              className="font-semibold underline underline-offset-2"
            >
              {t('evaluate.compareLink')}
            </Link>
          </p>
          <Collapsible tab={t('evaluate.details')} quiet>
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <Metric
                  tab={t('evaluate.pagesEvaluated')}
                  value={String(report.pages_evaluated)}
                  sub={t(
                    report.scope === 'all_approved' ? 'evaluate.ofApproved' : 'evaluate.ofVal',
                    { n: report.val_pages },
                  )}
                />
                <Metric
                  tab={t('evaluate.precision')}
                  value={pct(a.layout.precision)}
                  sub={t('evaluate.precisionSub', {
                    matched: a.layout.matched,
                    total: a.layout.n_pred,
                  })}
                  meaning={t('evaluate.precisionMeaning')}
                />
                <Metric
                  tab={t('evaluate.recall')}
                  value={pct(a.layout.recall)}
                  sub={t('evaluate.recallSub', { n: a.layout.n_gt })}
                  meaning={t('evaluate.recallMeaning')}
                />
                <Metric
                  tab={t('evaluate.order')}
                  value={num(a.order.mean_levenshtein_norm)}
                  sub={t('evaluate.orderSub', { pct: pct((a.order.exact_pct ?? 0) / 100) })}
                  meaning={t('evaluate.orderMeaning')}
                />
                <Metric
                  tab={t('evaluate.textCer')}
                  value={num(a.text.mean_cer)}
                  sub={t('evaluate.textCerSub', { n: a.text.n, wer: num(a.text.mean_wer) })}
                  meaning={t('evaluate.textCerMeaning')}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {a.layout_strict?.f1 != null && (
                  <Metric
                    tab={t('evaluate.strictF1')}
                    value={pct(a.layout_strict.f1)}
                    sub={t('evaluate.strictF1Sub', {
                      matched: a.layout_strict.matched,
                      gt: a.layout_strict.n_gt,
                      pred: a.layout_strict.n_pred,
                    })}
                    meaning={t('evaluate.strictF1Meaning')}
                  />
                )}
                <Metric
                  tab={t('evaluate.iou')}
                  value={num(a.layout.mean_iou_of_matched)}
                  meaning={t('evaluate.iouMeaning')}
                />
                <Metric
                  tab={t('evaluate.tablesStruct')}
                  value={
                    a.tables?.structure_ok_pct == null ? '—' : pct(a.tables.structure_ok_pct / 100)
                  }
                  sub={`n=${a.tables?.n ?? 0}`}
                  meaning={t('evaluate.tablesStructMeaning')}
                />
                <Metric
                  tab={t('evaluate.tablesText')}
                  value={num(a.tables?.mean_cell_cer)}
                  meaning={t('evaluate.tablesTextMeaning')}
                />
              </div>

              {a.layout_strict?.per_label && Object.keys(a.layout_strict.per_label).length > 0 && (
                <Module tab={t('evaluate.perLabel')} quiet flush>
                  <DataTable caption={t('evaluate.perLabel')} className="w-full text-[12px]">
                    <thead>
                      <tr className="text-left text-[color:var(--color-ink-3)]">
                        <Th className="px-2 py-1 font-normal">{t('evaluate.perLabelLabel')}</Th>
                        <Th className="px-2 py-1 text-right font-normal">F1</Th>
                        <Th className="px-2 py-1 text-right font-normal">
                          {t('evaluate.perLabelFound')}
                        </Th>
                        <Th className="px-2 py-1 text-right font-normal">
                          {t('evaluate.perLabelInvented')}
                        </Th>
                      </tr>
                    </thead>
                    <tbody className="mono">
                      {Object.entries(a.layout_strict.per_label)
                        .sort(([, x], [, y]) => y.n_gt - x.n_gt)
                        .map(([label, m]) => (
                          <tr key={label} className="border-t border-[color:var(--color-rule)]">
                            <td className="px-2 py-1">{label}</td>
                            <td className="px-2 py-1 text-right">{pct(m.f1)}</td>
                            <td className="px-2 py-1 text-right">
                              {m.matched}/{m.n_gt}
                            </td>
                            <td className="px-2 py-1 text-right">{m.n_pred - m.matched}</td>
                          </tr>
                        ))}
                    </tbody>
                  </DataTable>
                  <p className="px-2 py-1.5 text-[11px] text-[color:var(--color-ink-2)]">
                    {t('evaluate.perLabelMeaning')}
                  </p>
                </Module>
              )}
            </div>
          </Collapsible>

          {report.warnings.length > 0 && (
            <WarnNotice title={tn('common.warningsCount', report.warnings.length)}>
              <ul className="list-inside list-disc space-y-0.5">
                {report.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </WarnNotice>
          )}

          <div className="grid gap-3 lg:grid-cols-2">
            <Module
              tab={t('evaluate.valPages')}
              quiet
              flush
              aux={<span>{pages(report.pages.length)}</span>}
            >
              <ul className="ruled max-h-[28rem] overflow-y-auto">
                {report.pages.map((p) => {
                  const summary = pageTextSummary(p)
                  return (
                    <li key={p.page_id}>
                      <button
                        type="button"
                        onClick={() => setSelPage(p)}
                        aria-pressed={selPage?.page_id === p.page_id}
                        className={`flex w-full items-center gap-2 px-2 py-1 text-left text-[12px] ${
                          selPage?.page_id === p.page_id
                            ? 'bg-[color:var(--color-sig-wash)] font-semibold'
                            : 'hover:bg-[color:var(--color-fill)]'
                        }`}
                      >
                        <span className="mono min-w-0 flex-1 truncate">{pageLabel(p)}</span>
                        {p.error ? (
                          <span className="shrink-0 text-[color:var(--color-sig-text)]">
                            {t('evaluate.error')}
                          </span>
                        ) : (
                          <span className="mono flex shrink-0 items-center gap-2 text-[color:var(--color-ink-2)]">
                            <span>
                              {p.layout.matched}/{p.layout.n_gt}{' '}
                              {t('evaluate.ordShort', { n: p.order.levenshtein_norm.toFixed(2) })}
                            </span>
                            {summary.meanCer != null && (
                              <span
                                className={`rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[11px] ${
                                  summary.meanCer > 0
                                    ? 'bg-[color:var(--color-sig-wash)] text-[color:var(--color-sig-text)]'
                                    : 'bg-[color:var(--color-ok-wash)] text-[color:var(--color-ok)]'
                                }`}
                              >
                                {t('evaluate.cerShort', { n: summary.meanCer.toFixed(3) })}
                              </span>
                            )}
                          </span>
                        )}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </Module>

            {selPage && (selPage.gt_items?.length || selPage.pred_items?.length) ? (
              <Module
                tab={t('evaluate.overlay')}
                quiet
                aux={<span className="mono truncate">{pageLabel(selPage)}</span>}
              >
                <PageOverlay
                  pageId={selPage.page_id}
                  gt={selPage.gt_items ?? []}
                  pred={selPage.pred_items ?? []}
                />
              </Module>
            ) : (
              <Module tab={t('evaluate.overlay')} quiet>
                <div className="flex flex-col items-start gap-2 py-4">
                  <IconEvaluate size={22} />
                  <p className="text-[12px] text-[color:var(--color-ink-2)]">
                    {t('evaluate.overlayEmpty')}
                  </p>
                </div>
              </Module>
            )}
          </div>

          {selPage && selPage.text && selPage.text.length > 0 && (
            <TextDiffPanel blocks={selPage.text} title={t('evaluate.textRec')} />
          )}

          {selPage && selPage.actions && selPage.actions.length > 0 && (
            <WarnNotice title={t('evaluate.suggestedActions')}>
              <ul className="list-inside list-disc space-y-0.5">
                {selPage.actions.map((action) => (
                  <li key={action}>{action}</li>
                ))}
              </ul>
            </WarnNotice>
          )}
        </div>
      )}
    </div>
  )
}

function PageOverlay({
  pageId,
  gt,
  pred,
}: {
  pageId: number
  gt: Array<{ bbox: number[]; label: string }>
  pred: Array<{ bbox: number[]; label: string }>
}) {
  const { t } = useI18n()
  const [img, setImg] = useState<{ w: number; h: number } | null>(null)
  useEffect(() => {
    setImg(null)
    const im = new Image()
    im.onload = () => setImg({ w: im.naturalWidth, h: im.naturalHeight })
    im.src = `${API_BASE}/pages/${pageId}/preview`
  }, [pageId])

  if (!img) {
    return (
      <div className="py-4">
        <SkeletonLines label={t('evaluate.overlayLoading')} />
      </div>
    )
  }
  // The bboxes are 0–1000 per axis: x over the width, y over the height.
  const kx = (v: number) => (v / 1000) * img.w
  const ky = (v: number) => (v / 1000) * img.h

  return (
    <figure className="m-0">
      <div className="lighttable relative overflow-hidden border border-[color:var(--color-rule)]">
        <img
          src={`${API_BASE}/pages/${pageId}/preview`}
          alt={t('evaluate.overlayAlt')}
          className="block w-full"
        />
        <svg
          viewBox={`0 0 ${img.w} ${img.h}`}
          className="absolute inset-0 h-full w-full"
          aria-hidden="true"
        >
          {pred.map((it, i) => (
            <rect
              key={`p${i}`}
              x={kx(it.bbox[0])}
              y={ky(it.bbox[1])}
              width={kx(it.bbox[2] - it.bbox[0])}
              height={ky(it.bbox[3] - it.bbox[1])}
              fill="rgb(230 0 18 / 0.10)"
              stroke="#a3000e"
              strokeWidth={1.4}
            />
          ))}
          {gt.map((it, i) => (
            <rect
              key={`g${i}`}
              x={kx(it.bbox[0])}
              y={ky(it.bbox[1])}
              width={kx(it.bbox[2] - it.bbox[0])}
              height={ky(it.bbox[3] - it.bbox[1])}
              fill="none"
              stroke="#111111"
              strokeWidth={1.2}
              strokeDasharray="5 3"
            />
          ))}
        </svg>
      </div>
      <figcaption className="mt-1.5 flex flex-wrap gap-4 text-[11px] text-[color:var(--color-ink-2)]">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-4 border border-[color:var(--color-sig)] bg-[rgb(230_0_18/0.10)]" />
          {t('evaluate.predLegend')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-4 border border-dashed border-[color:var(--color-ink)]" />
          {t('evaluate.gtLegend')}
        </span>
      </figcaption>
    </figure>
  )
}
