import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import { useCanAdminister } from '../app/auth'
import { IconAlert, IconCheck, IconNext, IconWarn } from '../app/icons'
import { syncInferenceFromBackend, toggleInferenceEnabled, useInference } from '../app/inference'
import { useLiveAnnounce } from '../app/LiveAnnouncer'
import { runTitle, useModelNames } from '../app/models/names'
import { projectPath } from '../app/projectPaths'
import { RecognitionRunControls } from '../app/RunControls'
import { RunExport } from '../app/RunExport'
import { TextDiffPanel } from '../app/TextDiffPanel'
import {
  Badge,
  ErrorNotice,
  Field,
  Module,
  Notice,
  PageHeader,
  Progress,
  Select,
  SkeletonLines,
} from '../app/ui'
import { useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { apiGet, apiPost } from '../lib/api'
import { formatShortDate } from '../lib/dates'
import { API_BASE } from '../lib/endpoints'
import { cleanRelPath, pageLabel } from '../lib/pageLabel'
import { isRecognitionRunActive, POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import { alignBlocksForDiff, type BlockComparison, type RawPreviewBlock } from '../lib/textDiff'
import type { RecognitionRun } from '../lib/types'
import { statusLabel } from '../lib/vocab'

const isActive = (run: RecognitionRun | null) => run?.state === 'queued' || run?.state === 'running'

const stateKey = (state: string) => {
  const keys: Record<string, string> = {
    queued: 'recognition.statusQueued',
    running: 'recognition.statusRunning',
    finished: 'recognition.statusFinished',
    finished_with_errors: 'recognition.statusFinishedWithErrors',
    failed: 'recognition.statusFailed',
    cancelled: 'recognition.statusCancelled',
  }
  return keys[state] ?? state
}

function providerLabel(
  provider: string,
  engine: RecognitionRun['engine'],
  t: (key: string) => string,
): string {
  const effectiveProvider = engine === 'ocr' ? 'local' : provider
  return ['local', 'ssh', 'vast', 'runpod', 'modal', 'custom', 'llamaindex'].includes(
    effectiveProvider,
  )
    ? t(`recognition.provider.${effectiveProvider}`)
    : effectiveProvider
}

/** Detection is the immutable run result; saved blocks can be corrected or replaced later. */
const isEmptyResult = (item: NonNullable<RecognitionRun['items']>[number]) =>
  item.state === 'finished' && item.detected === 0

type PageFilter = 'all' | 'drafts' | 'empty' | 'failed'

export default function ResultsPage() {
  const { t, tn, locale } = useI18n()
  const announce = useLiveAnnounce()
  const queryClient = useQueryClient()
  const nameOf = useModelNames()
  const [pageFilter, setPageFilter] = useState<PageFilter>('all')
  const [params, setParams] = useSearchParams()
  const { runId: routeRunId } = useParams()
  const routeProjectId = useRouteProjectId()
  const navigate = useNavigate()
  const inference = useInference()
  const canManageInference = useCanAdminister()
  const [projectId, setProjectId] = useState<number | ''>(() => Number(params.get('project')) || '')
  const [runs, setRuns] = useState<RecognitionRun[]>([])
  const [run, setRun] = useState<RecognitionRun | null>(null)
  const [runFetchedAt, setRunFetchedAt] = useState(0)
  const [loadingRuns, setLoadingRuns] = useState(
    () => routeProjectId != null || Boolean(params.get('project')),
  )
  const [openingRun, setOpeningRun] = useState(false)
  const [requestedRunId, setRequestedRunId] = useState<number | null>(null)
  const [expandedPages, setExpandedPages] = useState<Record<number, boolean>>({})
  const [previewBlocks, setPreviewBlocks] = useState<Record<number, RawPreviewBlock[]>>({})
  const [previewBusy, setPreviewBusy] = useState<Record<number, boolean>>({})
  const [compareTarget, setCompareTarget] = useState<string>('')
  const [compareBlocks, setCompareBlocks] = useState<Record<string, BlockComparison>>({})
  const [compareBusy, setCompareBusy] = useState<Record<string, boolean>>({})
  const [error, setError] = useState<unknown>(null)

  const mountedRef = useRef(true)
  const projectReqSeq = useRef(0)
  const runReqSeq = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Inside a project the run is part of the path; the old query form stays for
  // links that still carry it.
  const showRun = (pid: number, runId: number) => {
    if (routeProjectId != null)
      navigate(projectPath(pid, `recognitions/${runId}`), { replace: true })
    else setParams({ project: String(pid), run: String(runId) }, { replace: true })
  }

  const openRun = async (pid: number, runId: number) => {
    const seq = ++runReqSeq.current
    setRequestedRunId(runId)
    setOpeningRun(true)
    setError(null)
    try {
      const next = await apiGet<RecognitionRun>(`/projects/${pid}/recognition-runs/${runId}`)
      if (!mountedRef.current || runReqSeq.current !== seq) return
      setRunFetchedAt(Date.now())
      setRun(next)
      setPageFilter('all')
      setExpandedPages({})
      setPreviewBlocks({})
      setCompareTarget((cur) => (cur === `run:${next.id}` ? '' : cur))
      showRun(pid, runId)
    } catch (error) {
      if (!mountedRef.current || runReqSeq.current !== seq) return
      setRequestedRunId(null)
      setError(error)
    } finally {
      if (mountedRef.current && runReqSeq.current === seq) setOpeningRun(false)
    }
  }

  const onProject = async (pid: number | '') => {
    const projSeq = ++projectReqSeq.current
    ++runReqSeq.current
    setProjectId(pid)
    writeActiveProject(pid === '' ? null : pid)
    setRuns([])
    setRun(null)
    setRequestedRunId(null)
    setOpeningRun(false)
    setExpandedPages({})
    setPreviewBlocks({})
    setCompareTarget('')
    setCompareBlocks({})
    setCompareBusy({})
    setError(null)
    if (pid === '') {
      setLoadingRuns(false)
      return
    }
    setLoadingRuns(true)
    try {
      const out = await apiGet<{ items: RecognitionRun[] }>(`/recognition-runs?project_id=${pid}`)
      if (!mountedRef.current || projectReqSeq.current !== projSeq) return
      setRuns(out.items)
      const requested = Number(routeRunId) || Number(params.get('run'))
      const first = out.items.find((item) => item.id === requested) ?? out.items[0]
      if (first) await openRun(pid, first.id)
    } catch (e) {
      if (!mountedRef.current || projectReqSeq.current !== projSeq) return
      setError(e)
    } finally {
      if (mountedRef.current && projectReqSeq.current === projSeq) setLoadingRuns(false)
    }
  }

  const projects = useProjects(
    (fallback) => void onProject(projectId === '' ? fallback : projectId),
    setError,
  )

  const activeRun = run && isActive(run) ? run : null
  const runPollQuery = useQuery({
    queryKey: queryKeys.recognitionRun(activeRun?.project_id ?? 0, activeRun?.id ?? 0),
    enabled: activeRun != null,
    queryFn: ({ signal }) =>
      apiGet<RecognitionRun>(
        `/projects/${activeRun!.project_id}/recognition-runs/${activeRun!.id}`,
        { signal },
      ),
    initialData: activeRun ?? undefined,
    initialDataUpdatedAt: runFetchedAt,
    refetchInterval: (query) => {
      const latest = query.state.data ?? activeRun
      return latest && isActive(latest) ? 2000 : false
    },
    ...POLLING_QUERY_DEFAULTS,
    staleTime: 2000,
  })

  useEffect(() => {
    const next = runPollQuery.data
    if (!next || runPollQuery.dataUpdatedAt <= runFetchedAt) return
    setRun(next)
    // The picker lists the same run: keep its state and counts in step.
    setRuns((before) => before.map((item) => (item.id === next.id ? next : item)))
    if (!isActive(next)) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.recognitionRuns })
      void queryClient.invalidateQueries({ queryKey: queryKeys.inference })
      void syncInferenceFromBackend()
    }
  }, [runPollQuery.data, runPollQuery.dataUpdatedAt, runFetchedAt, queryClient])

  useEffect(() => {
    if (runPollQuery.error) setError(runPollQuery.error)
  }, [runPollQuery.error])

  const disable = async () => {
    try {
      await toggleInferenceEnabled(false)
    } catch (e) {
      setError(e)
    }
  }

  const retryFailed = async () => {
    if (!run) return
    try {
      const next = await apiPost<RecognitionRun>(
        `/projects/${run.project_id}/recognition-runs/${run.id}/retry`,
      )
      setRuns((before) => [next, ...before.filter((item) => item.id !== next.id)])
      setRunFetchedAt(Date.now())
      setRun(next)
      void queryClient.invalidateQueries({ queryKey: queryKeys.recognitionRuns })
      showRun(next.project_id, next.id)
    } catch (e) {
      setError(e)
    }
  }

  const fetchRunPageBlocks = async (
    pid: number,
    targetRunId: number,
    pageId: number,
  ): Promise<RawPreviewBlock[]> => {
    const detailed = await apiGet<RecognitionRun>(
      `/projects/${pid}/recognition-runs/${targetRunId}?result_page=${pageId}`,
    )
    const rawBlocks = detailed.items?.find((it) => it.page_id === pageId)?.result?.blocks
    if (!Array.isArray(rawBlocks)) return []
    return rawBlocks.map((b, idx) => ({
      id: typeof b.id === 'number' ? b.id : idx,
      label: typeof b.label === 'string' ? b.label : '',
      content: typeof b.content === 'string' ? b.content : '',
      points: Array.isArray(b.points) ? (b.points as number[][]) : [],
    }))
  }

  const fetchAnnotationBlocks = async (pageId: number): Promise<RawPreviewBlock[]> => {
    const out = await apiGet<{ items: RawPreviewBlock[] }>(`/pages/${pageId}/annotations`)
    return out.items
  }

  const compareCacheKey = (activeRunId: number, target: string, pageId: number) =>
    `${activeRunId}:${target}:${pageId}`

  const loadComparisonForPage = async (
    pageId: number,
    activeRun: RecognitionRun,
    target: string,
  ) => {
    const cacheKey = compareCacheKey(activeRun.id, target, pageId)
    if (compareBusy[cacheKey]) return
    // A run still reading may have more to say about this page: it is asked again.
    const other = runs.find((r) => target === `run:${r.id}`)
    if (compareBlocks[cacheKey]?.blocks.length && !isRecognitionRunActive(other)) return
    setCompareBusy((cur) => ({ ...cur, [cacheKey]: true }))
    try {
      const [hypBlocks, refBlocks] = await Promise.all([
        fetchRunPageBlocks(activeRun.project_id, activeRun.id, pageId),
        target === 'annotations'
          ? fetchAnnotationBlocks(pageId).then((blocks) =>
              blocks.filter((b) => b.confirmed !== false),
            )
          : fetchRunPageBlocks(activeRun.project_id, Number(target.slice(4)), pageId),
      ])
      if (!mountedRef.current) return
      const aligned = alignBlocksForDiff(refBlocks, hypBlocks)
      setCompareBlocks((cur) => ({ ...cur, [cacheKey]: aligned }))
    } catch (e) {
      if (mountedRef.current) setError(e)
    } finally {
      if (mountedRef.current) setCompareBusy((cur) => ({ ...cur, [cacheKey]: false }))
    }
  }

  const onCompareTargetChange = (nextTarget: string) => {
    setCompareTarget(nextTarget)
    if (!run || !nextTarget) return
    for (const [pageIdStr, isOpen] of Object.entries(expandedPages)) {
      if (isOpen) {
        void loadComparisonForPage(Number(pageIdStr), run, nextTarget)
      }
    }
  }

  const togglePreview = async (item: NonNullable<RecognitionRun['items']>[number]) => {
    const pid = item.page_id
    const nextOpen = !expandedPages[pid]
    setExpandedPages((cur) => ({ ...cur, [pid]: nextOpen }))
    if (!nextOpen || !run) return
    if (compareTarget) {
      await loadComparisonForPage(pid, run, compareTarget)
      return
    }
    if (previewBlocks[pid] != null || previewBusy[pid]) return
    setPreviewBusy((cur) => ({ ...cur, [pid]: true }))
    try {
      // The run's own reading: the saved blocks may have been corrected or replaced since.
      const list = await fetchRunPageBlocks(run.project_id, run.id, pid)
      setPreviewBlocks((cur) => ({ ...cur, [pid]: list }))
    } catch (e) {
      setError(e)
    } finally {
      setPreviewBusy((cur) => ({ ...cur, [pid]: false }))
    }
  }

  const pct = run?.total_pages ? (run.completed_pages / run.total_pages) * 100 : 0
  const nextReview = run?.items?.find((item) => item.drafts > 0) ?? run?.items?.[0]
  const items = run?.items ?? []
  // One main action (docs/UX_SIMPLIFICATION.md, principle 3): reviewing while
  // something is still to check, exporting once everything is.
  const hasDrafts = items.some((item) => item.drafts > 0)
  const counts: Record<PageFilter, number> = {
    all: items.length,
    drafts: items.filter((item) => item.drafts > 0).length,
    empty: items.filter(isEmptyResult).length,
    failed: items.filter((item) => item.state === 'failed').length,
  }
  const shownItems = items.filter((item) =>
    pageFilter === 'drafts'
      ? item.drafts > 0
      : pageFilter === 'empty'
        ? isEmptyResult(item)
        : pageFilter === 'failed'
          ? item.state === 'failed'
          : true,
  )

  const runIdForAnnounce = run?.id ?? null
  const runStateForAnnounce = run?.state ?? null
  const runPausedForAnnounce = run?.paused ?? false
  useEffect(() => {
    const key = runIdForAnnounce != null ? `results-run:${runIdForAnnounce}` : 'results-run'
    if (runIdForAnnounce == null || !runStateForAnnounce) {
      announce('', { dedupeKey: key })
      return
    }
    const statusText = runPausedForAnnounce
      ? t('recognition.statusPaused')
      : t(stateKey(runStateForAnnounce))
    announce(statusText, {
      dedupeKey: key,
      politeness: runStateForAnnounce === 'failed' ? 'assertive' : 'polite',
    })
  }, [runIdForAnnounce, runStateForAnnounce, runPausedForAnnounce, announce, t])

  return (
    <div className="p-3">
      <PageHeader title={t('recognition.resultsTitle')} />
      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      <div className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)_minmax(12rem,1fr)]">
          {routeProjectId == null && (
            <Field label={t('recognition.projectPick')}>
              <Select
                ariaLabel={t('recognition.projectPick')}
                value={String(projectId)}
                onChange={(v) => void onProject(v === '' ? '' : Number(v))}
                options={[
                  { value: '', label: t('common.chooseProject') },
                  ...projects.map((project) => ({
                    value: String(project.id),
                    label: project.name,
                  })),
                ]}
              />
            </Field>
          )}
          <Field label={t('recognition.recent')}>
            <Select
              ariaLabel={t('recognition.recent')}
              value={String(requestedRunId ?? run?.id ?? '')}
              disabled={runs.length === 0 || loadingRuns}
              onChange={(v) => {
                if (projectId !== '' && v) void openRun(projectId, Number(v))
              }}
              options={[
                ...(runs.length === 0
                  ? [
                      {
                        value: '',
                        label: loadingRuns ? t('common.loading') : t('recognition.noRuns'),
                      },
                    ]
                  : []),
                ...runs.map((item) => ({
                  value: String(item.id),
                  label: `#${item.id} · ${runTitle(item, nameOf)} · ${formatShortDate(item.created_at, locale)} · ${t(stateKey(item.state))} · ${t('recognition.runPagesCount', { done: item.completed_pages, total: item.total_pages })} · ${providerLabel(item.provider, item.engine, t)}`,
                })),
              ]}
            />
          </Field>
          {run && (
            <Field label={t('diff.compareWith')}>
              <Select
                ariaLabel={t('diff.compareWith')}
                value={compareTarget}
                onChange={onCompareTargetChange}
                options={[
                  { value: '', label: t('diff.compareNone') },
                  { value: 'annotations', label: t('diff.compareAnnotations') },
                  ...runs
                    .filter((other) => other.id !== run.id)
                    .map((other) => ({
                      value: `run:${other.id}`,
                      label: t('diff.compareRunOption', {
                        id: other.id,
                        title: runTitle(other, nameOf),
                      }),
                    })),
                ]}
              />
            </Field>
          )}
        </div>

        {(openingRun || loadingRuns) && !run ? (
          <SkeletonLines lines={4} label={t('common.loading')} />
        ) : !run ? (
          <Module tab={t('recognition.resultsTitle')} quiet>
            <p className="text-[12px] text-[color:var(--color-ink-2)]">
              {t('recognition.pickRun')}
            </p>
          </Module>
        ) : (
          // It stays in view while the list of runs scrolls; when it is taller than the window it
          // scrolls on its own.
          <div className="space-y-6">
            <Module
              tab={`${t('recognition.resultsTitle')} · #${run.id}`}
              aux={
                <Badge tone={isActive(run) ? 'progress' : run.failed_pages ? 'warn' : 'ok'}>
                  {run.paused ? t('recognition.statusPaused') : t(stateKey(run.state))}
                </Badge>
              }
            >
              <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
                <span className="text-[18px] font-bold">{runTitle(run, nameOf)}</span>
                <span className="mono text-[11px] text-[color:var(--color-ink-3)]">
                  {formatShortDate(run.created_at, locale)}
                </span>
              </div>
              <Progress
                value={pct}
                label={t('recognition.progress', {
                  done: run.completed_pages,
                  total: run.total_pages,
                })}
              />
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px]">
                <span>
                  {t('recognition.progress', { done: run.completed_pages, total: run.total_pages })}
                </span>
                <span className="text-[11px] text-[color:var(--color-ink-3)]">
                  {providerLabel(run.provider, run.engine, t)}
                  {nameOf(run.adapter_id) && nameOf(run.adapter_id) !== runTitle(run, nameOf)
                    ? ` · ${nameOf(run.adapter_id)}`
                    : ''}
                </span>
                {run.model_mode === 'document' && (
                  <Badge tone="ok">{t('recognition.asDocumentBadge')}</Badge>
                )}
                <span className="ml-auto flex flex-wrap gap-2">
                  <RecognitionRunControls
                    run={run}
                    onChange={(next) => {
                      setRun((before) =>
                        before ? { ...before, ...next, items: before.items } : next,
                      )
                      setRuns((before) => before.map((item) => (item.id === next.id ? next : item)))
                    }}
                    onError={setError}
                  />
                  {nextReview && (
                    <Link
                      to={projectPath(run.project_id, 'studio', {
                        page: nextReview.page_id,
                        run: run.id,
                      })}
                      className={`btn no-underline ${hasDrafts || isActive(run) ? 'btn-primary' : ''}`}
                    >
                      {isActive(run) ? t('recognition.openStudio') : t('recognition.startReview')}
                    </Link>
                  )}
                </span>
              </div>
              {!isActive(run) && !inference.enabled && (
                <Notice tone="ok">{t('recognition.computeOff')}</Notice>
              )}
              {!isActive(run) && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {(run.failed_pages > 0 || run.state === 'cancelled') && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void retryFailed()}
                    >
                      {t('recognition.retryFailed')}
                    </button>
                  )}
                  {/* Turning the model off makes sense only when this job used it: after a local
                      OCR there is nothing to stop. */}
                  {run.engine === 'model' && inference.enabled && canManageInference && (
                    <button type="button" className="btn" onClick={() => void disable()}>
                      {t('recognition.disableNow')}
                    </button>
                  )}
                </div>
              )}
            </Module>

            <RunExport
              key={run.id}
              run={run}
              busyRun={isActive(run)}
              primary={!hasDrafts && !isActive(run)}
              onError={setError}
            />

            <Module
              tab={t('recognition.runPages')}
              quiet
              flush
              aux={
                <div
                  role="group"
                  aria-label={t('recognition.filterLabel')}
                  className="flex flex-wrap gap-1"
                >
                  {(['all', 'drafts', 'empty', 'failed'] as const)
                    .filter((key) => key === 'all' || counts[key] > 0)
                    .map((key) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={pageFilter === key}
                        onClick={() => setPageFilter(key)}
                        className={`btn btn-sm ${pageFilter === key ? '!border-[color:var(--color-ink)] !bg-[color:var(--color-ink)] !text-white' : ''}`}
                      >
                        {t(`recognition.filter.${key}`, { n: counts[key] })}
                      </button>
                    ))}
                </div>
              }
            >
              {counts.empty > 0 && pageFilter !== 'failed' && (
                <p className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-warn-wash)] px-3 py-2 text-[12px] text-[color:var(--color-warn)]">
                  {t('recognition.emptyHint', { n: counts.empty })}
                </p>
              )}
              {shownItems.length === 0 && (
                <p className="p-3 text-[12px] text-[color:var(--color-ink-2)]">
                  {t('recognition.noneInFilter')}
                </p>
              )}
              {/* The page number is what one looks for: it comes first, the file (often a long
                  name, the same for all) sits below, in small type. */}
              <ul className="cascade divide-y divide-[color:var(--color-rule)]">
                {shownItems.map((item) => {
                  const empty = isEmptyResult(item)
                  const tone = empty
                    ? 'text-[color:var(--color-warn)]'
                    : item.state === 'finished'
                      ? 'text-[color:var(--color-ok)]'
                      : item.state === 'failed'
                        ? 'text-[color:var(--color-sig-text)]'
                        : 'text-[color:var(--color-ink-2)]'
                  const StateIcon = empty
                    ? IconWarn
                    : item.state === 'finished'
                      ? IconCheck
                      : item.state === 'failed'
                        ? IconAlert
                        : null
                  const cleanName = cleanRelPath(item.rel_path)
                  const currentStatus =
                    item.page_status === 'new' && item.drafts > 0
                      ? t('recognition.statusWithDrafts')
                      : statusLabel(item.page_status)
                  const isOpen = Boolean(expandedPages[item.page_id])
                  const previewList = previewBlocks[item.page_id]
                  const canPreview =
                    item.state === 'finished' && (item.detected > 0 || item.blocks > 0)
                  return (
                    <li
                      key={item.id}
                      className="grid grid-cols-[48px_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2 px-3.5 py-3 sm:grid-cols-[48px_minmax(0,1fr)_auto]"
                    >
                      <img
                        data-fade
                        src={`${API_BASE}/pages/${item.page_id}/thumbnail`}
                        loading="lazy"
                        alt=""
                        className="h-16 w-12 rounded-[4px] border border-[color:var(--color-rule)] bg-white object-cover object-top"
                      />
                      <div className="min-w-0">
                        <div className="text-[18px] font-semibold leading-tight tracking-[-0.01em]">
                          {item.pdf_page != null
                            ? t('recognition.pageN', { n: item.pdf_page + 1 })
                            : cleanName}
                        </div>
                        {item.pdf_page != null && (
                          <div
                            className="mono truncate text-[12px] text-[color:var(--color-ink-2)]"
                            title={pageLabel(item)}
                          >
                            {cleanName}
                          </div>
                        )}
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[color:var(--color-ink-2)]">
                          <span className={`inline-flex items-center gap-1 font-semibold ${tone}`}>
                            {StateIcon && <StateIcon size={12} />}
                            {empty ? t('recognition.emptyResult') : t(stateKey(item.state))}
                          </span>
                          {!empty && item.state !== 'failed' && (
                            <span>
                              {item.inserted > 0 && item.inserted !== item.detected
                                ? t('recognition.detectedMerged', {
                                    detected: item.detected,
                                    inserted: item.inserted,
                                  })
                                : t('recognition.detectedBlocks', { n: item.detected })}
                            </span>
                          )}
                          <span>
                            {t('recognition.currentPageStatus', { state: currentStatus })}
                          </span>
                          {item.drafts > 0 && (
                            <span className="text-[color:var(--color-warn)]">
                              {t('recognition.drafts', { n: item.drafts })}
                            </span>
                          )}
                        </div>
                        {item.error && (
                          <p className="mt-1 text-[11px] text-[color:var(--color-sig-text)]">
                            {item.error}
                          </p>
                        )}
                      </div>
                      <div className="col-span-2 flex flex-wrap items-center gap-2 sm:col-span-1">
                        {canPreview && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-expanded={isOpen}
                            onClick={() => void togglePreview(item)}
                          >
                            {t(isOpen ? 'recognition.hidePreview' : 'recognition.showPreview')}
                          </button>
                        )}
                        <Link
                          to={projectPath(run.project_id, 'studio', {
                            page: item.page_id,
                            run: run.id,
                          })}
                          className="btn justify-center no-underline"
                        >
                          {t('recognition.review')}
                          <IconNext size={12} />
                        </Link>
                      </div>
                      {isOpen && (
                        <div className="col-span-full border-t border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px]">
                          {compareTarget ? (
                            (() => {
                              const cKey = compareCacheKey(run.id, compareTarget, item.page_id)
                              const comparison = compareBlocks[cKey]
                              const diffList = comparison?.blocks
                              const unpaired = comparison?.unpaired ? (
                                <p className="text-[11px] text-[color:var(--color-ink-2)]">
                                  {tn('diff.compareUnpaired', comparison.unpaired)}
                                </p>
                              ) : null
                              if (compareBusy[cKey]) {
                                return <SkeletonLines lines={3} label={t('common.loading')} />
                              }
                              if (!diffList || diffList.length === 0) {
                                return (
                                  <>
                                    <p className="text-[color:var(--color-ink-3)]">
                                      {t('diff.compareEmpty')}
                                    </p>
                                    {unpaired}
                                  </>
                                )
                              }
                              const meanCer =
                                diffList.reduce((acc, b) => acc + b.cer, 0) / diffList.length
                              const meanWer =
                                diffList.reduce((acc, b) => acc + b.wer, 0) / diffList.length
                              const gtLabel =
                                compareTarget === 'annotations'
                                  ? t('diff.compareAnnotations')
                                  : t('diff.compareActiveRun', {
                                      id: Number(compareTarget.slice(4)),
                                    })
                              return (
                                <div className="space-y-2">
                                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[color:var(--color-ink-2)]">
                                    <span className="font-semibold text-[color:var(--color-ink)]">
                                      {gtLabel} vs {t('diff.compareActiveRun', { id: run.id })}
                                    </span>
                                    <span className="mono">
                                      {t('diff.compareSummary', {
                                        cer: meanCer.toFixed(3),
                                        wer: meanWer.toFixed(3),
                                      })}
                                    </span>
                                  </div>
                                  {unpaired}
                                  <TextDiffPanel
                                    blocks={diffList}
                                    gtLabel={gtLabel}
                                    hypLabel={t('diff.compareActiveRun', { id: run.id })}
                                    compact
                                  />
                                </div>
                              )
                            })()
                          ) : previewBusy[item.page_id] ? (
                            <SkeletonLines lines={3} label={t('common.loading')} />
                          ) : previewList && previewList.length > 0 ? (
                            <ol className="space-y-1.5">
                              {previewList.slice(0, 8).map((b, idx) => (
                                <li key={b.id ?? idx} className="flex gap-2">
                                  <span className="mono shrink-0 text-[11px] font-semibold text-[color:var(--color-ink-2)]">
                                    {labelName(b.label || 'Text')}
                                  </span>
                                  <span className="min-w-0 truncate text-[color:var(--color-ink)]">
                                    {(b.content ?? '').trim() ||
                                      t('recognition.previewTableOrEmpty')}
                                  </span>
                                </li>
                              ))}
                              {previewList.length > 8 && (
                                <li className="text-[11px] text-[color:var(--color-ink-3)]">
                                  {t('recognition.previewMore', { n: previewList.length - 8 })}
                                </li>
                              )}
                            </ol>
                          ) : (
                            <p className="text-[color:var(--color-ink-3)]">
                              {t('recognition.emptyResult')}
                            </p>
                          )}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </Module>
          </div>
        )}
      </div>
    </div>
  )
}
