/** The pages left to review, the most doubtful first; the Studio follows the same order. */
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { useAuth } from '../app/auth'
import { useConfirm } from '../app/confirm'
import { DataTable, Th } from '../app/DataTable'
import { projectAccess } from '../app/projectAccess'
import { projectPath } from '../app/projectPaths'
import { Badge, ErrorNotice, Notice, PageHeader, SkeletonLines } from '../app/ui'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { pageLabel } from '../lib/pageLabel'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import { applyRangeSelection } from '../lib/rangeSelect'
import type {
  BulkWorkReport,
  CollectionsOverview,
  Project,
  ReviewQueueItem,
  ReviewQueueOut,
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
  const confirm = useConfirm()
  const projectId = Number(useParams().id)
  const [searchParams, setSearchParams] = useSearchParams()

  const collectionParam = searchParams.get('collection') ?? ''
  const assigneeParam = searchParams.get('assignee_id') ?? ''
  const reviewerParam = searchParams.get('reviewer_id') ?? ''
  const workStateParam = searchParams.get('work_state') ?? ''
  const doubtKindParam = searchParams.get('doubt_kind') ?? ''
  const unassignedOnly = searchParams.get('unassigned_only') === 'true'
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

  const [bulkAssignee, setBulkAssignee] = useState('')
  const [bulkReviewer, setBulkReviewer] = useState('')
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
    const str = p.toString()
    return str ? `?${str}` : ''
  }, [
    collectionParam,
    assigneeParam,
    reviewerParam,
    workStateParam,
    doubtKindParam,
    unassignedOnly,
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

  const runBatchAssign = async () => {
    if (!queue || batchBusy || selected.size === 0) return
    if (bulkAssignee && bulkAssignee === bulkReviewer) return
    const assigneeId = bulkAssignee ? Number(bulkAssignee) : null
    const reviewerId = bulkReviewer ? Number(bulkReviewer) : null
    const selectedItems = queue.items.filter((item) => selected.has(item.page_id))
    const needsConfirm = selectedItems.filter((item) => {
      const state = item.work_state ?? 'annotation'
      if (state === 'annotation') return false
      return (item.assignee_id ?? null) !== assigneeId || (item.reviewer_id ?? null) !== reviewerId
    })
    let confirmReassign = false
    if (needsConfirm.length > 0) {
      const ok = await confirm({
        title: t('work.bulkReassignTitle'),
        message: tn('work.bulkReassignHint', needsConfirm.length),
      })
      if (!ok) return
      confirmReassign = true
    }
    const expectedVersions: Record<number, number> = {}
    for (const item of selectedItems) {
      expectedVersions[item.page_id] = item.work_version ?? 0
    }
    setBatchBusy(true)
    setBatchNotice(null)
    setBatchSkipped([])
    setActionError(null)
    try {
      const res = await apiPost<BulkWorkReport>(`/projects/${projectId}/pages/bulk-work`, {
        page_ids: selectedItems.map((i) => i.page_id),
        assignee_id: assigneeId,
        reviewer_id: reviewerId,
        expected_versions: expectedVersions,
        confirm_reassign: confirmReassign,
      })
      setBatchNotice(
        t('work.bulkResult', {
          updated: res.updated,
          unchanged: res.unchanged,
          skipped: res.skipped_count,
        }),
      )
      setBatchSkipped(res.skipped.map((s) => ({ page_id: s.page_id, reason: s.reason })))
      if (res.skipped_count === 0) {
        deselectAll()
      } else {
        setSelected(new Set(res.skipped.map((s) => s.page_id)))
      }
      void reviewQueueQuery.refetch()
    } catch (e) {
      setActionError(e)
    } finally {
      setBatchBusy(false)
    }
  }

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

  const showWorkColumns =
    auth.enabled || Boolean(queue?.items.some((i) => i.assignee_name || i.reviewer_name))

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
      <p className="max-w-[75ch] text-[13px] text-[color:var(--color-ink-2)]">
        {t('reviewQueue.intro')}
      </p>

      {/* Filter Bar */}
      <section
        aria-label={t('reviewQueue.filtersLabel')}
        className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2.5"
      >
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
            <span className="font-medium">{t('reviewQueue.collection')}</span>
            <select
              aria-label={t('reviewQueue.collection')}
              className="fld !w-auto !py-1 !text-[12px]"
              value={collectionParam}
              onChange={(e) => updateFilter({ collection: e.target.value || null })}
            >
              <option value="">{t('reviewQueue.allCollections')}</option>
              <option value="none">{t('reviewQueue.noCollection')}</option>
              {(collections?.collections ?? []).map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>

          {auth.enabled && (
            <>
              <label className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
                <span className="font-medium">{t('reviewQueue.annotator')}</span>
                <select
                  aria-label={t('reviewQueue.annotator')}
                  className="fld !w-auto !py-1 !text-[12px]"
                  value={annotatorValue}
                  onChange={(e) => {
                    const val = e.target.value
                    if (val === '__unassigned') {
                      updateFilter({ assignee_id: null, unassigned_only: 'true' })
                    } else {
                      updateFilter({ assignee_id: val || null, unassigned_only: null })
                    }
                  }}
                >
                  <option value="">{t('reviewQueue.allPeople')}</option>
                  <option value="__unassigned">{t('work.unassigned')}</option>
                  {workMembers.map((m) => (
                    <option key={m.id} value={String(m.id)}>
                      {m.username}
                    </option>
                  ))}
                </select>
              </label>

              <label className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
                <span className="font-medium">{t('reviewQueue.reviewer')}</span>
                <select
                  aria-label={t('reviewQueue.reviewer')}
                  className="fld !w-auto !py-1 !text-[12px]"
                  value={reviewerParam}
                  onChange={(e) => updateFilter({ reviewer_id: e.target.value || null })}
                >
                  <option value="">{t('reviewQueue.allPeople')}</option>
                  {workMembers.map((m) => (
                    <option key={m.id} value={String(m.id)}>
                      {m.username}
                    </option>
                  ))}
                </select>
              </label>

              <label className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
                <span className="font-medium">{t('reviewQueue.state')}</span>
                <select
                  aria-label={t('reviewQueue.state')}
                  className="fld !w-auto !py-1 !text-[12px]"
                  value={workStateParam}
                  onChange={(e) => updateFilter({ work_state: e.target.value || null })}
                >
                  <option value="">{t('reviewQueue.allStates')}</option>
                  {WORK_STATES.map((s) => (
                    <option key={s} value={s}>
                      {t(`work.state.${s}`)}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}

          <label className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
            <span className="font-medium">{t('reviewQueue.why')}</span>
            <select
              aria-label={t('reviewQueue.why')}
              className="fld !w-auto !py-1 !text-[12px]"
              value={doubtKindParam}
              onChange={(e) => updateFilter({ doubt_kind: e.target.value || null })}
            >
              <option value="">{t('reviewQueue.allDoubts')}</option>
              {DOUBT_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {doubtLabel(kind)}
                </option>
              ))}
            </select>
          </label>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="text-[12px] font-medium text-[color:var(--color-ink-2)] underline underline-offset-2 hover:text-[color:var(--color-ink)]"
            >
              {t('reviewQueue.resetFilters')}
            </button>
          )}
        </div>

        {queue && (
          <div className="mono text-[11px] text-[color:var(--color-ink-2)]">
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
            <span className="text-[13px] font-semibold text-[color:var(--color-ink)]">
              {tn('reviewQueue.selectedCount', selected.size)}
            </span>

            {canManage && (
              <>
                <span className="h-4 w-px bg-[color:var(--color-rule)]" aria-hidden="true" />
                <label className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
                  <span>{t('work.annotator')}</span>
                  <select
                    aria-label={`${t('reviewQueue.batchActions')} — ${t('work.annotator')}`}
                    className="fld !w-auto !py-0.5 !text-[12px]"
                    value={bulkAssignee}
                    disabled={batchBusy}
                    onChange={(e) => setBulkAssignee(e.target.value)}
                  >
                    <option value="">{t('work.unassigned')}</option>
                    {workMembers.map((m) => (
                      <option key={m.id} value={String(m.id)}>
                        {m.username}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
                  <span>{t('work.reviewer')}</span>
                  <select
                    aria-label={`${t('reviewQueue.batchActions')} — ${t('work.reviewer')}`}
                    className="fld !w-auto !py-0.5 !text-[12px]"
                    value={bulkReviewer}
                    disabled={batchBusy}
                    onChange={(e) => setBulkReviewer(e.target.value)}
                  >
                    <option value="">{t('work.unassigned')}</option>
                    {workMembers.map((m) => (
                      <option
                        key={m.id}
                        value={String(m.id)}
                        disabled={String(m.id) === bulkAssignee}
                      >
                        {m.username}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={batchBusy || Boolean(bulkAssignee && bulkAssignee === bulkReviewer)}
                  onClick={() => void runBatchAssign()}
                >
                  {t('work.bulkAssign')}
                </button>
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
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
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

      {batchNotice && (
        <div
          role="status"
          className="rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px]"
        >
          <p className="font-semibold text-[color:var(--color-ink)]">{batchNotice}</p>
          {batchSkipped.length > 0 && (
            <ul className="mt-1 list-inside list-disc space-y-0.5 text-[color:var(--color-ink-2)]">
              {batchSkipped.map((item) => {
                const match = queue?.items.find((q) => q.page_id === item.page_id)
                return (
                  <li key={item.page_id}>
                    <span className="mono">{match ? pageLabel(match) : `#${item.page_id}`}</span>
                    {item.reason ? `: ${item.reason}` : ''}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      {!queue && loading && <SkeletonLines lines={5} label={t('reviewQueue.loading')} />}

      {queue && (
        <>
          {queue.comparing > 0 && <Notice>{tn('reviewQueue.comparing', queue.comparing)}</Notice>}
          {queue.items.length === 0 ? (
            <p className="text-[13px] text-[color:var(--color-ink-2)]">
              {t(hasActiveFilters ? 'reviewQueue.emptyFiltered' : 'reviewQueue.empty')}
            </p>
          ) : (
            <section className="overflow-hidden rounded-[var(--radius-lg)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
              <DataTable
                caption={t('reviewQueue.title')}
                className="w-full border-collapse text-left text-[13px]"
              >
                <thead>
                  <tr className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] text-[12px] text-[color:var(--color-ink-2)]">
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
                      <span className="font-normal text-[11px] text-[color:var(--color-ink-3)]">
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
