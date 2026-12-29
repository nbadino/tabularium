import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import type { ScopeChoice } from '../app/CollectionScopePicker'
import CollectionScopePicker, { scopeIsEmpty, WHOLE_PROJECT } from '../app/CollectionScopePicker'
import { scopeLabel, useCollections } from '../app/collections'
import { useConfirm } from '../app/confirm'
import { DataTable, Th } from '../app/DataTable'
import { IconDataset, IconPlus } from '../app/icons'
import { useInference } from '../app/inference'
import ManualValidationPicker from '../app/ManualValidationPicker'
import { useModelNames } from '../app/models/names'
import { PipelineStrip } from '../app/PipelineView'
import { buildPipeline, usePipelineState } from '../app/pipeline'
import { projectPath } from '../app/projectPaths'
import {
  Badge,
  Collapsible,
  ErrorNotice,
  Field,
  FieldGroup,
  Module,
  Notice,
  PageHeader,
  Select,
  WarnNotice,
} from '../app/ui'
import { tn, useI18n } from '../i18n'
import { apiDelete, apiGet, apiPost } from '../lib/api'
import { DEFAULT_MODEL_ID } from '../lib/constants'
import { formatDateTime } from '../lib/dates'
import type { DatasetReport, DatasetStatus, PageItem } from '../lib/types'
import { familyLabel, lines as linesPlural, splitStrategyLabel } from '../lib/vocab'

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

export default function DatasetPage() {
  const { t, locale } = useI18n()
  const confirm = useConfirm()
  const inference = useInference()
  const nameOf = useModelNames()
  const [projectId, setProjectId] = useState<number | ''>('')
  const [ratio, setRatio] = useState(0.9)
  const [seed, setSeed] = useState(42)
  const [splitStrategy, setSplitStrategy] = useState('page')
  const [splitMode, setSplitMode] = useState<'auto' | 'manual'>('auto')
  const [manualValIds, setManualValIds] = useState<number[]>([])
  const [approvedOnly, setApprovedOnly] = useState(true)
  const [pilotOnly, setPilotOnly] = useState(false)
  const [excludeUnclearGap, setExcludeUnclearGap] = useState(false)
  const [adapterId, setAdapterId] = useState(DEFAULT_MODEL_ID)
  const [scope, setScope] = useState<ScopeChoice>(WHOLE_PROJECT)
  const [projectPages, setProjectPages] = useState<PageItem[]>([])
  const adapterTouched = useRef(false)
  const [adapters, setAdapters] = useState<
    Array<{
      adapter_id: string
      display_name: string
      tasks: string[]
      training_types: string[]
      export_ready?: boolean
    }>
  >([])
  const [building, setBuilding] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [paddleBuilding, setPaddleBuilding] = useState(false)
  const [paddleManifest, setPaddleManifest] = useState<{
    counts?: { layout?: Record<string, number>; rec?: Record<string, number> }
    files?: Record<string, string>
    warnings?: string[]
  } | null>(null)
  const [status, setStatus] = useState<DatasetStatus>({ built: false, report: null })
  /**
   * Pages with only generated drafts: they are not training data until someone verifies them, and
   * the dataset must say so.
   */
  const [draftOnlyPages, setDraftOnlyPages] = useState<number | null>(null)
  const [error, setError] = useState<unknown>(null)
  const activeAdapterNotExportable = Boolean(
    inference.model &&
      inference.adapterId &&
      adapters.length > 0 &&
      !adapters.some((adapter) => adapter.adapter_id === inference.adapterId),
  )

  useEffect(() => {
    apiGet<{
      items: Array<{
        adapter_id: string
        display_name: string
        tasks: string[]
        training_types: string[]
        export_ready?: boolean
      }>
    }>('/system/model-adapters')
      // Only adapters with a really supported export (`supports_export`, probed on the backend
      // side like the prefill modes): the builder calls `prompt_for` for every family, so a stub
      // adapter or one without a prompt for a family (dots.ocr, PaddleOCR-VL, the recipe-only
      // stubs) would produce a build that always ends in NotImplementedError — it must not be
      // offered.
      .then((r) => setAdapters(r.items.filter((a) => a.export_ready !== false)))
      .catch(() => setAdapters([]))
  }, [])

  useEffect(() => {
    if (adapterTouched.current || !inference.adapterId || !adapters.length) return
    if (adapters.some((adapter) => adapter.adapter_id === inference.adapterId)) {
      setAdapterId(inference.adapterId)
    }
  }, [adapters, inference.adapterId])

  const onProject = async (pid: number | '') => {
    setProjectId(pid)
    writeActiveProject(pid === '' ? null : pid)
    setStatus({ built: false, report: null })
    setSplitMode('auto')
    setManualValIds([])
    if (pid === '') return
    try {
      const nextStatus = await apiGet<DatasetStatus>(`/projects/${pid}/datasets`)
      setStatus(nextStatus)
      if (nextStatus.report?.split?.mode === 'manual') {
        setSplitMode('manual')
        setManualValIds(nextStatus.report.pages.val_ids ?? [])
      }
    } catch (e) {
      setError(e)
    }
  }

  const routeProjectId = useRouteProjectId()

  const projects = useProjects((pid) => void onProject(pid), setError)

  const build = async () => {
    if (projectId === '') return
    if (status.built) {
      const ok = await confirm({
        title: t('dataset.overwriteTitle'),
        message: t('dataset.overwriteConfirmMsg'),
        acceptLabel: t('dataset.confirmOverwrite'),
      })
      if (!ok) return
    }
    setBuilding(true)
    setError(null)
    try {
      const rep = await apiPost<DatasetReport>(`/projects/${projectId}/datasets/build`, {
        split_ratio: ratio,
        seed,
        split_strategy: splitStrategy,
        split_mode: splitMode,
        validation_page_ids: splitMode === 'manual' ? activeManualValIds : undefined,
        approved_only: approvedOnly,
        pilot_only: pilotOnly,
        exclude_unclear_gap: excludeUnclearGap,
        adapter_id: adapterId,
        scope,
      })
      setStatus({ built: true, report: rep })
    } catch (e) {
      setError(e)
    } finally {
      setBuilding(false)
    }
  }

  const removeDataset = async () => {
    if (projectId === '' || deleting) return
    const ok = await confirm({
      title: t('dataset.deleteTitle'),
      message: t('dataset.deleteConfirmMsg'),
      acceptLabel: t('dataset.deleteBtn'),
    })
    if (!ok) return
    setDeleting(true)
    setError(null)
    try {
      await apiDelete(`/projects/${projectId}/datasets`)
      setStatus({ built: false, report: null })
    } catch (e) {
      setError(e)
    } finally {
      setDeleting(false)
    }
  }

  const buildPaddle = async () => {
    if (projectId === '') return
    setPaddleBuilding(true)
    setError(null)
    try {
      setPaddleManifest(
        await apiPost(`/projects/${projectId}/datasets/build-paddle`, {
          split_ratio: ratio,
          seed,
          approved_only: approvedOnly,
          split_mode: splitMode,
          validation_page_ids: splitMode === 'manual' ? activeManualValIds : undefined,
        }),
      )
    } catch (e) {
      setError(e)
    } finally {
      setPaddleBuilding(false)
    }
  }

  const project = projects.find((p) => p.id === projectId) ?? null
  const { overview: collections } = useCollections(projectId === '' ? null : projectId)
  const hasCollections = (collections?.collections.length ?? 0) > 0
  useEffect(() => setScope(WHOLE_PROJECT), [projectId])
  const { workflow, training } = usePipelineState(projectId === '' ? null : projectId, {
    dataset: false,
    runs: false,
  })
  useEffect(() => {
    setDraftOnlyPages(null)
    setProjectPages([])
    if (projectId === '') return
    let alive = true
    apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)
      .then((r) => {
        if (!alive) return
        setProjectPages(r.items)
        setDraftOnlyPages(r.items.filter((p) => p.status === 'new' && (p.drafts ?? 0) > 0).length)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectId])

  const { goldPageIds, pilotPageIds } = useMemo(() => {
    const protocol = (
      project?.settings_json as {
        study_protocol?: { gold_pages?: unknown[]; pilot_pages?: unknown[] }
      } | null
    )?.study_protocol
    const toIdSet = (values: unknown[] | undefined) =>
      new Set((values ?? []).map((v) => Number(v)).filter((n) => Number.isFinite(n)))
    return {
      goldPageIds: toIdSet(protocol?.gold_pages),
      pilotPageIds: toIdSet(protocol?.pilot_pages),
    }
  }, [project])

  const { eligiblePages, goldExcludedCount } = useMemo(() => {
    let goldCount = 0
    const eligible: PageItem[] = []
    for (const page of projectPages) {
      if ((page.blocks ?? 0) <= 0) continue
      if (goldPageIds.has(page.id)) {
        goldCount += 1
        continue
      }
      if (approvedOnly && page.status !== 'approved' && page.status !== 'exported') continue
      if (pilotOnly && !pilotPageIds.has(page.id)) continue
      if (scope.kind === 'collections') {
        const inSelected =
          page.collection_id != null && scope.collection_ids.includes(page.collection_id)
        const inUnassigned = page.collection_id == null && scope.include_unassigned
        if (!inSelected && !inUnassigned) continue
      }
      eligible.push(page)
    }
    return { eligiblePages: eligible, goldExcludedCount: goldCount }
  }, [projectPages, goldPageIds, pilotPageIds, approvedOnly, pilotOnly, scope])

  const eligibleIdSet = useMemo(() => new Set(eligiblePages.map((p) => p.id)), [eligiblePages])
  const activeManualValIds = useMemo(
    () => manualValIds.filter((id) => eligibleIdSet.has(id)),
    [manualValIds, eligibleIdSet],
  )
  const filteredOutManualValCount = manualValIds.length - activeManualValIds.length
  const manualTrainCount = eligiblePages.length - activeManualValIds.length
  const manualSplitInvalid =
    splitMode === 'manual' && (activeManualValIds.length === 0 || manualTrainCount === 0)
  const approvedPages = workflow?.approved_pages ?? 0
  const humanPages =
    (workflow?.counts.annotated ?? 0) + (workflow?.counts.review ?? 0) + (workflow?.counts.qa ?? 0)
  const nextStudio =
    projectId !== ''
      ? workflow?.next_page
        ? projectPath(Number(projectId), 'studio', { page: workflow.next_page.id })
        : projectPath(Number(projectId), 'studio')
      : '/projects'
  const stages = buildPipeline({ project, workflow, dataset: status, training })

  const report = status.report
  // The path declares the stage "Blocked" when an approved page is missing: the command cannot
  // then behave as if it were available. With "approved pages only" active and zero approved
  // pages, an export would produce an empty dataset — and an empty dataset is not a success.
  const exportWouldBeEmpty = approvedOnly && workflow != null && workflow.approved_pages === 0

  return (
    <div className="p-3">
      <PageHeader title={t('dataset.title')} />

      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      {projectId !== '' && workflow && <PipelineStrip stages={stages} here="dataset" />}

      {/* What would enter the dataset, before building it: the model's drafts are not truth, and
          a corpus recognised in full can have zero usable pages. */}
      {projectId !== '' && workflow && (
        <div className="mb-3">
          <Module tab={t('dataset.material.title')} quiet>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-[12px]">
              <span>
                <b className="mono text-[18px]">{approvedPages}</b>{' '}
                {tn('dataset.material.approvedWord', approvedPages)}
              </span>
              <span>
                <b className="mono text-[18px]">{humanPages}</b> {t('dataset.material.annotated')}
              </span>
              {draftOnlyPages != null && (
                <span>
                  <b className="mono text-[18px]">{draftOnlyPages}</b>{' '}
                  {t('dataset.material.drafts')}
                </span>
              )}
              <Link to={nextStudio} className="btn btn-sm ml-auto no-underline">
                {t('dataset.material.openStudio')}
              </Link>
            </div>
            <p className="mt-2 max-w-[80ch] text-[11px] text-[color:var(--color-ink-2)]">
              {approvedOnly ? t('dataset.material.hintApproved') : t('dataset.material.hintAll')}
            </p>
          </Module>
        </div>
      )}

      <div className="mb-3">
        <Module tab={t('dataset.build')}>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {routeProjectId == null && (
              <Field label={t('dataset.project')}>
                <Select
                  value={projectId === '' ? '' : String(projectId)}
                  onChange={(v) => void onProject(v === '' ? '' : Number(v))}
                  ariaLabel={t('dataset.project')}
                  className="fld"
                  options={[
                    { value: '', label: t('common.chooseProject') },
                    ...projects.map((p) => ({ value: String(p.id), label: p.name })),
                  ]}
                />
              </Field>
            )}
          </div>

          {hasCollections && collections && (
            <CollectionScopePicker overview={collections} value={scope} onChange={setScope} />
          )}

          {/* Validation split mode segmented control */}
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <span className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
              {t('dataset.splitModeLabel')}
            </span>
            <div
              role="group"
              aria-label={t('dataset.splitModeLabel')}
              className="inline-flex border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-0.5"
            >
              <button
                type="button"
                aria-pressed={splitMode === 'auto'}
                onClick={() => setSplitMode('auto')}
                className={`px-3 py-1 text-[12px] font-medium transition-colors ${
                  splitMode === 'auto'
                    ? 'bg-[color:var(--color-ink)] text-white'
                    : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
                }`}
              >
                {t('dataset.splitModeAuto')}
              </button>
              <button
                type="button"
                aria-pressed={splitMode === 'manual'}
                onClick={() => setSplitMode('manual')}
                className={`px-3 py-1 text-[12px] font-medium transition-colors ${
                  splitMode === 'manual'
                    ? 'bg-[color:var(--color-ink)] text-white'
                    : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
                }`}
              >
                {t('dataset.splitModeManual')}
              </button>
            </div>
          </div>

          {splitMode === 'auto' ? (
            /* The defaults fit most projects: they are stated in one line, and every
                choice (share, split, scope, seed, adapter, pilot) sits under Parameters. */
            <p className="text-[12px] text-[color:var(--color-ink-2)]">
              {t('dataset.summary', {
                pct: (ratio * 100).toFixed(0),
                unit: splitStrategyLabel(splitStrategy).toLocaleLowerCase(),
                scope: t(approvedOnly ? 'dataset.scopeApproved' : 'dataset.scopeAll'),
              })}
            </p>
          ) : (
            <ManualValidationPicker
              eligiblePages={eligiblePages}
              validationIds={activeManualValIds}
              onChangeValidationIds={setManualValIds}
              collections={collections}
              goldExcludedCount={goldExcludedCount}
              filteredOutCount={filteredOutManualValCount}
            />
          )}

          <div className="mt-3">
            <Collapsible tab={t('dataset.params')} quiet>
              <div className="grid gap-3 sm:grid-cols-2">
                {splitMode === 'auto' && (
                  <>
                    <FieldGroup
                      legend={t('dataset.trainShare', { pct: (ratio * 100).toFixed(0) })}
                      hint={t('dataset.trainShareHint', { pct: (100 - ratio * 100).toFixed(0) })}
                    >
                      <div className="mt-1.5 flex flex-wrap items-center gap-2">
                        <input
                          type="range"
                          min={0.5}
                          max={0.95}
                          step={0.05}
                          value={ratio}
                          onChange={(e) => setRatio(Number(e.target.value))}
                          aria-label={t('dataset.trainShareLabel')}
                          className="min-w-0 flex-1"
                        />
                        <div className="flex items-center gap-1">
                          {[0.8, 0.7, 0.5].map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setRatio(preset)}
                              aria-pressed={Math.abs(ratio - preset) < 0.001}
                              className={`btn btn-sm !px-1.5 !py-0.5 mono text-[11px] ${Math.abs(ratio - preset) < 0.001 ? '!bg-[color:var(--color-ink)] !text-white' : ''}`}
                            >
                              {Math.round(preset * 100)}/{Math.round((1 - preset) * 100)}
                            </button>
                          ))}
                        </div>
                      </div>
                    </FieldGroup>
                    <Field label={t('dataset.splitUnit')} hint={t('dataset.splitUnitHint')}>
                      <Select
                        value={splitStrategy}
                        onChange={setSplitStrategy}
                        ariaLabel={t('dataset.splitUnit')}
                        className="fld"
                        options={[
                          'page',
                          'issue',
                          'year',
                          'source',
                          'scanner',
                          'collection',
                          'page_type',
                        ].map((k) => ({
                          value: k,
                          label: splitStrategyLabel(k),
                        }))}
                      />
                    </Field>
                    <Field label={t('dataset.seed')} hint={t('dataset.seedHint')}>
                      <input
                        type="number"
                        value={seed}
                        onChange={(e) => setSeed(Number(e.target.value))}
                        className="fld fld-mono"
                      />
                    </Field>
                  </>
                )}
                <Field label={t('dataset.adapter')} hint={t('dataset.adapterHint')}>
                  <Select
                    value={adapterId}
                    onChange={(v) => {
                      adapterTouched.current = true
                      setAdapterId(v)
                    }}
                    ariaLabel={t('dataset.adapter')}
                    className="fld"
                    options={(adapters.length
                      ? adapters
                      : [
                          {
                            adapter_id: DEFAULT_MODEL_ID,
                            display_name: 'MonkeyOCRv2 Parsing',
                            tasks: [],
                            training_types: [],
                          },
                        ]
                    ).map((a) => ({
                      value: a.adapter_id,
                      label: a.display_name,
                    }))}
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-1 sm:col-span-2">
                  <label className="flex cursor-pointer items-center gap-2 text-[12px]">
                    <input
                      type="checkbox"
                      checked={approvedOnly}
                      onChange={(e) => setApprovedOnly(e.target.checked)}
                    />
                    {t('dataset.approvedOnly')}
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-[12px]">
                    <input
                      type="checkbox"
                      checked={pilotOnly}
                      onChange={(e) => setPilotOnly(e.target.checked)}
                    />
                    {t('dataset.pilotOnly')}
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-[12px]">
                    <input
                      type="checkbox"
                      checked={excludeUnclearGap}
                      onChange={(e) => setExcludeUnclearGap(e.target.checked)}
                    />
                    {t('dataset.excludeUnclearGap')}
                  </label>
                </div>
              </div>
            </Collapsible>
          </div>
          {activeAdapterNotExportable && (
            <WarnNotice title={t('dataset.inferenceAdapterNotExportableTitle')}>
              {t('dataset.inferenceAdapterNotExportableBody', {
                model: nameOf(inference.adapterId) ?? inference.model,
              })}
            </WarnNotice>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void build()}
              disabled={
                building ||
                projectId === '' ||
                exportWouldBeEmpty ||
                scopeIsEmpty(scope) ||
                manualSplitInvalid
              }
              title={
                exportWouldBeEmpty
                  ? t('dataset.buildEmptyTitle')
                  : manualSplitInvalid
                    ? t('dataset.manualNeedBothHint')
                    : undefined
              }
              className="btn btn-primary"
            >
              <IconPlus size={13} />
              {building ? t('dataset.building') : t('dataset.buildBtn')}
            </button>
            {status.built && (
              <button
                type="button"
                onClick={() => void removeDataset()}
                disabled={building || deleting}
                className="btn btn-danger"
              >
                {t('dataset.deleteBtn')}
              </button>
            )}
            {exportWouldBeEmpty && !building && (
              <span className="text-[11px] text-[color:var(--color-ink-2)]">
                {t('dataset.buildEmptyHint')}
              </span>
            )}
            {!exportWouldBeEmpty && manualSplitInvalid && !building && (
              <span className="text-[11px] text-[color:var(--color-ink-2)]">
                {t('dataset.manualNeedBothHint')}
              </span>
            )}
          </div>
          <div className="mt-3">
            <Collapsible tab={t('dataset.alternatives')} quiet aux={t('dataset.optional')}>
              <p className="mb-2 max-w-[75ch] text-[12px] text-[color:var(--color-ink-2)]">
                {t('dataset.alternativesHint')}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {/* Only the views of *other models* (PaddleX layout, PP-OCR rec): the training
                    dataset is prepared in the Training Center, which knows which toolchain and
                    which prompts are needed. */}
                <button
                  type="button"
                  onClick={() => void buildPaddle()}
                  disabled={paddleBuilding || projectId === ''}
                  className="btn"
                >
                  {paddleBuilding ? t('dataset.paddleBuilding') : t('dataset.paddleBuild')}
                </button>
              </div>
              {paddleManifest && (
                <p role="status" className="mt-2 mono text-[11px] text-[color:var(--color-ok)]">
                  {t('dataset.paddleReady', {
                    rec:
                      (paddleManifest.counts?.rec?.train ?? 0) +
                      (paddleManifest.counts?.rec?.val ?? 0),
                    layout: paddleManifest.counts?.layout?.train ?? 0,
                  })}
                </p>
              )}
            </Collapsible>
          </div>
        </Module>
      </div>

      {report ? (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <Module tab={t('dataset.pagesWithBlocks')} quiet>
              <div className="mono text-[26px] font-semibold leading-none">
                {report.pages.with_blocks}
              </div>
              <p className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">
                {t('dataset.trainVal', { train: report.pages.train, val: report.pages.val })}
              </p>
              {(hasCollections || report.collection_scope?.kind === 'collections') && (
                <p className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">
                  {t('scope.builtFrom', { scope: scopeLabel(report.collection_scope) })}
                </p>
              )}
            </Module>
            <Module tab={t('dataset.cropsGenerated')} quiet>
              <div className="mono text-[26px] font-semibold leading-none">
                {report.crops_generated}
              </div>
              <p className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">
                {report.split.mode === 'manual'
                  ? t('dataset.splitManual')
                  : t('dataset.splitSeed', {
                      pct: (report.split.ratio * 100).toFixed(0),
                      seed: report.split.seed,
                    })}
              </p>
            </Module>
            <Module
              tab={t('dataset.lastBuild')}
              quiet
              aux={
                report.pages.with_blocks === 0 ? (
                  <Badge tone="warn">{t('dataset.emptyBuild')}</Badge>
                ) : undefined
              }
            >
              <div className="mono text-[17px] font-semibold leading-tight">
                {formatDateTime(report.built_at, locale)}
              </div>
              <p className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">
                {report.pages.with_blocks === 0
                  ? t('dataset.emptyBuildHint')
                  : t('dataset.localTime')}
              </p>
            </Module>
          </div>

          <Module tab={t('dataset.perFamily')} quiet flush>
            <DataTable
              caption={t('dataset.perFamily')}
              className="w-full border-collapse text-[12px]"
            >
              <thead className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]">
                <tr>
                  <Th className="px-2 py-1 text-left text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                    {t('dataset.family')}
                  </Th>
                  <Th className="px-2 py-1 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                    {t('dataset.train')}
                  </Th>
                  <Th className="px-2 py-1 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                    {t('dataset.validation')}
                  </Th>
                  <Th className="px-2 py-1 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                    {t('dataset.total')}
                  </Th>
                </tr>
              </thead>
              <tbody className="ruled">
                {Object.entries(report.counts).map(([fam, c]) => (
                  <tr key={fam}>
                    <td className="px-2 py-1">{familyLabel(fam)}</td>
                    <td className="mono px-2 py-1 text-right">{c.train}</td>
                    <td className="mono px-2 py-1 text-right">{c.val}</td>
                    <td className="mono px-2 py-1 text-right font-semibold">{c.train + c.val}</td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </Module>

          {status.stale && <Notice tone="warn">{t('dataset.stale')}</Notice>}
          {report.warnings.length > 0 && (
            <WarnNotice title={tn('common.warningsCount', report.warnings.length)}>
              <p>{t('dataset.warningSummary')}</p>
              <Link
                to={projectPath(Number(projectId), 'studio')}
                className="btn btn-sm mt-2 no-underline"
              >
                {t('dataset.material.openStudio')}
              </Link>
              <details className="mt-3">
                <summary className="cursor-pointer font-semibold">
                  {t('dataset.warningDetails')}
                </summary>
                <ul className="mt-2 list-inside list-disc space-y-0.5">
                  {report.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </details>
            </WarnNotice>
          )}

          {report.pages.with_blocks > 0 && report.pages.val === 0 && (
            <Notice tone="warn">{t('dataset.needsHeldOut')}</Notice>
          )}
          {report.pages.with_blocks > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 py-4">
              <p className="max-w-[75ch] text-[13px]">{t('dataset.trainingNext')}</p>
              <Link
                to={projectPath(Number(projectId), 'fine-tuning/train', { view: 'new' })}
                className="btn btn-primary no-underline"
              >
                {t('ux.configureTraining')}
              </Link>
            </div>
          )}

          <Collapsible tab={t('dataset.generatedFiles')} quiet flush>
            <p className="mono mb-2 break-all text-[11px] text-[color:var(--color-ink-3)]">
              {report.dataset_dir}
            </p>
            <ul className="ruled">
              {report.files.map((f) => (
                <li key={f.path} className="flex gap-3 px-2 py-1 text-[12px]">
                  <span className="mono min-w-0 flex-1 truncate" title={f.path}>
                    {f.path.split('/').pop()}
                  </span>
                  <span className="mono shrink-0 text-[color:var(--color-ink-2)]">
                    {linesPlural(f.lines)}
                  </span>
                  <span className="mono w-20 shrink-0 text-right text-[color:var(--color-ink-2)]">
                    {fmtSize(f.size)}
                  </span>
                </li>
              ))}
            </ul>
          </Collapsible>

          {Object.entries(report.sample_lines)
            .filter(([, lines]) => lines.length > 0)
            .map(([fam, lines]) => (
              <Collapsible key={fam} tab={t('dataset.preview', { family: familyLabel(fam) })} quiet>
                <p className="mb-2 max-w-[80ch] text-[12px] text-[color:var(--color-ink-2)]">
                  {t('dataset.previewIntro')}
                </p>
                {lines.map((l, i) => (
                  <pre
                    key={i}
                    className="mono mb-2 overflow-x-auto border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[11px] leading-relaxed"
                  >
                    {l.length > 700 ? l.slice(0, 700) + '…' : l}
                  </pre>
                ))}
              </Collapsible>
            ))}
        </div>
      ) : (
        <Module tab={t('dataset.noExport')} quiet>
          <div className="flex flex-col items-start gap-2 py-4">
            <IconDataset size={22} />
            <p className="text-[13px] font-semibold">
              {projectId === '' ? t('dataset.noExportSelect') : t('dataset.noExportBuilt')}
            </p>
            <p className="max-w-[70ch] text-[12px] text-[color:var(--color-ink-2)]">
              {t('dataset.noExportBody')}
            </p>
          </div>
        </Module>
      )}
    </div>
  )
}
