/** Pre-OCR Visual Search panel: CPU layout similarity and optional sidecar text-to-image search. */
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { projectPath } from '../app/projectPaths'
import { Badge, ErrorNotice, Field, SkeletonLines } from '../app/ui'
import { useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { API_BASE } from '../lib/endpoints'
import { pageLabel } from '../lib/pageLabel'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type {
  PageItem,
  VisualSearchIndexResult,
  VisualSearchQueryResponse,
  VisualSearchStatus,
} from '../lib/types'

interface Props {
  projectId: number
  canEdit: boolean
}

export default function VisualSearchPanel({ projectId, canEdit }: Props) {
  const { t } = useI18n()
  const queryClient = useQueryClient()

  const [sourcePageId, setSourcePageId] = useState<string>('')
  const [queryText, setQueryText] = useState('')
  const [includeUnread, setIncludeUnread] = useState(true)
  const [fuseLexical, setFuseLexical] = useState(false)
  const [indexBusy, setIndexBusy] = useState(false)
  const [indexNotice, setIndexNotice] = useState<VisualSearchIndexResult | null>(null)
  const [busyKind, setBusyKind] = useState<'similar' | 'text' | null>(null)
  const [result, setResult] = useState<VisualSearchQueryResponse | null>(null)
  const [error, setError] = useState<unknown>(null)
  const queryBusy = busyKind !== null

  const statusQuery = useQuery({
    queryKey: queryKeys.visualSearch(projectId),
    queryFn: ({ signal }) =>
      apiGet<VisualSearchStatus>(`/projects/${projectId}/visual-search/status`, { signal }),
    retry: false,
    ...POLLING_QUERY_DEFAULTS,
  })

  const pagesQuery = useQuery({
    queryKey: queryKeys.visualSearchPages(projectId),
    queryFn: ({ signal }) =>
      apiGet<{ items: PageItem[]; total: number }>(`/projects/${projectId}/pages`, { signal }),
    retry: false,
    ...POLLING_QUERY_DEFAULTS,
  })

  const status = statusQuery.data ?? null
  const pages = pagesQuery.data?.items ?? []

  useEffect(() => {
    if (pages.length === 0) {
      setSourcePageId('')
      return
    }
    const exists = pages.some((p) => String(p.id) === sourcePageId)
    if (!exists) {
      setSourcePageId(String(pages[0].id))
    }
  }, [pages, sourcePageId])

  const runIndex = async () => {
    if (!canEdit || indexBusy) return
    setIndexBusy(true)
    setError(null)
    setIndexNotice(null)
    try {
      const out = await apiPost<VisualSearchIndexResult>(
        `/projects/${projectId}/visual-search/index`,
        {},
      )
      setIndexNotice(out)
      await queryClient.invalidateQueries({ queryKey: queryKeys.visualSearch(projectId) })
    } catch (err) {
      setError(err)
    } finally {
      setIndexBusy(false)
    }
  }

  const runSimilarSearch = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const pid = Number(sourcePageId)
    if (!Number.isInteger(pid) || pid <= 0 || queryBusy) return
    setBusyKind('similar')
    setError(null)
    try {
      const out = await apiPost<VisualSearchQueryResponse>(
        `/projects/${projectId}/visual-search/query`,
        {
          source_page_id: pid,
          include_unread: includeUnread,
        },
      )
      setResult(out)
    } catch (err) {
      setError(err)
    } finally {
      setBusyKind(null)
    }
  }

  const runTextSearch = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const trimmed = queryText.trim()
    if (!trimmed || queryBusy) return
    setBusyKind('text')
    setError(null)
    try {
      const out = await apiPost<VisualSearchQueryResponse>(
        `/projects/${projectId}/visual-search/query`,
        {
          query_text: trimmed,
          include_unread: includeUnread,
          fuse_lexical: fuseLexical,
        },
      )
      setResult(out)
    } catch (err) {
      setError(err)
    } finally {
      setBusyKind(null)
    }
  }

  const sidecarConfigured = status?.sidecar_configured === true

  return (
    <section
      aria-label={t('visualSearch.title')}
      className="space-y-4 border-y border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--color-rule)] pb-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-[color:var(--color-ink)]">
            {t('visualSearch.title')}
          </h2>
          {statusQuery.isLoading && !status ? (
            <p className="text-xs text-[color:var(--color-ink-2)]">{t('visualSearch.searching')}</p>
          ) : status ? (
            <div className="flex flex-wrap items-center gap-4 text-xs text-[color:var(--color-ink-2)]">
              <span className="tabular-nums">
                {t('visualSearch.statusCount', {
                  indexed: status.indexed_pages,
                  total: status.total_pages,
                })}
              </span>
              <span className="tabular-nums">
                {t('visualSearch.unreadCount', { count: status.unread_pages })}
              </span>
            </div>
          ) : null}
        </div>
        {canEdit && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={indexBusy}
            onClick={() => void runIndex()}
          >
            {indexBusy ? t('visualSearch.indexing') : t('visualSearch.indexButton')}
          </button>
        )}
      </div>

      {indexNotice && (
        <p
          role="status"
          className="border-l-2 border-[color:var(--color-ink)] bg-[color:var(--color-sheet)] py-1 pl-3 text-xs text-[color:var(--color-ink)]"
        >
          {t('visualSearch.indexResult', {
            indexed: indexNotice.indexed,
            skipped: indexNotice.skipped,
            failed: indexNotice.failed,
          })}
        </p>
      )}

      {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}

      <div className="grid gap-6 lg:grid-cols-2 lg:gap-0 lg:divide-x lg:divide-[color:var(--color-rule)]">
        <form onSubmit={(e) => void runSimilarSearch(e)} className="space-y-3 lg:pr-6">
          <div>
            <h3 className="text-sm font-semibold text-[color:var(--color-ink)]">
              {t('visualSearch.similarTitle')}
            </h3>
            <p className="mt-0.5 text-xs text-[color:var(--color-ink-2)]">
              {t('visualSearch.similarHint')}
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[200px] flex-1">
              <Field label={t('visualSearch.sourcePageLabel')}>
                <select
                  className="fld bg-[color:var(--color-sheet)]"
                  value={sourcePageId}
                  onChange={(e) => setSourcePageId(e.target.value)}
                >
                  {pages.length === 0 && (
                    <option value="">{t('visualSearch.selectPagePlaceholder')}</option>
                  )}
                  {pages.map((p) => (
                    <option key={p.id} value={String(p.id)}>
                      {pageLabel(p)}
                      {!(p.blocks && p.blocks > 0) ? ` (${t('visualSearch.unreadBadge')})` : ''}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <button
              type="submit"
              className={sidecarConfigured ? 'btn' : 'btn btn-primary'}
              disabled={!sourcePageId || queryBusy}
            >
              {busyKind === 'similar'
                ? t('visualSearch.searching')
                : t('visualSearch.searchSimilar')}
            </button>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[color:var(--color-ink)]">
            <input
              type="checkbox"
              checked={includeUnread}
              onChange={(e) => setIncludeUnread(e.target.checked)}
            />
            <span>{t('visualSearch.includeUnread')}</span>
          </label>
        </form>

        <div className="space-y-3 border-t border-[color:var(--color-rule)] pt-4 lg:border-t-0 lg:pt-0 lg:pl-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-[color:var(--color-ink)]">
              {t('visualSearch.textSearchTitle')}
            </h3>
            {!sidecarConfigured && <Badge>{t('visualSearch.sidecarOffBadge')}</Badge>}
          </div>

          {sidecarConfigured ? (
            <form onSubmit={(e) => void runTextSearch(e)} className="space-y-3">
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[200px] flex-1">
                  <Field label={t('visualSearch.queryTextLabel')}>
                    <input
                      type="search"
                      maxLength={400}
                      className="fld bg-[color:var(--color-sheet)]"
                      placeholder={t('visualSearch.queryPlaceholder')}
                      value={queryText}
                      onChange={(e) => setQueryText(e.target.value)}
                    />
                  </Field>
                </div>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!queryText.trim() || queryBusy}
                >
                  {busyKind === 'text' ? t('visualSearch.searching') : t('visualSearch.searchText')}
                </button>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[color:var(--color-ink)]">
                <input
                  type="checkbox"
                  checked={fuseLexical}
                  onChange={(e) => setFuseLexical(e.target.checked)}
                />
                <span>{t('visualSearch.fuseLexical')}</span>
              </label>
            </form>
          ) : (
            <p className="text-xs leading-relaxed text-[color:var(--color-ink-2)]">
              {t('visualSearch.sidecarUnconfiguredHint')}
            </p>
          )}
        </div>
      </div>

      {queryBusy && !result && <SkeletonLines lines={4} label={t('visualSearch.searching')} />}

      {result && (
        <div className="space-y-3 border-t border-[color:var(--color-rule)] pt-4">
          <p role="status" className="text-xs tabular-nums text-[color:var(--color-ink-2)]">
            {t('visualSearch.resultsCount', { count: result.items.length })}
          </p>

          {result.items.length === 0 ? (
            <p className="text-sm text-[color:var(--color-ink-2)]">{t('visualSearch.noResults')}</p>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {result.items.map((item) => {
                const studioTo = projectPath(projectId, 'studio', { page: item.page_id })
                return (
                  <article
                    key={item.page_id}
                    className="border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
                  >
                    <Link
                      to={studioTo}
                      className="relative block aspect-[3/4] w-full overflow-hidden border-b border-[color:var(--color-rule)] bg-[color:var(--color-table)]"
                    >
                      <img
                        src={`${API_BASE}/pages/${item.page_id}/preview`}
                        alt={t('visualSearch.thumbnailAlt', { page: pageLabel(item) })}
                        loading="lazy"
                        className="h-full w-full object-contain"
                      />
                      {item.boxes.map((box, idx) => {
                        const [x1, y1, x2, y2] = box.bbox
                        return (
                          <span
                            key={idx}
                            data-testid="visual-heatmap-box"
                            aria-hidden="true"
                            className="pointer-events-none absolute border border-[color:var(--color-sig)] bg-[color:var(--color-sig)]/10"
                            style={{
                              left: `${x1 / 10}%`,
                              top: `${y1 / 10}%`,
                              width: `${Math.max(0, x2 - x1) / 10}%`,
                              height: `${Math.max(0, y2 - y1) / 10}%`,
                            }}
                          />
                        )
                      })}
                    </Link>
                    <div className="space-y-2 p-2.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="mono min-w-0 truncate font-medium text-[color:var(--color-ink)]">
                          {pageLabel(item)}
                        </span>
                        {item.is_unread && <Badge>{t('visualSearch.unreadBadge')}</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs tabular-nums text-[color:var(--color-ink-2)]">
                        <span>
                          {t('visualSearch.scoreLabel', { score: item.score.toFixed(2) })}
                        </span>
                        {item.lexical_rank != null && (
                          <span>
                            {t('visualSearch.lexicalRankLabel', { rank: item.lexical_rank })}
                          </span>
                        )}
                      </div>
                      <div>
                        <Link className="btn btn-sm no-underline" to={studioTo}>
                          {t('visualSearch.openStudio')}
                        </Link>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
