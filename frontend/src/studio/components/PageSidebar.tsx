import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../../app/auth'
import { IconCheck, IconNext, IconPrev, IconWarn } from '../../app/icons'
import { Field, Select } from '../../app/ui'
import { tn, t as translate, useI18n } from '../../i18n'
import { API_BASE } from '../../lib/endpoints'
import { cleanRelPath, pageLabel } from '../../lib/pageLabel'
import type { PageItem, PageSums, Project } from '../../lib/types'
import { STATUS_TONE, statusLabel } from '../../lib/vocab'

interface PageSidebarProps {
  projects: Project[]
  projectId: number | ''
  pages: PageItem[]
  currentPage: PageItem | null
  onProjectChange: (pid: number | '') => void
  /** The project comes from the URL: no selector of its own. */
  projectFixed?: boolean
  onPageSelect: (pid: number) => void
  /** Width in px governed by the splitter: when absent the default holds. */
  width?: number
  reviewScope?: { label: string; backTo: string; backLabel: string } | null
  /** Arithmetic checks per page: where the sums do not add up. */
  sums?: PageSums
  /** Cache-busting timestamps for pages whose master image was transformed. */
  thumbVersions?: Record<number, number>
  /** The pages are arriving: their shape is shown, not "no pages". */
  loading?: boolean
}

const INITIAL_PAGE_LIMIT = 100

/**
 * The label says **which sums** are meant: a table per country has sums along the rows
 * (Merchandise + Treasure = Total) and along the columns (the entries that add up to the
 * "Total"); another may have only one kind.
 */
const STATUS_TEXT: Record<string, string> = {
  neutral: 'text-[color:var(--color-ink-2)]',
  progress: 'text-[color:var(--color-ink)]',
  ok: 'text-[color:var(--color-ok)]',
  warn: 'text-[color:var(--color-warn)]',
  sig: 'text-[color:var(--color-sig-text)]',
}

/** "Page 4" when the page has a number, otherwise the file's name. */
function pageTitle(p: PageItem): string {
  if (p.pdf_page != null) return translate('recognition.pageN', { n: p.pdf_page + 1 })
  if (p.page_no) return translate('recognition.pageN', { n: p.page_no })
  return cleanRelPath(p.rel_path)
}

function sumsLabel({ failed, rows, cols }: { failed: number; rows: number; cols: number }) {
  const which = rows && cols ? 'Both' : rows ? 'Row' : 'Col'
  return failed > 0 ? tn(`sidebar.sumsFailed${which}`, failed) : translate(`sidebar.sumsOk${which}`)
}

const PageSidebar = memo(function PageSidebar({
  projects,
  projectId,
  pages,
  currentPage,
  onProjectChange,
  projectFixed = false,
  onPageSelect,
  width,
  reviewScope,
  sums,
  thumbVersions,
  loading,
}: PageSidebarProps) {
  const { t } = useI18n()
  const { user } = useAuth()
  const [scope, setScope] = useState<'all' | 'mine' | 'review'>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'drafts' | 'approved'>('all')
  const [pageQuery, setPageQuery] = useState('')
  const [pageLimit, setPageLimit] = useState(INITIAL_PAGE_LIMIT)
  const hasAssignments = useMemo(
    () => pages.some((p) => p.work?.assignee_id || p.work?.reviewer_id),
    [pages],
  )
  const activeScope = hasAssignments ? scope : 'all'
  const needle = pageQuery.trim().toLocaleLowerCase()
  const visiblePages = useMemo(
    () =>
      pages.filter(
        (page) =>
          (!needle || pageLabel(page).toLocaleLowerCase().includes(needle)) &&
          (statusFilter === 'all' ||
            (statusFilter === 'drafts'
              ? (page.drafts ?? 0) > 0 && page.status === 'new'
              : page.status === 'approved' || page.status === 'exported')) &&
          (activeScope === 'all' ||
            (activeScope === 'mine'
              ? page.work?.assignee_id === user?.id &&
                ['annotation', 'changes_requested'].includes(page.work?.state ?? '')
              : page.work?.reviewer_id === user?.id && page.work?.state === 'pending')),
      ),
    [pages, needle, statusFilter, activeScope, user?.id],
  )

  const index = useMemo(
    () => (currentPage ? visiblePages.findIndex((p) => p.id === currentPage.id) : -1),
    [currentPage, visiblePages],
  )
  const prev = index > 0 ? visiblePages[index - 1] : null
  const next =
    index >= 0
      ? index < visiblePages.length - 1
        ? visiblePages[index + 1]
        : null
      : (visiblePages[0] ?? null)
  const renderedPages = useMemo(() => {
    const initial = visiblePages.slice(0, pageLimit)
    if (
      !currentPage ||
      initial.some((page) => page.id === currentPage.id) ||
      !visiblePages.some((page) => page.id === currentPage.id)
    ) {
      return initial
    }
    return [...initial.slice(0, Math.max(0, pageLimit - 1)), currentPage]
  }, [visiblePages, pageLimit, currentPage])

  useEffect(() => {
    setScope('all')
    setStatusFilter('all')
    setPageQuery('')
    setPageLimit(INITIAL_PAGE_LIMIT)
  }, [projectId])

  // The open page must be in view, at its place in the list: opened from a link or after a
  // refresh it could be the 359th of 361, outside the first hundred and therefore impossible to
  // find in the column.
  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    if (index >= pageLimit) {
      setPageLimit(Math.ceil((index + 1) / INITIAL_PAGE_LIMIT) * INITIAL_PAGE_LIMIT)
      return
    }
    listRef.current
      ?.querySelector<HTMLElement>('[aria-current="true"]')
      ?.scrollIntoView?.({ block: 'nearest' })
  }, [currentPage?.id, index, pageLimit])

  return (
    <aside
      className={
        width !== undefined
          ? 'flex shrink-0 flex-col bg-[color:var(--color-sheet)]'
          : 'flex max-h-60 w-full shrink-0 flex-col overflow-y-auto border-b border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]'
      }
      style={width !== undefined ? { width } : undefined}
    >
      <div className="border-b border-[color:var(--color-rule)] p-2">
        {reviewScope && (
          <div className="mb-2 rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2">
            <div className="text-[12px] font-semibold">{reviewScope.label}</div>
            <Link
              to={reviewScope.backTo}
              className="mt-1 inline-block text-[11px] font-semibold no-underline"
            >
              {reviewScope.backLabel}
            </Link>
          </div>
        )}
        {!projectFixed && (
          <>
            <div className="flex items-baseline justify-between">
              <span className="lbl">{t('sidebar.project')}</span>
              {!reviewScope && (
                <Link to="/projects" className="text-[11px] text-[color:var(--color-ink-2)]">
                  {t('sidebar.manageProjects')}
                </Link>
              )}
            </div>
            <Select
              value={String(projectId)}
              onChange={(v) => onProjectChange(v === '' ? '' : Number(v))}
              disabled={Boolean(reviewScope)}
              ariaLabel={t('sidebar.project')}
              className="fld"
              options={[
                { value: '', label: t('common.chooseProject') },
                ...projects.map((p) => ({ value: String(p.id), label: p.name })),
              ]}
            />
          </>
        )}
        {pages.length > 1 && (
          <div className="space-y-1.5">
            <Field label={t('sidebar.pageSearch')}>
              <input
                value={pageQuery}
                onChange={(event) => {
                  setPageQuery(event.target.value)
                  setPageLimit(INITIAL_PAGE_LIMIT)
                }}
                placeholder={t('sidebar.pageSearchPlaceholder')}
                className="fld"
              />
            </Field>
            <div
              className="flex flex-wrap gap-1"
              role="group"
              aria-label={t('recognition.filterLabel')}
            >
              {(['all', 'drafts', 'approved'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={statusFilter === key}
                  onClick={() => {
                    setStatusFilter(key)
                    setPageLimit(INITIAL_PAGE_LIMIT)
                  }}
                  className={`btn btn-sm !px-1.5 !py-0.5 text-2xs ${statusFilter === key ? '!bg-[color:var(--color-ink)] !text-white' : ''}`}
                >
                  {t(`sidebar.filter.${key}`)}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {user && hasAssignments && (
        <div className="border-b border-[color:var(--color-rule)] p-2">
          <Select
            className="fld"
            ariaLabel={t('work.queue')}
            value={activeScope}
            onChange={(v) => setScope(v as 'all' | 'mine' | 'review')}
            options={(['all', 'mine', 'review'] as const).map((key) => ({
              value: key,
              label: t(`work.filter.${key}`),
            }))}
          />
        </div>
      )}
      {/* Walking through the archive without going back to the list: Alex's task. */}
      {pages.length > 0 && (
        <div className="flex items-center gap-1 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-1">
          <button
            type="button"
            onClick={() => prev && onPageSelect(prev.id)}
            disabled={!prev}
            className="btn btn-sm"
            aria-label={t('sidebar.prevPage')}
            title={t('sidebar.prevPageTitle')}
          >
            <IconPrev size={11} />
            <span>{t('common.prev')}</span>
          </button>
          <span className="mono flex-1 text-center text-[11px] text-[color:var(--color-ink-2)]">
            {index >= 0
              ? `${index + 1} / ${visiblePages.length}`
              : needle
                ? `— / ${visiblePages.length}`
                : tn('sidebar.pagesCount', pages.length)}
          </span>
          <button
            type="button"
            onClick={() => next && onPageSelect(next.id)}
            disabled={!next}
            className="btn btn-sm"
            aria-label={t('sidebar.nextPage')}
            title={t('sidebar.nextPageTitle')}
          >
            <span>{t('common.next')}</span>
            <IconNext size={11} />
          </button>
        </div>
      )}

      <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto">
        {projectId === '' && (
          <li className="p-2 text-[12px] text-[color:var(--color-ink-2)]">
            {t('sidebar.noProject')}
          </li>
        )}
        {projectId !== '' &&
          pages.length === 0 &&
          loading &&
          Array.from({ length: 6 }, (_, i) => (
            <li
              key={`skeleton-${i}`}
              aria-hidden
              className="flex gap-2 border-b border-[color:var(--color-rule)] p-1.5"
            >
              <span
                className="load-cell block h-14 w-11 shrink-0 rounded-sm"
                style={{ ['--load-delay' as string]: `${i * 80}ms` }}
              />
              <span className="flex flex-1 flex-col gap-1.5 pt-1">
                <span className="load-cell block h-2.5 w-10 rounded-sm" />
                <span className="load-cell block h-3.5 w-20 rounded-full" />
              </span>
            </li>
          ))}
        {projectId !== '' && pages.length === 0 && !loading && (
          <li className="p-2 text-[12px] text-[color:var(--color-ink-2)]">
            {t('sidebar.noPages')}
          </li>
        )}
        {projectId !== '' && pages.length > 0 && visiblePages.length === 0 && (
          <li className="p-2 text-[12px] text-[color:var(--color-ink-2)]">
            {t(activeScope === 'all' ? 'sidebar.noPageMatches' : 'work.emptyQueue')}
          </li>
        )}
        {renderedPages.map((p) => {
          const on = currentPage?.id === p.id
          return (
            <li key={p.id}>
              <button
                type="button"
                onClick={() => onPageSelect(p.id)}
                aria-current={on ? 'true' : undefined}
                className={`flex w-full gap-2 border-b border-[color:var(--color-rule)] p-1.5 text-left ${
                  on
                    ? 'rounded-md bg-[color:var(--color-sig-wash)] outline outline-2 -outline-offset-2 outline-[color:var(--color-sig)]'
                    : 'hover:bg-[color:var(--color-fill)]'
                }`}
              >
                <img
                  data-fade
                  src={`${API_BASE}/pages/${p.id}/thumbnail${thumbVersions?.[p.id] ? `?v=${thumbVersions[p.id]}` : ''}`}
                  alt=""
                  loading="lazy"
                  className="h-14 w-11 shrink-0 rounded-sm border border-[color:var(--color-rule)] bg-white object-cover object-top"
                />
                {/* As in Results: the page number is the title, the file sits below in small
                    type, the state is a coloured line. */}
                <span className="flex min-w-0 flex-1 flex-col items-start">
                  <span
                    className="w-full text-[14px] font-semibold leading-tight tracking-[-0.01em] [overflow-wrap:anywhere]"
                    title={pageLabel(p)}
                  >
                    {pageTitle(p)}
                  </span>
                  {pageTitle(p) !== cleanRelPath(p.rel_path) && (
                    <span className="mono w-full truncate text-2xs text-[color:var(--color-ink-3)]">
                      {cleanRelPath(p.rel_path)}
                    </span>
                  )}
                  <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                    {p.status === 'new' && (p.drafts ?? 0) > 0 ? (
                      <span className="font-semibold text-[color:var(--color-warn)]">
                        {t('home.draftsBadge', { n: p.drafts ?? 0 })}
                      </span>
                    ) : (
                      <span
                        className={`inline-flex items-center gap-1 font-semibold ${STATUS_TEXT[STATUS_TONE[p.status] ?? 'neutral']}`}
                      >
                        {(p.status === 'approved' || p.status === 'exported') && (
                          <IconCheck size={11} />
                        )}
                        {statusLabel(p.status)}
                      </span>
                    )}
                    {/* Sums are flagged when they do not add up; when they do a quiet sign is
                        enough, with the count in the title. */}
                    {sums?.[p.id] &&
                      (sums[p.id].failed > 0 ? (
                        <span
                          className="inline-flex items-center gap-1 text-[color:var(--color-warn)]"
                          title={t('sidebar.sumsFailedTitle', sums[p.id])}
                        >
                          <IconWarn size={11} />
                          {sumsLabel(sums[p.id])}
                        </span>
                      ) : (
                        <span
                          className="text-[color:var(--color-ok)]"
                          title={t('sidebar.sumsOkTitle', sums[p.id])}
                          aria-label={sumsLabel(sums[p.id])}
                        >
                          Σ ✓
                        </span>
                      ))}
                  </span>
                  {p.work?.assignee_id && (
                    <span className="block truncate text-2xs text-[color:var(--color-ink-2)]">
                      {t(p.work.state === 'pending' ? 'work.reviewFor' : 'work.assignedTo', {
                        name:
                          (p.work.state === 'pending'
                            ? p.work.reviewer_name
                            : p.work.assignee_name) ?? t('work.unassigned'),
                      })}
                    </span>
                  )}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {renderedPages.length < visiblePages.length && (
        <div className="border-t border-[color:var(--color-rule)] p-2">
          <button
            type="button"
            className="btn btn-sm w-full"
            onClick={() => setPageLimit((before) => before + INITIAL_PAGE_LIMIT)}
          >
            {t('sidebar.showMorePages', { n: visiblePages.length - renderedPages.length })}
          </button>
        </div>
      )}
    </aside>
  )
})

export default PageSidebar
