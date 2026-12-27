/**
 * Docked right-side Page history drawer for the Studio.
 *
 * Lists persisted SQLite page revisions newest first, compares any selected prior revision
 * against the current page snapshot (character-level block diffs via `charDiff` and cell-level
 * table diffs), and restores any revision atomically with optimistic concurrency and explicit
 * confirmation.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useConfirm } from '../../app/confirm'
import { IconClose } from '../../app/icons'
import { Badge, ErrorNotice, SkeletonLines, WarnNotice } from '../../app/ui'
import { tn, useI18n } from '../../i18n'
import { labelName } from '../../i18n/labelName'
import { ApiError, apiGet, apiPost } from '../../lib/api'
import type {
  PageRevisionDetailOut,
  PageRevisionItem,
  PageRevisionListOut,
  PageRevisionRestoreOut,
  PageRevisionSnapshot,
} from '../../lib/types'
import { diffSnapshots, type BlockRevisionDiff } from '../revisionDiff'

export interface PageHistoryDrawerProps {
  pageId: number
  /** Current live annotation revision of the open page (triggers refresh when it advances). */
  currentRevision: number
  /** Whether the current user has write permission on this project. */
  canEdit: boolean
  /** Flush any unsaved local edits before restoring and return the latest expected_revision. */
  beforeRestore: () => Promise<number>
  /** Track our own restore revision before the HTTP call so the WebSocket echo is not treated as a conflict. */
  expectOwnRevision?: (pageId: number, revision: number) => () => void
  /** Reload canvas blocks, drafts, table grids, and project summaries after a restore. */
  onRestored: (result: PageRevisionRestoreOut) => Promise<void>
  /** Reload remote changes after a 409 conflict. */
  onReloadRemote: () => Promise<void>
  onClose: () => void
}

function triggerLabel(trigger: string, t: (k: string, p?: Record<string, string | number>) => string): string {
  const key = `history.trigger.${trigger}`
  const translated = t(key)
  return translated === key ? trigger : translated
}

function triggerTone(trigger: string): 'neutral' | 'ok' | 'warn' | 'sig' {
  switch (trigger) {
    case 'approve':
    case 'review':
      return 'ok'
    case 'submit':
    case 'restore':
      return 'warn'
    case 'clear':
    case 'delete_block':
      return 'sig'
    default:
      return 'neutral'
  }
}

function formatTimestamp(raw: string, locale: string): string {
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return raw
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export default function PageHistoryDrawer({
  pageId,
  currentRevision,
  canEdit,
  beforeRestore,
  expectOwnRevision,
  onRestored,
  onReloadRemote,
  onClose,
}: PageHistoryDrawerProps) {
  const { t, locale } = useI18n()
  const confirm = useConfirm()

  const [list, setList] = useState<PageRevisionItem[]>([])
  const [serverCurrentRev, setServerCurrentRev] = useState<number>(currentRevision)
  const [listLoading, setListLoading] = useState<boolean>(true)
  const [listError, setListError] = useState<unknown>(null)

  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [snapshots, setSnapshots] = useState<Record<number, PageRevisionSnapshot>>({})
  const [snapLoading, setSnapLoading] = useState<boolean>(false)
  const [snapError, setSnapError] = useState<unknown>(null)

  const [restoring, setRestoring] = useState<boolean>(false)
  const [restoreError, setRestoreError] = useState<unknown>(null)
  const [conflict, setConflict] = useState<boolean>(false)

  const snapCache = useRef<Map<number, PageRevisionSnapshot>>(new Map())

  // Close on Escape when not mid-restore
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !restoring) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [restoring, onClose])

  const loadList = useCallback(async () => {
    setListLoading(true)
    setListError(null)
    try {
      const res = await apiGet<PageRevisionListOut>(`/pages/${pageId}/revisions`)
      setList(res.items)
      setServerCurrentRev(res.current_revision)
      setSelectedId((prev) => {
        if (prev != null && res.items.some((r) => r.id === prev)) return prev
        // Default to the most recent prior revision so the diff pane is immediately useful,
        // or the sole revision when only one exists.
        if (res.items.length >= 2) return res.items[1].id
        return res.items[0]?.id ?? null
      })
    } catch (err) {
      setListError(err)
    } finally {
      setListLoading(false)
    }
  }, [pageId])

  useEffect(() => {
    snapCache.current.clear()
    setSnapshots({})
    setSelectedId(null)
    setConflict(false)
    setRestoreError(null)
    void loadList()
  }, [pageId, loadList])

  // Refresh the list when the open page's revision changes (e.g. autosave finished)
  const prevRevRef = useRef<number>(currentRevision)
  useEffect(() => {
    if (prevRevRef.current !== currentRevision) {
      prevRevRef.current = currentRevision
      void loadList()
    }
  }, [currentRevision, loadList])

  const currentItem = list[0] ?? null
  const selectedItem = useMemo(
    () => list.find((item) => item.id === selectedId) ?? null,
    [list, selectedId],
  )
  const isSelectedCurrent = Boolean(
    selectedItem && currentItem && selectedItem.id === currentItem.id,
  )

  const ensureSnapshot = useCallback(
    async (revId: number): Promise<PageRevisionSnapshot> => {
      const cached = snapCache.current.get(revId)
      if (cached) return cached
      const detail = await apiGet<PageRevisionDetailOut>(`/pages/${pageId}/revisions/${revId}`)
      snapCache.current.set(revId, detail.snapshot)
      setSnapshots((prev) => ({ ...prev, [revId]: detail.snapshot }))
      return detail.snapshot
    },
    [pageId],
  )

  useEffect(() => {
    if (!selectedItem || !currentItem || isSelectedCurrent) {
      setSnapLoading(false)
      setSnapError(null)
      return
    }
    const needIds = [selectedItem.id, currentItem.id].filter((id) => !snapCache.current.has(id))
    if (needIds.length === 0) {
      setSnapLoading(false)
      setSnapError(null)
      return
    }
    let cancelled = false
    setSnapLoading(true)
    setSnapError(null)
    Promise.all(needIds.map((id) => ensureSnapshot(id)))
      .catch((err) => {
        if (!cancelled) setSnapError(err)
      })
      .finally(() => {
        if (!cancelled) setSnapLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedItem, currentItem, isSelectedCurrent, ensureSnapshot])

  const diffs: BlockRevisionDiff[] = useMemo(() => {
    if (!selectedItem || !currentItem || isSelectedCurrent) return []
    const fromSnap = snapshots[selectedItem.id] ?? snapCache.current.get(selectedItem.id)
    const toSnap = snapshots[currentItem.id] ?? snapCache.current.get(currentItem.id)
    if (!fromSnap || !toSnap) return []
    return diffSnapshots(fromSnap, toSnap)
  }, [selectedItem, currentItem, isSelectedCurrent, snapshots])

  const handleRestore = async () => {
    if (!selectedItem || isSelectedCurrent || !canEdit || restoring) return
    const ok = await confirm({
      title: t('history.confirmTitle', { rev: selectedItem.revision }),
      message: t('history.confirmMessage', { rev: selectedItem.revision }),
      acceptLabel: t('history.confirmAccept', { rev: selectedItem.revision }),
    })
    if (!ok) return

    setRestoring(true)
    setRestoreError(null)
    setConflict(false)
    let takeBack: (() => void) | null = null
    try {
      const expected = await beforeRestore()
      takeBack = expectOwnRevision?.(pageId, expected + 1) ?? null
      const result = await apiPost<PageRevisionRestoreOut>(
        `/pages/${pageId}/revisions/${selectedItem.id}/restore`,
        { expected_revision: expected },
      )
      await onRestored(result)
      await loadList()
    } catch (err) {
      takeBack?.()
      if (err instanceof ApiError && err.status === 409) {
        setConflict(true)
      } else {
        setRestoreError(err)
      }
    } finally {
      setRestoring(false)
    }
  }

  const handleReloadRemote = async () => {
    setConflict(false)
    setRestoreError(null)
    await onReloadRemote()
    await loadList()
  }

  return (
    <aside
      role="dialog"
      aria-label={t('history.title')}
      data-testid="page-history-drawer"
      className="absolute inset-y-0 right-0 z-30 flex w-full max-w-[540px] flex-col border-l border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] shadow-[-6px_0_24px_rgba(17,17,17,0.10)] sm:w-[440px] lg:w-[42%]"
    >
      {/* Header */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[color:var(--color-rule)] px-4">
        <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[color:var(--color-ink)]">
          {t('history.title')}
        </h2>
        <button
          type="button"
          onClick={onClose}
          disabled={restoring}
          aria-label={t('common.close')}
          title={t('common.close')}
          className="btn btn-sm"
        >
          <IconClose size={12} />
        </button>
      </header>

      {/* Top Half: Chronological Saved Revisions */}
      <div
        className="min-h-0 flex-1 divide-y divide-[color:var(--color-rule)] overflow-y-auto border-b border-[color:var(--color-rule)]"
        role="listbox"
        aria-label={t('history.title')}
      >
        {listLoading && list.length === 0 ? (
          <div className="p-4">
            <SkeletonLines lines={5} label={t('common.loading')} />
          </div>
        ) : listError ? (
          <div className="space-y-2 p-4">
            <ErrorNotice error={listError} />
            <button type="button" className="btn btn-sm" onClick={() => void loadList()}>
              {t('history.retry')}
            </button>
          </div>
        ) : list.length === 0 ? (
          <p className="p-4 text-[12px] text-[color:var(--color-ink-2)]">{t('history.empty')}</p>
        ) : (
          list.map((item, index) => {
            const isCurrent = index === 0 && item.revision === serverCurrentRev
            const isSelected = item.id === selectedItem?.id
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-testid={`revision-row-${item.revision}`}
                onClick={() => {
                  setSelectedId(item.id)
                  setConflict(false)
                  setRestoreError(null)
                }}
                className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors ${
                  isSelected
                    ? 'border-l-2 border-l-[color:var(--color-ink)] bg-[color:var(--color-fill)]'
                    : 'hover:bg-[color:var(--color-fill)]/60'
                }`}
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[12px] font-semibold text-[color:var(--color-ink)]">
                      {t('history.revLabel', { n: item.revision })}
                      {isCurrent && (
                        <span className="font-semibold text-[color:var(--color-ink)]">
                          {' '}· {t('history.current')}
                        </span>
                      )}
                    </span>
                    <Badge tone={triggerTone(item.trigger)}>
                      {triggerLabel(item.trigger, t)}
                    </Badge>
                  </div>
                  <span className="mono truncate text-[11px] text-[color:var(--color-ink-2)]">
                    {item.actor_name} · {formatTimestamp(item.created_at, locale)}
                  </span>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-0.5">
                  <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                    {tn('history.blocksCount', item.summary.block_count)}
                  </span>
                  {item.summary.changed_blocks > 0 && (
                    <span className="mono text-[11px] text-[color:var(--color-ink-3)]">
                      {tn('history.changedCount', item.summary.changed_blocks)}
                    </span>
                  )}
                </div>
              </button>
            )
          })
        )}
      </div>

      {/* Bottom Half: Changes from Selected Rev to Current */}
      <div className="flex max-h-[46%] shrink-0 flex-col gap-2.5 overflow-y-auto bg-[color:var(--color-fill)] p-4">
        {conflict && (
          <WarnNotice title={t('history.conflictTitle')}>
            <div className="flex flex-col items-start gap-2">
              <p>{t('history.conflictMessage')}</p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleReloadRemote()}
              >
                {t('history.reloadRemote')}
              </button>
            </div>
          </WarnNotice>
        )}

        {restoreError != null && (
          <ErrorNotice error={restoreError} onDismiss={() => setRestoreError(null)} />
        )}

        {selectedItem && !isSelectedCurrent ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[12px] font-semibold text-[color:var(--color-ink)]">
                {t('history.changesHeader', { rev: selectedItem.revision })}
              </h3>
              {!snapLoading && !snapError && (
                <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                  {tn('history.changedCount', diffs.length)}
                </span>
              )}
            </div>

            {snapLoading ? (
              <SkeletonLines lines={3} label={t('common.loading')} />
            ) : snapError ? (
              <ErrorNotice error={snapError} />
            ) : diffs.length === 0 ? (
              <p className="text-[12px] text-[color:var(--color-ink-2)]">
                {t('history.noChanges')}
              </p>
            ) : (
              <div className="flex flex-col gap-2.5" data-testid="revision-diff-list">
                {diffs.map((diff) => (
                  <DiffCard key={diff.key} diff={diff} />
                ))}
              </div>
            )}
          </>
        ) : selectedItem ? (
          <p className="text-[12px] text-[color:var(--color-ink-2)]">
            {t('history.currentSelected')}
          </p>
        ) : null}
      </div>

      {/* Footer */}
      <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-4 py-2.5">
        <button
          type="button"
          className="btn shrink-0"
          disabled={!selectedItem || isSelectedCurrent || !canEdit || restoring}
          onClick={() => void handleRestore()}
        >
          {restoring
            ? t('history.restoring')
            : selectedItem
              ? t('history.restoreButton', { rev: selectedItem.revision })
              : t('history.button')}
        </button>
        <p className="text-[11px] leading-snug text-[color:var(--color-ink-2)]">
          {canEdit ? t('history.restoreHint') : t('history.readOnlyHint')}
        </p>
      </footer>
    </aside>
  )
}

function DiffCard({ diff }: { diff: BlockRevisionDiff }) {
  const { t } = useI18n()
  const kindLabel =
    diff.kind === 'added'
      ? t('history.kindAdded')
      : diff.kind === 'removed'
        ? t('history.kindRemoved')
        : diff.kind === 'table'
          ? t('history.kindCellUpdate')
          : t('history.kindInlineDiff')

  return (
    <div className="flex flex-col gap-1.5 rounded border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-2.5">
      <div className="flex items-center justify-between gap-2 border-b border-[color:var(--color-rule)] pb-1.5">
        <span className="mono text-[11px] font-semibold text-[color:var(--color-ink)]">
          {t('history.blockTitle', { n: diff.blockNumber, label: labelName(diff.label) })}
        </span>
        <span className="mono text-[11px] text-[color:var(--color-ink-2)]">{kindLabel}</span>
      </div>

      {diff.oldLabel && (
        <p className="mono text-[11px] text-[color:var(--color-ink-2)]">
          {t('history.kindLabelChanged', {
            from: labelName(diff.oldLabel),
            to: labelName(diff.label),
          })}
        </p>
      )}

      {diff.textParts && diff.textParts.length > 0 && (
        <p className="mono whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[color:var(--color-ink)]">
          {diff.textParts.map((part, idx) =>
            part.kind === 'same' ? (
              <span key={idx}>{part.text}</span>
            ) : part.kind === 'del' ? (
              <del
                key={idx}
                className="rounded-sm bg-[color:var(--color-sig-wash)] px-0.5 text-[color:var(--color-sig-text)] line-through"
              >
                {part.text}
              </del>
            ) : (
              <ins
                key={idx}
                className="rounded-sm bg-[color:var(--color-ok-wash)] px-0.5 text-[color:var(--color-ok)] no-underline"
              >
                {part.text}
              </ins>
            ),
          )}
        </p>
      )}

      {diff.gridSizeChanged && (
        <p className="mono text-[11px] text-[color:var(--color-ink-2)]">
          {t('history.gridResized', diff.gridSizeChanged)}
        </p>
      )}

      {diff.cellDiffs && diff.cellDiffs.length > 0 && (
        <div className="flex flex-col gap-1 pt-0.5">
          {diff.cellDiffs.map((cell) => (
            <div
              key={`${cell.r}:${cell.c}`}
              className="mono flex flex-wrap items-center gap-1.5 text-[11px] text-[color:var(--color-ink)]"
            >
              <span className="text-[color:var(--color-ink-2)]">
                {t('history.cellCoord', { r: cell.r + 1, c: cell.c + 1 })}
              </span>
              <del className="rounded-sm bg-[color:var(--color-sig-wash)] px-1 text-[color:var(--color-sig-text)] line-through">
                {cell.oldText || t('history.emptyValue')}
              </del>
              <span aria-hidden="true" className="text-[color:var(--color-ink-3)]">
                →
              </span>
              <ins className="rounded-sm bg-[color:var(--color-ok-wash)] px-1 text-[color:var(--color-ok)] no-underline">
                {cell.newText || t('history.emptyValue')}
              </ins>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
