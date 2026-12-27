/**
 * The pages of a project as thumbnails, tinted by state, each opening the Studio
 * on that page. Filters by state (and by "has drafts") and searches by name.
 */
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { API_BASE } from '../lib/endpoints'
import { pageLabel, pageShortLabel } from '../lib/pageLabel'
import type { PageItem } from '../lib/types'
import { STATUS_RANK, STATUS_TONE, statusLabel } from '../lib/vocab'
import { projectPath } from './projectPaths'
import { Badge, Field, LoadingGrid } from './ui'

/** Not a state: the pages carrying model drafts nobody has checked yet. */
const DRAFTS_FILTER = '__drafts'
const BATCH = 80

/** The drag payload: the ids of the pages being moved to a collection. */
export const PAGES_MIME = 'application/x-tabularium-pages'

/** Selection and drag-and-drop, when the wall is used to sort pages into collections. */
export interface WallSelection {
  selected: Set<number>
  onToggle: (pageId: number, shiftKey?: boolean, orderedIds?: number[]) => void
  /** Select exactly these pages (the ones shown), or none with an empty list. */
  onSelect: (pageIds: number[]) => void
}

function PageCell({
  page,
  selection,
  orderedIds,
}: {
  page: PageItem
  selection?: WallSelection
  orderedIds: number[]
}) {
  const { t } = useI18n()
  const checked = selection?.selected.has(page.id) ?? false
  const shiftRef = useRef(false)
  const work = page.work
  const hasWork = Boolean(work && (work.assignee_name || work.reviewer_name))
  return (
    <li
      className="relative overflow-hidden rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] data-[checked]:border-[color:var(--color-sig)] data-[checked]:ring-1 data-[checked]:ring-[color:var(--color-sig)]"
      data-checked={checked || undefined}
      draggable={selection ? true : undefined}
      onDragStart={
        selection
          ? (e) => {
              // Dragging a selected page moves the whole selection; any other page moves alone.
              const ids = checked ? [...selection.selected] : [page.id]
              e.dataTransfer.setData(PAGES_MIME, JSON.stringify(ids))
              e.dataTransfer.effectAllowed = 'move'
            }
          : undefined
      }
    >
      {selection && (
        <label
          className="absolute left-1.5 top-1.5 z-10 inline-flex items-center justify-center rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]/95 shadow-xs"
          onClick={(e) => e.stopPropagation()}
        >
          <input
            type="checkbox"
            className="check-target"
            checked={checked}
            onClick={(e) => {
              shiftRef.current = e.shiftKey
            }}
            onChange={() => {
              const shift = shiftRef.current
              shiftRef.current = false
              selection.onToggle(page.id, shift, orderedIds)
            }}
            aria-label={t('collections.selectPage', { page: pageLabel(page) })}
          />
        </label>
      )}
      <Link
        to={projectPath(page.project_id, 'studio', { page: page.id })}
        className="block text-[color:var(--color-ink)] no-underline hover:bg-[color:var(--color-fill)]"
      >
        <div className="lighttable aspect-[3/4] overflow-hidden">
          <img
            data-fade
            src={`${API_BASE}/pages/${page.id}/thumbnail`}
            alt={t('home.thumbnailAlt', { path: page.rel_path })}
            loading="lazy"
            className="h-full w-full bg-white object-cover object-top"
          />
        </div>
        <div className="flex flex-col gap-1 border-t border-[color:var(--color-rule)] px-2 py-1.5">
          <span
            className="mono min-w-0 truncate text-[11px] text-[color:var(--color-ink-2)]"
            title={pageLabel(page)}
          >
            {pageShortLabel(page)}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            {/* Recognized but never touched by a person is not "new": it has drafts to check. */}
            {page.status === 'new' && (page.drafts ?? 0) > 0 ? (
              <Badge tone="warn">{t('home.draftsBadge', { n: page.drafts ?? 0 })}</Badge>
            ) : (
              <Badge tone={STATUS_TONE[page.status] ?? 'neutral'}>{statusLabel(page.status)}</Badge>
            )}
            {hasWork && work && (
              <Badge
                tone={
                  work.state === 'approved'
                    ? 'ok'
                    : work.state === 'changes_requested'
                      ? 'warn'
                      : 'neutral'
                }
              >
                {t(`work.state.${work.state}`)}
              </Badge>
            )}
          </div>
          {hasWork && work && (
            <span className="truncate text-2xs text-[color:var(--color-ink-2)]">
              {work.assignee_name ?? t('work.unassigned')}
              {work.reviewer_name ? ` → ${work.reviewer_name}` : ''}
            </span>
          )}
        </div>
      </Link>
    </li>
  )
}

export function PageWall({
  pages,
  loading,
  selection,
  hideSearch = false,
}: {
  pages: PageItem[]
  loading: boolean
  selection?: WallSelection
  hideSearch?: boolean
}) {
  const { t } = useI18n()
  const [filter, setFilter] = useState('')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(BATCH)
  useEffect(() => setLimit(BATCH), [filter, query])

  // Keep original page order consistent with the table view instead of jumping approved pages to the end.
  const sorted = pages
  const isDraftNew = (p: PageItem) => p.status === 'new' && (p.drafts ?? 0) > 0
  const withDrafts = pages.filter((p) => (p.drafts ?? 0) > 0).length
  const counts = pages.reduce<Record<string, number>>((out, p) => {
    if (isDraftNew(p)) return out
    return { ...out, [p.status]: (out[p.status] ?? 0) + 1 }
  }, {})
  const statuses = Object.keys(counts).sort((a, b) => (STATUS_RANK[a] ?? 9) - (STATUS_RANK[b] ?? 9))
  const q = query.trim().toLocaleLowerCase()
  const shown = sorted
    .filter((p) =>
      filter === DRAFTS_FILTER
        ? (p.drafts ?? 0) > 0
        : filter === 'new'
          ? p.status === 'new' && (p.drafts ?? 0) === 0
          : filter
            ? p.status === filter
            : true,
    )
    .filter((p) => !q || pageLabel(p).toLocaleLowerCase().includes(q))

  const shownIds = shown.map((p) => p.id)
  const allShownSelected =
    selection != null && shownIds.length > 0 && shownIds.every((id) => selection.selected.has(id))

  const chip = (active: boolean) => `btn btn-sm ${active ? 'btn-active' : ''}`

  if (loading) return <LoadingGrid label={t('common.loading')} />
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        {/* With one state there is nothing to filter. */}
        {statuses.length + (withDrafts > 0 ? 1 : 0) > 1 && (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setFilter('')}
              aria-pressed={filter === ''}
              className={chip(filter === '')}
            >
              {t('home.all', { n: pages.length })}
            </button>
            {withDrafts > 0 && (
              <button
                type="button"
                onClick={() => setFilter(filter === DRAFTS_FILTER ? '' : DRAFTS_FILTER)}
                aria-pressed={filter === DRAFTS_FILTER}
                className={chip(filter === DRAFTS_FILTER)}
              >
                {t('home.withDrafts', { n: withDrafts })}
              </button>
            )}
            {statuses.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setFilter(filter === s ? '' : s)}
                aria-pressed={filter === s}
                className={chip(filter === s)}
              >
                {statusLabel(s)} {counts[s]}
              </button>
            ))}
          </div>
        )}
        {selection && shown.length > 0 && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => selection.onSelect(allShownSelected ? [] : shownIds)}
          >
            {allShownSelected
              ? t('collections.selectNone')
              : t('collections.selectAll', { n: shown.length })}
          </button>
        )}
        {!hideSearch && pages.length > 0 && (
          <div className="ml-auto w-full max-w-xs">
            <Field label={t('recognition.filterPages')}>
              <input
                type="search"
                className="fld"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('recognition.filterPagesHint')}
              />
            </Field>
          </div>
        )}
      </div>
      {shown.length > 0 ? (
        <ul className="cascade grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {shown.slice(0, limit).map((p) => (
            <PageCell key={p.id} page={p} selection={selection} orderedIds={shownIds} />
          ))}
        </ul>
      ) : (
        <div role="status" className="flex flex-col items-start gap-2 py-6">
          <p className="text-[13px] font-semibold">
            {q
              ? t('recognition.noFilteredPages')
              : t('home.emptyNoPageInState', {
                  state:
                    filter === DRAFTS_FILTER ? t('home.withDrafts', { n: 0 }) : statusLabel(filter),
                })}
          </p>
          <button
            type="button"
            onClick={() => {
              setFilter('')
              setQuery('')
            }}
            className="btn"
          >
            {t('home.showAll')}
          </button>
        </div>
      )}
      {shown.length > limit && (
        <button type="button" className="btn mt-3" onClick={() => setLimit((n) => n + BATCH)}>
          {t('recognition.showMorePages', { n: shown.length - limit })}
        </button>
      )}
    </div>
  )
}
