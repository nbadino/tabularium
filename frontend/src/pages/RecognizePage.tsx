import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import { useCanAdminister } from '../app/auth'
import type { CollectionFilter } from '../app/collections'
import { matchesCollection, UNASSIGNED, useCollections } from '../app/collections'
import { IconArchive, IconPlayground } from '../app/icons'
import { syncInferenceFromBackend, useInference } from '../app/inference'
import { useLiveAnnounce } from '../app/LiveAnnouncer'
import { runTitle, useModelNames, useReadsDocuments } from '../app/models/names'
import { modelsHubPath, projectPath } from '../app/projectPaths'
import { RecognitionRunControls } from '../app/RunControls'
import {
  Badge,
  Collapsible,
  ErrorNotice,
  Field,
  LoadingGrid,
  Modal,
  Module,
  Notice,
  PageHeader,
  Progress,
  Select,
  Tabs,
} from '../app/ui'
import { useI18n } from '../i18n'
import { ApiError, apiGet, apiPost } from '../lib/api'
import {
  canUseSavedModel,
  defaultRecognitionEngine,
  type RecognitionEngine,
  savedModelOf,
} from '../lib/defaultEngine'
import { API_BASE } from '../lib/endpoints'
import { pageLabel, pageShortLabel } from '../lib/pageLabel'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { PageItem, PrefillEngines, RecognitionRun, SystemInfo } from '../lib/types'
import {
  ConsensusLauncher,
  ConsensusRunTray,
  type SavedModel,
  useConsensusState,
} from './ConsensusPanel'

function runLabel(run: RecognitionRun, t: (key: string) => string): string {
  const key = {
    queued: 'recognition.statusQueued',
    running: 'recognition.statusRunning',
    finished: 'recognition.statusFinished',
    finished_with_errors: 'recognition.statusFinishedWithErrors',
    failed: 'recognition.statusFailed',
    cancelled: 'recognition.statusCancelled',
  }[run.state]
  return run.paused ? t('recognition.statusPaused') : t(key)
}

function runTone(run: RecognitionRun): 'neutral' | 'progress' | 'ok' | 'warn' | 'sig' {
  if (run.state === 'finished') return 'ok'
  if (run.state === 'finished_with_errors') return 'warn'
  if (run.state === 'failed' || run.state === 'cancelled') return 'sig'
  return 'progress'
}

function runProvider(run: RecognitionRun): string {
  return run.engine === 'ocr' ? 'local' : run.provider
}

const INITIAL_PAGE_LIMIT = 100

interface ModelRuntimeInfo {
  adapter_id: string
  vram_warning: string | null
  local_serve_blocker?: string | null
  /** The registry's verdict: the model runs on this machine (e.g. through MLX). */
  local?: { runnable: boolean }
}

function RunSummary({
  run,
  canEdit,
  onChange,
  onError,
}: {
  run: RecognitionRun
  canEdit: boolean
  onChange: (run: RecognitionRun) => void
  onError: (e: unknown) => void
}) {
  const { t } = useI18n()
  const announce = useLiveAnnounce()
  const nameOf = useModelNames()
  const active = run.state === 'queued' || run.state === 'running'
  const pct = run.total_pages ? (run.completed_pages / run.total_pages) * 100 : 0
  const provider = runProvider(run)
  const providerKey = ['local', 'ssh', 'vast', 'runpod', 'modal', 'custom', 'llamaindex'].includes(
    provider,
  )
    ? `recognition.provider.${provider}`
    : null
  const label = runLabel(run, t)
  useEffect(() => {
    const key = `recognize-run:${run.id}`
    announce(label, {
      dedupeKey: key,
      politeness: run.state === 'failed' ? 'assertive' : 'polite',
    })
  }, [run.id, run.state, label, announce])
  return (
    <Module
      tab={active ? t('recognition.current') : t('recognition.latestRun')}
      aux={<Badge tone={runTone(run)}>{runLabel(run, t)}</Badge>}
    >
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <strong className="text-[16px]">{runTitle(run, nameOf)}</strong>
        <span className="mono text-[11px] text-[color:var(--color-ink-3)]">
          {providerKey ? t(providerKey) : provider} · #{run.id}
        </span>
      </div>
      <div className="mt-3">
        <Progress
          value={pct}
          label={t('recognition.progress', { done: run.completed_pages, total: run.total_pages })}
        />
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-[color:var(--color-ink-2)]">
          <span>
            {t('recognition.progress', { done: run.completed_pages, total: run.total_pages })}
          </span>
          <span>{t('recognition.completed', { ok: run.succeeded_pages })}</span>
          {run.failed_pages > 0 && <span>{t('recognition.failed', { n: run.failed_pages })}</span>}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {run.items?.[0] && (
          <Link
            to={projectPath(run.project_id, 'studio', { page: run.items[0].page_id, run: run.id })}
            className="btn no-underline"
          >
            {t('recognition.openStudio')}
          </Link>
        )}
        <Link
          to={projectPath(run.project_id, `recognitions/${run.id}`)}
          className="btn btn-primary no-underline"
        >
          {t('recognition.openResults')}
        </Link>
        {canEdit && <RecognitionRunControls run={run} onChange={onChange} onError={onError} />}
      </div>
    </Module>
  )
}

export default function RecognizePage() {
  const { t } = useI18n()
  const [params] = useSearchParams()
  const nameOf = useModelNames()
  const inference = useInference()
  const canManageInference = useCanAdminister()
  const [projectId, setProjectId] = useState<number | ''>('')
  const [pages, setPages] = useState<PageItem[]>([])
  const [pageQuery, setPageQuery] = useState('')
  const [pagesLoading, setPagesLoading] = useState(false)
  const [pageLimit, setPageLimit] = useState(INITIAL_PAGE_LIMIT)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [runs, setRuns] = useState<RecognitionRun[]>([])
  const [modelRuntime, setModelRuntime] = useState<ModelRuntimeInfo[]>([])
  const [current, setCurrent] = useState<RecognitionRun | null>(null)
  const [engine, setEngine] = useState<RecognitionEngine>(() =>
    defaultRecognitionEngine(null, inference, []),
  )
  // Saved models (compute profiles): API services, reached with each user's own key,
  // nothing to serve or stop. Shared with the comparison panel, which saves and
  // deletes them and where each user adds their key.
  const [savedModels, setSavedModels] = useState<SavedModel[]>([])
  const [launchMode, setLaunchMode] = useState<'single' | 'compare'>('single')
  const savedModelId = savedModelOf(engine)
  const savedModel =
    savedModelId == null ? null : (savedModels.find((item) => item.id === savedModelId) ?? null)
  // Models that read whole documents (Unlimited-OCR 2) get the pages together;
  // the option exists only for them, so nobody else sees a choice that does nothing.
  const readsDocuments = useReadsDocuments()
  const runAdapterId = savedModel
    ? savedModel.model_adapter_id
    : engine === 'model'
      ? inference.adapterId
      : null
  const documentCapable = readsDocuments(runAdapterId)
  const [asDocument, setAsDocument] = useState(true)
  const savedModelNoKey = savedModel != null && !canUseSavedModel(savedModel)
  const [disableAfter, setDisableAfter] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const queryClient = useQueryClient()
  const [currentFetchedAt, setCurrentFetchedAt] = useState(0)
  const [backendRestartRequired, setBackendRestartRequired] = useState(false)
  const [engines, setEngines] = useState<PrefillEngines | null>(null)
  const [caps, setCaps] = useState<SystemInfo['capabilities'] | null>(null)
  const [engineTouched, setEngineTouched] = useState(false)

  useEffect(() => {
    // The inference store lives in memory: a refresh of this page would start with the state
    // saved in the browser (without `available`), and the session would look unreachable. It is
    // realigned from the backend.
    void syncInferenceFromBackend().catch(() => {})
    void Promise.all([
      apiGet<{ items: ModelRuntimeInfo[] }>('/models').then((out) => setModelRuntime(out.items)),
      apiGet<PrefillEngines>('/system/prefill-engines').then(setEngines),
      apiGet<SystemInfo>('/system/info').then((info) => setCaps(info.capabilities ?? null)),
      apiGet<{ items: SavedModel[] }>('/consensus/profiles').then((out) =>
        setSavedModels(out.items ?? []),
      ),
    ]).catch(() => {})
  }, [])

  // The page starts on the local OCR and switches to the model only once it
  // answers, so an install without a GPU never flashes an unreachable-model
  // warning. The user's explicit choice always wins.
  useEffect(() => {
    if (engineTouched) return
    setEngine(
      defaultRecognitionEngine(
        engines
          ? { recommended: engines.recommended, ocrAvailable: !!engines.ocr?.available }
          : null,
        inference,
        savedModels,
      ),
    )
  }, [engines, engineTouched, inference, savedModels])
  // A saved model deleted from the comparison panel: back to the default.
  useEffect(() => {
    if (savedModelId != null && savedModels.length > 0 && !savedModel) {
      setEngineTouched(false)
    }
  }, [savedModelId, savedModel, savedModels.length])

  const loadRuns = async (pid: number) => {
    try {
      const out = await apiGet<{ items: RecognitionRun[] }>(`/recognition-runs?project_id=${pid}`)
      setBackendRestartRequired(false)
      setRuns(out.items)
      const active = out.items.find((run) => run.state === 'queued' || run.state === 'running')
      if (active) {
        const detail = await apiGet<RecognitionRun>(
          `/projects/${pid}/recognition-runs/${active.id}`,
        )
        setCurrentFetchedAt(Date.now())
        setCurrent(detail)
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        // The built frontend may already be updated while a FastAPI process started before the
        // build still keeps the old routes. The archive stays usable; that process only needs a
        // restart.
        setBackendRestartRequired(true)
        setRuns([])
        return
      }
      throw e
    }
  }

  const onProject = async (pid: number | '') => {
    setProjectId(pid)
    writeActiveProject(pid === '' ? null : pid)
    setPages([])
    setPageQuery('')
    setPageLimit(INITIAL_PAGE_LIMIT)
    setRuns([])
    setCurrent(null)
    setSelected(new Set())
    if (pid === '') {
      setPagesLoading(false)
      return
    }
    setPagesLoading(true)
    try {
      // The pages are the primary content: a problem in the run history alone must not make an
      // archive that is not empty look empty.
      const pageOut = await apiGet<{ items: PageItem[] }>(`/projects/${pid}/pages`)
      setPages(pageOut.items)
      if (Number(params.get('project')) === pid) {
        const requested = new Set((params.get('pages') ?? '').split(',').map(Number))
        setSelected(
          new Set(pageOut.items.filter((page) => requested.has(page.id)).map((page) => page.id)),
        )
      }
      setPagesLoading(false)
      await loadRuns(pid)
    } catch (e) {
      setError(e)
    } finally {
      setPagesLoading(false)
    }
  }

  const routeProjectId = useRouteProjectId()
  const consensus = useConsensusState(projectId, setSavedModels)
  const modelsUrl =
    projectId !== '' ? modelsHubPath(projectPath(projectId, 'recognitions')) : modelsHubPath()

  const projects = useProjects(
    (pid) => void onProject(Number(params.get('project')) || pid),
    setError,
  )
  const currentProject = projects.find((p) => p.id === projectId) ?? null
  const canEdit = currentProject?.access ? currentProject.access.can_edit : true

  const activeCurrent =
    current && (current.state === 'queued' || current.state === 'running') ? current : null
  const currentRunPollQuery = useQuery({
    queryKey: queryKeys.recognitionRun(activeCurrent?.project_id ?? 0, activeCurrent?.id ?? 0),
    enabled: activeCurrent != null,
    queryFn: ({ signal }) =>
      apiGet<RecognitionRun>(
        `/projects/${activeCurrent!.project_id}/recognition-runs/${activeCurrent!.id}`,
        { signal },
      ),
    initialData: activeCurrent ?? undefined,
    initialDataUpdatedAt: currentFetchedAt,
    refetchInterval: (q) => {
      const latest = q.state.data ?? activeCurrent
      return latest && (latest.state === 'queued' || latest.state === 'running') ? 2000 : false
    },
    ...POLLING_QUERY_DEFAULTS,
    staleTime: 2000,
  })

  useEffect(() => {
    const next = currentRunPollQuery.data
    if (!next || currentRunPollQuery.dataUpdatedAt <= currentFetchedAt) return
    setCurrent(next)
    if (next.state !== 'queued' && next.state !== 'running') {
      let stopped = false
      void queryClient.invalidateQueries({ queryKey: queryKeys.recognitionRuns })
      void (async () => {
        try {
          await loadRuns(next.project_id)
          // The pages' drafts and blocks have changed: the thumbnails and the question "replace
          // the drafts?" must see the new numbers.
          const refreshed = await apiGet<{ items: PageItem[] }>(
            `/projects/${next.project_id}/pages`,
          )
          if (!stopped) setPages(refreshed.items)
        } catch (e) {
          if (!stopped) setError(e)
        }
      })()
      return () => {
        stopped = true
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentRunPollQuery.data, currentRunPollQuery.dataUpdatedAt, currentFetchedAt, queryClient])

  useEffect(() => {
    if (currentRunPollQuery.error) setError(currentRunPollQuery.error)
  }, [currentRunPollQuery.error])

  const { overview: collections } = useCollections(projectId === '' ? null : projectId)
  const [collectionFilter, setCollectionFilter] = useState<CollectionFilter>('all')
  useEffect(() => setCollectionFilter('all'), [projectId])
  // The collection narrows what the buttons below select, as the text filter does.
  const scopedPages = useMemo(
    () => pages.filter((page) => matchesCollection(page, collectionFilter)),
    [pages, collectionFilter],
  )
  const visiblePages = useMemo(() => {
    const query = pageQuery.trim().toLocaleLowerCase()
    if (!query) return scopedPages
    return scopedPages.filter((page) => pageLabel(page).toLocaleLowerCase().includes(query))
  }, [scopedPages, pageQuery])
  const renderedPages = visiblePages.slice(0, pageLimit)
  const unrecognized = useMemo(
    () => scopedPages.filter((page) => (page.blocks ?? 0) === 0),
    [scopedPages],
  )
  const runtimeWarning = modelRuntime.find((item) => item.adapter_id === inference.adapterId)
  // "Ready" = really reachable (the backend's ping), not only activated: an endpoint configured
  // but down must not look operational. The OCR's "Ready" is not an assumption: when the engine
  // is not installed in the backend the job dies with a pip message. Until the backend answers we
  // stay on the previous behaviour, so as not to cry wolf.
  const ocrReady = engines ? engines.ocr.available : true
  // Availability comes from the *live* ping of `prefill-engines` when there is one: the store may
  // be old (configured elsewhere or page reloaded).
  const modelAvailable = engines ? engines.model.available : inference.available
  const modelReady =
    engine === 'ocr'
      ? ocrReady
      : savedModelId != null
        ? savedModel != null && !savedModelNoKey
        : inference.enabled && modelAvailable
  // On a machine without local CUDA "the endpoint does not answer" is the symptom, not the cause:
  // showing both sends people to check an endpoint that can never answer. The cause wins, and it
  // also says how to get out of it. Without CUDA a model can still run here through MLX: the
  // registry's verdict says so, and it wins over the mere absence of CUDA.
  const noLocalGpu =
    engine === 'model' &&
    !inference.isCloud &&
    !modelAvailable &&
    runtimeWarning?.local?.runnable !== true &&
    caps?.local_cuda === false
  // Can the machine serve *something* locally? On Apple Silicon yes, through MLX — but not that
  // model, when it has no MLX checkpoint. Telling the two apart avoids saying "this machine
  // cannot" when it can, only with another model.
  const localRuntimeAvailable = (caps?.local_compute?.usable_runtimes?.length ?? 0) > 0
  // Shift+click selects the range from the last page touched, as in any list of files: over 361
  // pages, one at a time is not a gesture.
  const lastPicked = useRef<number | null>(null)
  const shiftHeld = useRef(false)
  const toggle = (id: number) => {
    const anchor = lastPicked.current
    const range = shiftHeld.current && anchor != null && anchor !== id
    lastPicked.current = id
    setSelected((before) => {
      const next = new Set(before)
      if (range) {
        const ids = visiblePages.map((page) => page.id)
        const from = ids.indexOf(anchor)
        const to = ids.indexOf(id)
        if (from >= 0 && to >= 0) {
          const on = !before.has(id)
          for (const pageId of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) {
            if (on) next.add(pageId)
            else next.delete(pageId)
          }
          return next
        }
      }
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // The chosen pages that already have drafts, verified/manual blocks or an approval: ask first
  // whether to add, replace only the drafts, or replace everything (R9).
  const [askReplace, setAskReplace] = useState<{
    pagesWithDrafts: number
    drafts: number
    pagesWithHuman: number
    humanBlocks: number
    approvedPages: number
  } | null>(null)
  const onStartClick = () => {
    if (projectId === '' || selected.size === 0) return
    const picked = pages.filter((page) => selected.has(page.id))
    const withDrafts = picked.filter((page) => (page.drafts ?? 0) > 0)
    const drafts = withDrafts.reduce((sum, page) => sum + (page.drafts ?? 0), 0)
    const humanBlocks = picked.reduce(
      (sum, page) => sum + Math.max(0, (page.blocks ?? 0) - (page.drafts ?? 0)),
      0,
    )
    const pagesWithHuman = picked.filter(
      (page) => Math.max(0, (page.blocks ?? 0) - (page.drafts ?? 0)) > 0,
    ).length
    const approvedPages = picked.filter(
      (page) => page.status === 'approved' || page.status === 'exported',
    ).length
    if (drafts > 0 || humanBlocks > 0 || approvedPages > 0) {
      setAskReplace({
        pagesWithDrafts: withDrafts.length,
        drafts,
        pagesWithHuman,
        humanBlocks,
        approvedPages,
      })
      return
    }
    void start('replace_drafts')
  }

  const start = async (mode: 'replace_drafts' | 'merge' | 'replace_all', confirm = false) => {
    setAskReplace(null)
    if (projectId === '' || selected.size === 0) return
    setBusy(true)
    setError(null)
    try {
      const run = await apiPost<RecognitionRun>(`/projects/${projectId}/recognition-runs`, {
        page_ids: [...selected],
        engine: savedModelId != null ? 'model' : engine,
        ...(savedModelId != null ? { profile_id: savedModelId } : {}),
        mode,
        ...(mode === 'replace_all' ? { confirm } : {}),
        model_mode: documentCapable && asDocument ? 'document' : 'native',
        stop_policy:
          canManageInference && disableAfter && engine === 'model' ? 'disable_inference' : 'none',
      })
      setCurrentFetchedAt(Date.now())
      setCurrent(run)
      setRuns((before) => [run, ...before.filter((item) => item.id !== run.id)])
      void queryClient.invalidateQueries({ queryKey: queryKeys.recognitionRuns })
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="p-3">
      <PageHeader
        title={t('recognition.title')}
        aux={
          routeProjectId == null || (canEdit && projectId !== '') ? (
            <>
              {routeProjectId == null && (
                <Link to="/projects?nuovo=1" className="btn btn-sm no-underline">
                  {t('projects.new')}
                </Link>
              )}
              {canEdit && projectId !== '' && (
                <Link to={`/projects/${projectId}`} className="btn btn-sm no-underline">
                  {t('workflow.addPages')}
                </Link>
              )}
            </>
          ) : undefined
        }
      />

      {!canEdit && (
        <div className="mb-3">
          <Notice tone="neutral">{t('recognition.readOnlyNotice')}</Notice>
        </div>
      )}
      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}
      {backendRestartRequired && (
        <div className="mb-3">
          <Notice tone="warn">
            <span>{t('recognition.backendRestartRequired')}</span>{' '}
            <button
              type="button"
              className="font-semibold underline underline-offset-2"
              onClick={() => window.location.reload()}
            >
              {t('recognition.reloadAfterRestart')}
            </button>
          </Notice>
        </div>
      )}
      {current && (
        <div className="mb-3">
          <RunSummary
            run={current}
            canEdit={canEdit}
            onChange={(next) =>
              setCurrent((before) => (before ? { ...before, ...next, items: before.items } : next))
            }
            onError={setError}
          />
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1fr)_360px] items-start">
        <div className="min-w-0 space-y-3">
          <Module
            tab={t('recognition.pages')}
            flush
            aux={
              <span>
                {t('recognition.selected', { n: selected.size })}{' '}
                <span className="text-[color:var(--color-ink-3)]">
                  · {t('recognition.rangeHint')}
                </span>
              </span>
            }
          >
            <div className="flex flex-wrap items-end gap-3 border-b border-[color:var(--color-rule)] p-3">
              {routeProjectId == null && (
                <div className="min-w-56 flex-1">
                  <Field label={t('recognition.project')}>
                    <Select
                      ariaLabel={t('recognition.project')}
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
                </div>
              )}
              {collections && collections.collections.length > 0 && (
                <div className="min-w-44">
                  <Field label={t('scope.collection')}>
                    <Select
                      ariaLabel={t('scope.collection')}
                      value={String(collectionFilter)}
                      onChange={(v) =>
                        setCollectionFilter(
                          v === 'all' ? 'all' : v === UNASSIGNED ? UNASSIGNED : Number(v),
                        )
                      }
                      options={[
                        { value: 'all', label: t('scope.allCollections') },
                        ...collections.collections.map((c) => ({
                          value: String(c.id),
                          label: c.name,
                        })),
                        { value: UNASSIGNED, label: t('collections.none') },
                      ]}
                    />
                  </Field>
                </div>
              )}
              <div className="min-w-56 flex-1">
                <Field label={t('recognition.filterPages')}>
                  <input
                    value={pageQuery}
                    onChange={(e) => setPageQuery(e.target.value)}
                    className="fld"
                    placeholder={t('recognition.filterPagesHint')}
                  />
                </Field>
              </div>
              <button
                type="button"
                className="btn"
                disabled={visiblePages.length === 0}
                onClick={() =>
                  setSelected(
                    (before) => new Set([...before, ...visiblePages.map((page) => page.id)]),
                  )
                }
              >
                {t('recognition.selectAll')}
              </button>
              {/* The most frequent choice on a corpus already partly recognised: the pages that
                have no block yet. */}
              {unrecognized.length > 0 && unrecognized.length < scopedPages.length && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setSelected(new Set(unrecognized.map((page) => page.id)))}
                >
                  {t('recognition.selectUnrecognized', { n: unrecognized.length })}
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={selected.size === 0}
                onClick={() => setSelected(new Set())}
              >
                {t('recognition.clearSelection')}
              </button>
            </div>
            {pagesLoading ? (
              <div className="p-3">
                <LoadingGrid rows={8} label={t('common.loading')} />
              </div>
            ) : pages.length === 0 ? (
              <div className="flex flex-col items-start gap-2 p-6">
                <IconArchive size={22} />
                <p className="text-[13px] font-semibold">
                  {projects.length === 0
                    ? t('recognition.emptyNoArchive')
                    : projectId === ''
                      ? t('recognition.emptyChooseProject')
                      : t('recognition.emptyPages')}
                </p>
                <p className="max-w-[60ch] text-[12px] text-[color:var(--color-ink-2)]">
                  {projects.length === 0
                    ? t('recognition.emptyNoArchiveBody')
                    : projectId === ''
                      ? t('recognition.emptyChooseProjectBody')
                      : t('recognition.emptyPagesBody')}
                </p>
                {projects.length === 0 ? (
                  <Link to="/projects" className="btn btn-primary no-underline">
                    {t('recognition.emptyCreateArchive')}
                  </Link>
                ) : projectId !== '' ? (
                  <Link to={`/projects/${projectId}`} className="btn no-underline">
                    {t('recognition.emptyOpenProject')}
                  </Link>
                ) : null}
              </div>
            ) : visiblePages.length === 0 ? (
              <div className="p-6 text-[12px] text-[color:var(--color-ink-2)]">
                {t('recognition.noFilteredPages')}
              </div>
            ) : (
              <>
                <ul className="cascade grid grid-cols-2 border-l border-t border-[color:var(--color-rule)] sm:grid-cols-3 lg:grid-cols-5">
                  {renderedPages.map((page) => {
                    const checked = selected.has(page.id)
                    return (
                      <li
                        key={page.id}
                        className="border-b border-r border-[color:var(--color-rule)]"
                      >
                        <label
                          className={`block cursor-pointer ${checked ? 'bg-[color:var(--color-sig-wash)] outline outline-2 -outline-offset-2 outline-[color:var(--color-sig)]' : 'hover:bg-[color:var(--color-fill)]'}`}
                        >
                          <img
                            data-fade
                            src={`${API_BASE}/pages/${page.id}/thumbnail`}
                            alt=""
                            loading="lazy"
                            className="aspect-[3/4] w-full bg-white object-cover object-top"
                          />
                          <span className="flex items-center gap-2 border-t border-[color:var(--color-rule)] p-1.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onClick={(e) => {
                                shiftHeld.current = e.shiftKey
                              }}
                              onChange={() => toggle(page.id)}
                            />
                            <span
                              className="mono min-w-0 flex-1 truncate text-[11px]"
                              title={pageLabel(page)}
                            >
                              {pageShortLabel(page)}
                            </span>
                            {(page.drafts ?? 0) > 0 && (
                              <Badge tone="warn">
                                {t('home.draftsBadge', { n: page.drafts ?? 0 })}
                              </Badge>
                            )}
                            {!(page.drafts ?? 0) &&
                              (page.status === 'approved' || page.status === 'exported') && (
                                <Badge tone="ok">{t('vocab.status.approved')}</Badge>
                              )}
                          </span>
                        </label>
                      </li>
                    )
                  })}
                </ul>
                {renderedPages.length < visiblePages.length && (
                  <div className="flex items-center justify-center border-x border-b border-[color:var(--color-rule)] p-2">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setPageLimit((before) => before + INITIAL_PAGE_LIMIT)}
                    >
                      {t('recognition.showMorePages', {
                        n: visiblePages.length - renderedPages.length,
                      })}
                    </button>
                  </div>
                )}
              </>
            )}
          </Module>

          <ConsensusRunTray
            consensus={consensus}
            fallbackPageId={[...selected][0]}
            canEdit={canEdit}
          />
        </div>

        <div className="space-y-3">
          {/* The panel stays in view while the list scrolls: whoever chooses pages at the bottom
              has the mode switch, model and "Start" within reach without going back up. */}
          <div className="xl:sticky xl:top-[calc(var(--sticky-header-h,52px)+var(--focus-clearance,12px))] xl:z-10 xl:bg-[color:var(--color-sheet)]">
            <Tabs
              ariaLabel={t('recognition.modeLabel')}
              value={launchMode}
              onChange={setLaunchMode}
              className="flex flex-col gap-3"
              listClassName="grid grid-cols-2 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-1"
              tabClassName={(_item, selected) =>
                `h-8 rounded-[3px] text-[12px] transition-colors ${
                  selected
                    ? 'border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] font-semibold text-[color:var(--color-ink)]'
                    : 'font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
                }`
              }
              panelClassName=""
              items={[
                {
                  value: 'single',
                  label: t('recognition.modeSingle'),
                  panel: (
                    <Module tab={t('recognition.newRun')}>
                      <Field label={t('recognition.engine')}>
                        <Select
                          ariaLabel={t('recognition.engine')}
                          value={engine}
                          onChange={(v) => {
                            setEngineTouched(true)
                            setEngine(v as RecognitionEngine)
                          }}
                          options={[
                            ...savedModels.map((item) => ({
                              value: `profile:${item.id}`,
                              label: item.name,
                              group: t('recognition.savedModels'),
                            })),
                            {
                              value: 'model',
                              disabled: !inference.enabled || !modelAvailable,
                              label: inference.enabled
                                ? t('recognition.activeModelNamed', {
                                    name: nameOf(inference.adapterId) ?? (inference.model || '—'),
                                  })
                                : t('recognition.activeModelOff'),
                              group: t('recognition.otherEngines'),
                            },
                            {
                              value: 'ocr',
                              label: t('recognition.localOcr'),
                              group: t('recognition.otherEngines'),
                            },
                          ]}
                        />
                      </Field>
                      <p className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">
                        {t(
                          savedModelId != null
                            ? 'recognition.savedModelHint'
                            : engine === 'model'
                              ? 'recognition.servedModelHint'
                              : 'recognition.localOcrHint',
                        )}
                      </p>
                      {savedModelId == null && (!inference.enabled || !modelAvailable) && (
                        <p className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">
                          {t('recognition.activeModelUnavailableHint')}{' '}
                          <Link
                            to={modelsUrl}
                            className="font-semibold underline underline-offset-2"
                          >
                            {t('recognition.configureInModels')}
                          </Link>
                        </p>
                      )}
                      {savedModelNoKey && (
                        <Notice tone="warn">
                          {t('recognition.savedModelNoKey')}{' '}
                          <Link
                            to={modelsUrl}
                            className="font-semibold underline underline-offset-2"
                          >
                            {t('recognition.manageModelsAndKeys')}
                          </Link>
                        </Notice>
                      )}
                      {engine === 'model' && !inference.isCloud && runtimeWarning?.vram_warning && (
                        <Notice tone="warn">{runtimeWarning.vram_warning}</Notice>
                      )}
                      {engine === 'model' &&
                        !inference.isCloud &&
                        runtimeWarning?.local_serve_blocker && (
                          <Notice tone="sig">{runtimeWarning.local_serve_blocker}</Notice>
                        )}
                      {engine === 'model' &&
                        inference.enabled &&
                        !modelAvailable &&
                        !noLocalGpu && (
                          <Notice tone="warn">
                            {t('recognition.unreachableNotice', { url: inference.url })}
                          </Notice>
                        )}
                      {engine === 'ocr' && engines && !engines.ocr.available && (
                        <Notice tone="sig">{t('recognition.ocrMissingNotice')}</Notice>
                      )}
                      {noLocalGpu && (
                        <Notice tone="warn">
                          {localRuntimeAvailable ? (
                            <>
                              <b className="font-semibold">{t('recognition.modelNotLocalHere')}</b>{' '}
                              {t('recognition.modelNotLocalHereBody')}
                            </>
                          ) : (
                            <>
                              <b className="font-semibold">{t('recognition.noLocalGpu')}</b>{' '}
                              {caps?.cuda_note === 'WSL2'
                                ? t('recognition.noLocalGpuWslBody')
                                : t('recognition.noLocalGpuBody')}
                            </>
                          )}
                        </Notice>
                      )}
                      <div className="mt-3 border-y border-[color:var(--color-rule)] py-2">
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold">
                              {savedModel
                                ? savedModel.name
                                : engine === 'model'
                                  ? (nameOf(inference.adapterId) ?? (inference.model || '—'))
                                  : t('recognition.localOcr')}
                            </div>
                            <div className="mono truncate text-[11px] text-[color:var(--color-ink-3)]">
                              {savedModel
                                ? `${savedModel.served_model_name} · ${t('recognition.savedModelWhere')}`
                                : engine === 'model'
                                  ? inference.provider
                                    ? t(`recognition.provider.${inference.provider}`)
                                    : t(
                                        inference.isCloud
                                          ? 'recognition.locationCloud'
                                          : 'recognition.locationLocal',
                                      )
                                  : t('recognition.locationCpu')}
                            </div>
                          </div>
                          <Badge tone={modelReady ? 'ok' : 'warn'}>
                            {engine === 'ocr'
                              ? ocrReady
                                ? t('recognition.modelReady')
                                : t('recognition.ocrMissing')
                              : savedModel
                                ? savedModelNoKey
                                  ? t('recognition.keyMissing')
                                  : t('recognition.modelReady')
                                : !inference.enabled
                                  ? t('recognition.modelOff')
                                  : modelReady
                                    ? t('recognition.modelReady')
                                    : t('recognition.modelUnreachable')}
                          </Badge>
                        </div>
                        {engine === 'model' && (
                          <Link
                            to={modelsUrl}
                            className="mt-2 inline-block text-[11px] font-semibold no-underline"
                          >
                            {inference.enabled
                              ? t('recognition.changeModel')
                              : t('recognition.chooseModel')}
                          </Link>
                        )}
                      </div>
                      {documentCapable && (
                        <label className="mt-3 flex items-start gap-2 text-[12px]">
                          <input
                            type="checkbox"
                            checked={asDocument}
                            onChange={(e) => setAsDocument(e.target.checked)}
                          />
                          <span>
                            <b className="font-semibold">{t('recognition.asDocument')}</b>
                            <span className="mt-0.5 block text-[11px] text-[color:var(--color-ink-3)]">
                              {t('recognition.asDocumentHint')}
                            </span>
                          </span>
                        </label>
                      )}
                      {engine === 'model' && canManageInference && (
                        <label className="mt-3 flex items-start gap-2 text-[12px]">
                          <input
                            type="checkbox"
                            checked={disableAfter}
                            onChange={(e) => setDisableAfter(e.target.checked)}
                          />
                          <span>
                            <b className="font-semibold">{t('recognition.stopAfter')}</b>
                            <span className="mt-0.5 block text-[11px] text-[color:var(--color-ink-3)]">
                              {t('recognition.stopAfterHint')}
                            </span>
                          </span>
                        </label>
                      )}
                      <button
                        type="button"
                        onClick={onStartClick}
                        disabled={
                          !canEdit ||
                          backendRestartRequired ||
                          busy ||
                          projectId === '' ||
                          selected.size === 0 ||
                          !modelReady
                        }
                        className="btn btn-primary mt-4 w-full justify-center"
                      >
                        <IconPlayground size={13} />
                        {busy ? t('recognition.starting') : t('recognition.start')}
                      </button>
                    </Module>
                  ),
                },
                {
                  value: 'compare',
                  label: t('recognition.modeCompare'),
                  panel: (
                    <ConsensusLauncher
                      consensus={consensus}
                      projectId={projectId}
                      pageIds={[...selected]}
                      canEdit={canEdit}
                      modelsUrl={modelsUrl}
                    />
                  ),
                },
              ]}
            />
          </div>

          <Collapsible tab={t('recognition.recent')} quiet flush>
            {runs.length === 0 ? (
              <p className="p-3 text-[12px] text-[color:var(--color-ink-2)]">
                {t('recognition.noRuns')}
              </p>
            ) : (
              <ul className="divide-y divide-[color:var(--color-rule)]">
                {runs.slice(0, 8).map((run) => (
                  <li key={run.id}>
                    <Link
                      to={projectPath(run.project_id, `recognitions/${run.id}`)}
                      className="flex items-center gap-2 p-2 text-[12px] no-underline hover:bg-[color:var(--color-fill)]"
                    >
                      <span className="mono text-[11px]">#{run.id}</span>
                      <span className="min-w-0 flex-1 truncate">{runTitle(run, nameOf)}</span>
                      <Badge tone={runTone(run)}>{runLabel(run, t)}</Badge>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Collapsible>
        </div>
      </div>
      {askReplace &&
        (() => {
          const hasProtected = askReplace.approvedPages > 0 || askReplace.humanBlocks > 0
          return (
            <Modal
              title={t(hasProtected ? 'recognition.replace.titleAll' : 'recognition.replace.title')}
              onClose={() => setAskReplace(null)}
              footer={
                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    data-autofocus
                    className="btn"
                    onClick={() => setAskReplace(null)}
                  >
                    {t('common.cancel')}
                  </button>
                  <button type="button" className="btn" onClick={() => void start('merge')}>
                    {t('recognition.replace.merge')}
                  </button>
                  {askReplace.drafts > 0 && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void start('replace_drafts')}
                    >
                      {t('recognition.replace.replace')}
                    </button>
                  )}
                  {hasProtected && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => void start('replace_all', true)}
                    >
                      {t('recognition.replace.replaceAll')}
                    </button>
                  )}
                </div>
              }
            >
              <div className="space-y-2 p-3 text-[13px]">
                {askReplace.drafts > 0 && (
                  <p>
                    {t('recognition.replace.body', {
                      pages: askReplace.pagesWithDrafts,
                      drafts: askReplace.drafts,
                    })}
                  </p>
                )}
                {askReplace.approvedPages > 0 ? (
                  <p>
                    {t('recognition.replace.approvedBody', {
                      pages: askReplace.approvedPages,
                      blocks: askReplace.humanBlocks,
                    })}
                  </p>
                ) : askReplace.humanBlocks > 0 ? (
                  <p>
                    {t('recognition.replace.humanBody', {
                      pages: askReplace.pagesWithHuman,
                      blocks: askReplace.humanBlocks,
                    })}
                  </p>
                ) : null}
                {askReplace.drafts > 0 && (
                  <p className="text-[12px] text-[color:var(--color-warn)]">
                    {t('recognition.replace.warning')}
                  </p>
                )}
                {hasProtected && (
                  <p className="border border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] p-2 text-[12px] text-[color:var(--color-warn)]">
                    {t('recognition.replace.replaceAllWarning')}
                  </p>
                )}
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {t('recognition.replace.mergeHint')}
                </p>
              </div>
            </Modal>
          )
        })()}
    </div>
  )
}
