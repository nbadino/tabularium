/** The pages left to review, the most doubtful first; the Studio follows the same order. */
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { useAuth } from '../app/auth'
import { BulkAssignControls, BulkWorkResultBanner, useBulkWorkAssign } from '../app/BulkWorkAssign'
import { DataTable, Th } from '../app/DataTable'
import { projectAccess } from '../app/projectAccess'
import { projectPath } from '../app/projectPaths'
import { Badge, ErrorNotice, Field, Notice, PageHeader, Select, SkeletonLines } from '../app/ui'
import RiskControlBanner from '../components/RiskControlBanner'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import type { BulkWorkTarget } from '../lib/bulkWork'
import { pageLabel } from '../lib/pageLabel'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import { applyRangeSelection } from '../lib/rangeSelect'
import type {
  CollectionsOverview,
  Project,
  ReviewQueueItem,
  ReviewQueueOut,
  RiskTier,
  WorkMember,
} from '../lib/types'

const BATCH = 50

const WORK_STATES = ['pending', 'annotation', 'changes_requested'] as const
const DOUBT_KINDS = ['sums_failed', 'digits', 'text', 'missing', 'any', 'none'] as const

interface BatchApproveReport {
  approved: number
  confirmed_blocks: number
  confirmed_cells?: number
  skipped_count: number
  skipped?: Array<{ page_id: number; reasons?: string[] }>
}

export default function ReviewQueuePage() {
  const { t } = useI18n()
  const auth = useAuth()
  const projectId = Number(useParams().id)
  const [searchParams, setSearchParams] = useSearchParams()

  const collectionParam = searchParams.get('collection') ?? ''
  const assigneeParam = searchParams.get('assignee_id') ?? ''
  const reviewerParam = searchParams.get('reviewer_id') ?? ''
  const workStateParam = searchParams.get('work_state') ?? ''
  const doubtKindParam = searchParams.get('doubt_kind') ?? ''
  const unassignedOnly = searchParams.get('unassigned_only') === 'true'
  const sortParam = searchParams.get('sort') === 'risk' ? 'risk' : 'doubts'
  const annotatorValue = unassignedOnly ? '__unassigned' : assigneeParam

  const hasActiveFilters = Boolean(
    collectionParam ||
      assigneeParam ||
      reviewerParam ||
      workStateParam ||
      doubtKindParam ||
      unassignedOnly,
  )

  const [loadError, setLoadError] = useState<unknown>(null)
  // Apart from the queue's own error: a queue read again must not erase why an action failed.
  const [actionError, setActionError] = useState<unknown>(null)
  const error = actionError ?? loadError
  const dismissError = () => {
    setLoadError(null)
    setActionError(null)
  }
  const [limit, setLimit] = useState(BATCH)

  const [project, setProject] = useState<Project | null>(null)
  const [collections, setCollections] = useState<CollectionsOverview | null>(null)
  const [workMembers, setWorkMembers] = useState<WorkMember[]>([])

  const [selected, setSelected] = useState<Set<number>>(new Set())
  const selectionAnchorRef = useRef<number | null>(null)
  const shiftClickRef = useRef(false)

  const [confirmDrafts, setConfirmDrafts] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchNotice, setBatchNotice] = useState<string | null>(null)
  const [batchSkipped, setBatchSkipped] = useState<Array<{ page_id: number; reason: string }>>([])

  const access = project ? projectAccess(project, auth) : null
  const canManage = auth.enabled && access?.can_manage === true
  const canEdit = !auth.enabled || access?.can_edit !== false

  const queryString = useMemo(() => {
    const p = new URLSearchParams()
    if (collectionParam) p.set('collection', collectionParam)
    if (unassignedOnly) {
      p.set('unassigned_only', 'true')
    } else if (assigneeParam) {
      p.set('assignee_id', assigneeParam)
    }
    if (reviewerParam) p.set('reviewer_id', reviewerParam)
    if (workStateParam) p.set('work_state', workStateParam)
    if (doubtKindParam) p.set('doubt_kind', doubtKindParam)
    if (sortParam === 'risk') p.set('sort', 'risk')
    const str = p.toString()
    return str ? `?${str}` : ''
  }, [
    collectionParam,
    assigneeParam,
    reviewerParam,
    workStateParam,
    doubtKindParam,
    unassignedOnly,
    sortParam,
  ])

  useEffect(() => {
    setLimit(BATCH)
    setSelected(new Set())
    selectionAnchorRef.current = null
    setBatchNotice(null)
    setBatchSkipped([])
    setActionError(null)
  }, [projectId])

  useEffect(() => {
    setSelected(new Set())
    selectionAnchorRef.current = null
    setActionError(null)
    setLimit(BATCH)
  }, [queryString])

  // Load auxiliary filter metadata once auth has bootstrapped (keeps isolated unit tests deterministic).
  useEffect(() => {
    if (auth.phase !== 'ready') return
    let alive = true
    apiGet<Project>(`/projects/${projectId}`)
      .then((p) => {
        if (alive) setProject(p)
      })
      .catch(() => {
        if (alive) setProject(null)
      })
    apiGet<CollectionsOverview>(`/projects/${projectId}/collections`)
      .then((c) => {
        if (alive) setCollections(c)
      })
      .catch(() => {
        if (alive) setCollections(null)
      })
    if (auth.enabled) {
      apiGet<{ items: WorkMember[] }>(`/projects/${projectId}/work-members`)
        .then((m) => {
          if (alive) setWorkMembers(m.items)
        })
        .catch(() => {
          if (alive) setWorkMembers([])
        })
    } else {
      setWorkMembers([])
    }
    return () => {
      alive = false
    }
  }, [projectId, auth.phase, auth.enabled])

  // Long comparisons are computed a few seconds at a time: ask again until none is left.
  const reviewQueueQuery = useQuery({
    queryKey: queryKeys.reviewQueue(projectId, queryString),
    queryFn: ({ signal }) =>
      apiGet<ReviewQueueOut>(`/projects/${projectId}/review-queue${queryString}`, { signal }),
    retry: false,
    refetchInterval: (query) => {
      if (query.state.status === 'error') return false
      return (query.state.data?.comparing ?? 0) > 0 ? 500 : false
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  const queue = reviewQueueQuery.data ?? null
  const loading = reviewQueueQuery.isFetching

  useEffect(() => {
    if (
      reviewQueueQuery.errorUpdatedAt > reviewQueueQuery.dataUpdatedAt &&
      reviewQueueQuery.error
    ) {
      setLoadError(reviewQueueQuery.error)
    } else if (reviewQueueQuery.dataUpdatedAt > 0 && !reviewQueueQuery.isError) {
      setLoadError(null)
    }
  }, [
    reviewQueueQuery.dataUpdatedAt,
    reviewQueueQuery.error,
    reviewQueueQuery.errorUpdatedAt,
    reviewQueueQuery.isError,
  ])

  const updateFilter = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams)
    for (const [key, value] of Object.entries(updates)) {
      if (value == null || value === '') next.delete(key)
      else next.set(key, value)
    }
    setSearchParams(next, { replace: true })
  }

  const resetFilters = () => {
    setSearchParams(new URLSearchParams(), { replace: true })
  }

  const visibleItems = useMemo(() => (queue ? queue.items.slice(0, limit) : []), [queue, limit])
  const allItemIds = useMemo(() => (queue ? queue.items.map((item) => item.page_id) : []), [queue])

  const allSelected = allItemIds.length > 0 && allItemIds.every((id) => selected.has(id))
  const someSelected = selected.size > 0 && !allSelected
  const selectAllRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected
  }, [someSelected])

  const toggleAll = () => {
    selectionAnchorRef.current = null
    setSelected(allSelected ? new Set() : new Set(allItemIds))
  }

  const toggleRow = (pageId: number, shiftKey = false) => {
    setSelected((cur) => {
      const res = applyRangeSelection(allItemIds, cur, pageId, selectionAnchorRef.current, shiftKey)
      selectionAnchorRef.current = res.anchorId
      return res.selected
    })
  }

  const deselectAll = () => {
    setSelected(new Set())
    selectionAnchorRef.current = null
  }

  const selectedBulkTargets = useMemo<BulkWorkTarget[]>(
    () =>
      queue
        ? queue.items
            .filter((item) => selected.has(item.page_id))
            .map((item) => ({
              pageId: item.page_id,
              state: item.work_state ?? 'annotation',
              assigneeId: item.assignee_id ?? null,
              reviewerId: item.reviewer_id ?? null,
              version: item.work_version ?? 0,
            }))
        : [],
    [queue, selected],
  )

  const bulkAssign = useBulkWorkAssign({
    projectId,
    targets: selectedBulkTargets,
    setSelected,
    onClearSelectionAnchor: () => {
      selectionAnchorRef.current = null
    },
    onSuccess: () => {
      void reviewQueueQuery.refetch()
    },
    onError: setActionError,
    busy: batchBusy,
    setBusy: setBatchBusy,
    notice: batchNotice,
    setNotice: setBatchNotice,
    skipped: batchSkipped,
    setSkipped: setBatchSkipped,
  })

  const runBatchApprove = async () => {
    if (!queue || batchBusy || selected.size === 0) return
    const pageIds = [...selected]
    setBatchBusy(true)
    setBatchNotice(null)
    setBatchSkipped([])
    setActionError(null)
    try {
      const res = await apiPost<BatchApproveReport>(`/projects/${projectId}/pages/approve`, {
        page_ids: pageIds,
        confirm_drafts: confirmDrafts,
      })
      setBatchNotice(
        t('project.approveResult', { approved: res.approved, skipped: res.skipped_count }),
      )
      setBatchSkipped(
        (res.skipped ?? []).map((s) => ({
          page_id: s.page_id,
          reason: (s.reasons ?? []).join('; '),
        })),
      )
      if (res.skipped_count === 0) {
        deselectAll()
      } else {
        setSelected(new Set((res.skipped ?? []).map((s) => s.page_id)))
      }
      void reviewQueueQuery.refetch()
    } catch (e) {
      setActionError(e)
    } finally {
      setBatchBusy(false)
    }
  }

  const why = (item: ReviewQueueItem): string => {
    const parts = [
      item.sums_failed > 0 && tn('reviewQueue.sums', item.sums_failed),
      item.digits > 0 && tn('reviewQueue.digits', item.digits),
      item.text > 0 && tn('reviewQueue.text', item.text),
      item.missing > 0 && tn('reviewQueue.missing', item.missing),
    ].filter(Boolean)
    return parts.join(' · ') || t(item.checked ? 'reviewQueue.clean' : 'reviewQueue.unchecked')
  }

  const studio = (item: ReviewQueueItem) =>
    projectPath(projectId, 'studio', { page: item.page_id, order: 'doubt' })

  const doubtLabel = (kind: (typeof DOUBT_KINDS)[number]) => {
    if (kind === 'sums_failed') return t('reviewQueue.doubtSums')
    if (kind === 'digits') return t('reviewQueue.doubtDigits')
    if (kind === 'text') return t('reviewQueue.doubtText')
    if (kind === 'missing') return t('reviewQueue.doubtMissing')
    if (kind === 'any') return t('reviewQueue.doubtAny')
    return t('reviewQueue.doubtNone')
  }

  const workStateTone = (state: string | undefined): 'ok' | 'warn' | 'neutral' => {
    if (state === 'approved') return 'ok'
    if (state === 'changes_requested') return 'warn'
    return 'neutral'
  }

  const riskTierTone = (tier: RiskTier | undefined): 'ok' | 'warn' | 'sig' | 'neutral' => {
    if (tier === 'certified_low') return 'ok'
    if (tier === 'high') return 'sig'
    if (tier === 'medium') return 'warn'
    return 'neutral'
  }

  const riskTierLabel = (tier: RiskTier | undefined): string => {
    switch (tier) {
      case 'certified_low':
        return t('riskControl.tierCertifiedLow')
      case 'medium':
        return t('riskControl.tierMedium')
      case 'high':
        return t('riskControl.tierHigh')
      default:
        return t('riskControl.tierUncalibrated')
    }
  }

  const showWorkColumns =
    auth.enabled || Boolean(queue?.items.some((i) => i.assignee_name || i.reviewer_name))
  const showRiskColumn = Boolean(queue?.items.some((i) => typeof i.risk_score === 'number'))

  return (
    <div className="flex flex-col gap-3">
      <PageHeader
        title={t('reviewQueue.title')}
        aux={
          queue &&
          queue.items.length > 0 && (
            <Link to={studio(queue.items[0])} className="btn btn-primary no-underline">
              {t('reviewQueue.start')}
            </Link>
          )
        }
      />
      <p className="max-w-[75ch] text-sm text-[color:var(--color-ink-2)]">
        {t('reviewQueue.intro')}
      </p>

      <RiskControlBanner
        projectId={projectId}
        canEdit={canEdit}
        enabled={auth.phase === 'ready'}
        onCalibrated={() => {
          void reviewQueueQuery.refetch()
        }}
      />

      {/* Filter Bar */}
      <section
        aria-label={t('reviewQueue.filtersLabel')}
        className="flex flex-wrap items-end justify-between gap-3 rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2"
      >
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t('reviewQueue.collection')}>
            <Select
              ariaLabel={t('reviewQueue.collection')}
              className="fld !w-auto"
              value={collectionParam}
              onChange={(v) => updateFilter({ collection: v || null })}
              options={[
                { value: '', label: t('reviewQueue.allCollections') },
                { value: 'none', label: t('reviewQueue.noCollection') },
                ...(collections?.collections ?? []).map((c) => ({
                  value: String(c.id),
                  label: c.name,
                })),
              ]}
            />
          </Field>

          {auth.enabled && (
            <>
              <Field label={t('reviewQueue.annotator')}>
                <Select
                  ariaLabel={t('reviewQueue.annotator')}
                  className="fld !w-auto"
                  value={annotatorValue}
                  onChange={(val) => {
                    if (val === '__unassigned') {
                      updateFilter({ assignee_id: null, unassigned_only: 'true' })
                    } else {
                      updateFilter({ assignee_id: val || null, unassigned_only: null })
                    }
                  }}
                  options={[
                    { value: '', label: t('reviewQueue.allPeople') },
                    { value: '__unassigned', label: t('work.unassigned') },
                    ...workMembers.map((m) => ({
                      value: String(m.id),
                      label: m.username,
                    })),
                  ]}
                />
              </Field>

              <Field label={t('reviewQueue.reviewer')}>
                <Select
                  ariaLabel={t('reviewQueue.reviewer')}
                  className="fld !w-auto"
                  value={reviewerParam}
                  onChange={(v) => updateFilter({ reviewer_id: v || null })}
                  options={[
                    { value: '', label: t('reviewQueue.allPeople') },
                    ...workMembers.map((m) => ({
                      value: String(m.id),
                      label: m.username,
                    })),
                  ]}
                />
              </Field>

              <Field label={t('reviewQueue.state')}>
                <Select
                  ariaLabel={t('reviewQueue.state')}
                  className="fld !w-auto"
                  value={workStateParam}
                  onChange={(v) => updateFilter({ work_state: v || null })}
                  options={[
                    { value: '', label: t('reviewQueue.allStates') },
                    ...WORK_STATES.map((s) => ({
                      value: s,
                      label: t(`work.state.${s}`),
                    })),
                  ]}
                />
              </Field>
            </>
          )}

          <Field label={t('reviewQueue.why')}>
            <Select
              ariaLabel={t('reviewQueue.why')}
              className="fld !w-auto"
              value={doubtKindParam}
              onChange={(v) => updateFilter({ doubt_kind: v || null })}
              options={[
                { value: '', label: t('reviewQueue.allDoubts') },
                ...DOUBT_KINDS.map((kind) => ({
                  value: kind,
                  label: doubtLabel(kind),
                })),
              ]}
            />
          </Field>

          <div
            role="group"
            aria-label={t('riskControl.sortLabel')}
            className="inline-flex overflow-hidden rounded-[var(--radius-md)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] text-[12px]"
          >
            <button
              type="button"
              aria-pressed={sortParam === 'doubts'}
              onClick={() => updateFilter({ sort: null })}
              className={`px-2.5 py-1 font-medium transition-colors ${
                sortParam === 'doubts'
                  ? 'bg-[color:var(--color-ink)] text-[color:var(--color-sheet)]'
                  : 'text-[color:var(--color-ink-2)] hover:bg-[color:var(--color-fill)]'
              }`}
            >
              {t('riskControl.sortDoubts')}
            </button>
            <button
              type="button"
              aria-pressed={sortParam === 'risk'}
              onClick={() => updateFilter({ sort: 'risk' })}
              className={`border-l border-[color:var(--color-rule-strong)] px-2.5 py-1 font-medium transition-colors ${
                sortParam === 'risk'
                  ? 'bg-[color:var(--color-ink)] text-[color:var(--color-sheet)]'
                  : 'text-[color:var(--color-ink-2)] hover:bg-[color:var(--color-fill)]'
              }`}
            >
              {t('riskControl.sortRisk')}
            </button>
          </div>

          {hasActiveFilters && (
            <button type="button" onClick={resetFilters} className="btn btn-sm">
              {t('reviewQueue.resetFilters')}
            </button>
          )}
        </div>

        {queue && (
          <div className="mono self-end pb-1 text-2xs text-[color:var(--color-ink-2)]">
            {t('reviewQueue.showingCount', { shown: queue.items.length })} ·{' '}
            {t('reviewQueue.counts', { unread: queue.unread, done: queue.done })}
          </div>
        )}
      </section>

      {error != null && (
        <ErrorNotice
          error={error}
          onRetry={() => {
            dismissError()
            void reviewQueueQuery.refetch()
          }}
          retrying={loading}
          onDismiss={queue ? dismissError : undefined}
        />
      )}

      {/* Batch Action Bar (Active State) */}
      {queue && selected.size > 0 && (
        <section
          aria-label={t('reviewQueue.batchActions')}
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-[color:var(--color-ink)] bg-[color:var(--color-sheet)] px-3 py-2"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm font-semibold text-[color:var(--color-ink)]">
              {tn('reviewQueue.selectedCount', selected.size)}
            </span>

            {canManage && (
              <>
                <span className="h-4 w-px bg-[color:var(--color-rule)]" aria-hidden="true" />
                <BulkAssignControls
                  labelClassName="inline-flex items-center gap-1.5 text-xs text-[color:var(--color-ink-2)]"
                  members={workMembers}
                  assignee={bulkAssign.assignee}
                  reviewer={bulkAssign.reviewer}
                  onAssigneeChange={bulkAssign.setAssignee}
                  onReviewerChange={bulkAssign.setReviewer}
                  busy={batchBusy}
                  onApply={() => void bulkAssign.apply()}
                  annotatorAriaLabel={`${t('reviewQueue.batchActions')} — ${t('work.annotator')}`}
                  reviewerAriaLabel={`${t('reviewQueue.batchActions')} — ${t('work.reviewer')}`}
                />
              </>
            )}

            {canEdit && (
              <>
                <span className="h-4 w-px bg-[color:var(--color-rule)]" aria-hidden="true" />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={batchBusy}
                  onClick={() => void runBatchApprove()}
                >
                  {tn('reviewQueue.approveSelected', selected.size)}
                </button>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[color:var(--color-ink-2)]">
                  <input
                    type="checkbox"
                    checked={confirmDrafts}
                    disabled={batchBusy}
                    onChange={(e) => setConfirmDrafts(e.target.checked)}
                  />
                  <span>{t('reviewQueue.confirmDrafts')}</span>
                </label>
              </>
            )}
          </div>

          <button type="button" className="btn btn-sm" disabled={batchBusy} onClick={deselectAll}>
            {t('reviewQueue.deselect')}
          </button>
        </section>
      )}

      <BulkWorkResultBanner
        notice={batchNotice}
        skipped={batchSkipped}
        resolvePageLabel={(pageId) => {
          const match = queue?.items.find((q) => q.page_id === pageId)
          return match ? pageLabel(match) : `#${pageId}`
        }}
      />

      {!queue && loading && <SkeletonLines lines={5} label={t('reviewQueue.loading')} />}

      {queue && (
        <>
          {queue.comparing > 0 && <Notice>{tn('reviewQueue.comparing', queue.comparing)}</Notice>}
          {queue.items.length === 0 ? (
            <p className="text-sm text-[color:var(--color-ink-2)]">
              {t(hasActiveFilters ? 'reviewQueue.emptyFiltered' : 'reviewQueue.empty')}
            </p>
          ) : (
            <section className="overflow-hidden rounded-[var(--radius-lg)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
              <DataTable
                caption={t('reviewQueue.title')}
                className="w-full border-collapse text-left text-sm"
              >
                <thead>
                  <tr className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] text-xs text-[color:var(--color-ink-2)]">
                    <Th className="w-10 py-2 pl-3 pr-2">
                      <input
                        ref={selectAllRef}
                        type="checkbox"
                        checked={allSelected}
                        onChange={toggleAll}
                        aria-label={t('reviewQueue.selectAll')}
                      />
                    </Th>
                    <Th className="py-2 pr-4 font-semibold">
                      <span>{t('reviewQueue.page')}</span>{' '}
                      <span className="font-normal text-2xs text-[color:var(--color-ink-3)]">
                        {t('reviewQueue.shiftHint')}
                      </span>
                    </Th>
                    {showWorkColumns && (
                      <>
                        <Th className="py-2 pr-4 font-semibold">{t('reviewQueue.annotator')}</Th>
                        <Th className="py-2 pr-4 font-semibold">{t('reviewQueue.reviewer')}</Th>
                        <Th className="py-2 pr-4 font-semibold">{t('reviewQueue.state')}</Th>
                      </>
                    )}
                    <Th className="py-2 pr-4 text-right font-semibold">
                      {t('reviewQueue.doubts')}
                    </Th>
                    {showRiskColumn && (
                      <Th className="py-2 pr-4 text-right font-semibold">
                        {t('riskControl.riskCol')}
                      </Th>
                    )}
                    <Th className="py-2 pr-4 font-semibold">{t('reviewQueue.why')}</Th>
                    <Th className="py-2 pr-3 text-right font-semibold">
                      {t('reviewQueue.drafts')}
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {visibleItems.map((item) => {
                    const isSelected = selected.has(item.page_id)
                    const label = pageLabel(item)
                    const stateKey = item.work_state ?? 'annotation'
                    return (
                      <tr
                        key={item.page_id}
                        data-selected={isSelected ? 'true' : 'false'}
                        className={`border-b border-[color:var(--color-rule)] align-middle transition-colors ${
                          isSelected
                            ? 'bg-[color:var(--color-sig-wash)]'
                            : 'hover:bg-[color:var(--color-fill)]'
                        }`}
                      >
                        <td className="py-2 pl-3 pr-2">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onClick={(e) => {
                              shiftClickRef.current = e.shiftKey
                            }}
                            onChange={() => {
                              const shift = shiftClickRef.current
                              shiftClickRef.current = false
                              toggleRow(item.page_id, shift)
                            }}
                            aria-label={t('reviewQueue.selectPage', { page: label })}
                          />
                        </td>
                        <td className="mono min-w-[14ch] py-2 pr-4 [overflow-wrap:anywhere]">
                          <Link to={studio(item)}>{label}</Link>
                        </td>
                        {showWorkColumns && (
                          <>
                            <td className="py-2 pr-4 text-[color:var(--color-ink)]">
                              {item.assignee_name ?? (
                                <span className="text-[color:var(--color-ink-3)]">—</span>
                              )}
                            </td>
                            <td className="py-2 pr-4 text-[color:var(--color-ink)]">
                              {item.reviewer_name ?? (
                                <span className="text-[color:var(--color-ink-3)]">—</span>
                              )}
                            </td>
                            <td className="py-2 pr-4">
                              <Badge tone={workStateTone(stateKey)}>
                                {t(`work.state.${stateKey}`)}
                              </Badge>
                            </td>
                          </>
                        )}
                        <td className="mono py-2 pr-4 text-right font-semibold">
                          {item.checked ? item.doubts : '–'}
                        </td>
                        {showRiskColumn && (
                          <td className="py-2 pr-4 text-right">
                            <div className="inline-flex items-center justify-end gap-2">
                              <span className="mono text-[12px] text-[color:var(--color-ink)]">
                                {typeof item.risk_score === 'number'
                                  ? item.risk_score.toFixed(2)
                                  : '–'}
                              </span>
                              <Badge tone={riskTierTone(item.risk_tier)}>
                                {riskTierLabel(item.risk_tier)}
                              </Badge>
                            </div>
                          </td>
                        )}
                        <td className="min-w-[24ch] py-2 pr-4 text-[color:var(--color-ink-2)]">
                          {why(item)}
                        </td>
                        <td className="mono py-2 pr-3 text-right">{item.drafts}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </DataTable>
            </section>
          )}
          {queue.items.length > limit && (
            <div>
              <button type="button" className="btn" onClick={() => setLimit((n) => n + BATCH)}>
                {t('reviewQueue.more', { n: Math.min(BATCH, queue.items.length - limit) })}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
