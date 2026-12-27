/** The pages left to review, the most doubtful first; the Studio follows the same order. */
import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { projectPath } from '../app/projectPaths'
import { ErrorNotice, Loading, Notice, PageHeader } from '../app/ui'
import { tn, useI18n } from '../i18n'
import { apiGet } from '../lib/api'
import { pageLabel } from '../lib/pageLabel'
import type { ReviewQueueItem, ReviewQueueOut } from '../lib/types'

const BATCH = 50

export default function ReviewQueuePage() {
  const { t } = useI18n()
  const projectId = Number(useParams().id)
  const [queue, setQueue] = useState<ReviewQueueOut | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [retryKey, setRetryKey] = useState(0)
  const [limit, setLimit] = useState(BATCH)

  useEffect(() => {
    setQueue(null)
    setLimit(BATCH)
  }, [projectId])

  useEffect(() => {
    let alive = true
    let timer = 0
    setLoading(true)
    setError(null)
    // Long comparisons are computed a few seconds at a time: ask again until none is left.
    const load = () =>
      apiGet<ReviewQueueOut>(`/projects/${projectId}/review-queue`)
        .then((out) => {
          if (!alive) return
          setQueue(out)
          if (out.comparing > 0) timer = window.setTimeout(() => void load(), 500)
        })
        .catch((e) => {
          if (alive) setError(e)
        })
        .finally(() => {
          if (alive) setLoading(false)
        })
    void load()
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [projectId, retryKey])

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

  return (
    <div>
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
      <p className="mb-3 max-w-[75ch] text-[13px] text-[color:var(--color-ink-2)]">
        {t('reviewQueue.intro')}
      </p>
      {error != null && (
        <ErrorNotice
          error={error}
          onRetry={() => setRetryKey((n) => n + 1)}
          retrying={loading}
          onDismiss={queue ? () => setError(null) : undefined}
        />
      )}
      {!queue && loading && <Loading label={t('reviewQueue.loading')} />}
      {queue && (
        <>
          {queue.comparing > 0 && <Notice>{tn('reviewQueue.comparing', queue.comparing)}</Notice>}
          <p className="my-3 text-[12px] text-[color:var(--color-ink-2)]">
            {t('reviewQueue.counts', { unread: queue.unread, done: queue.done })}
          </p>
          {queue.items.length === 0 ? (
            <p className="text-[13px]">{t('reviewQueue.empty')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[color:var(--color-rule-strong)] text-[12px] text-[color:var(--color-ink-2)]">
                    <th className="py-1.5 pr-4 font-semibold">{t('reviewQueue.page')}</th>
                    <th className="py-1.5 pr-4 text-right font-semibold">
                      {t('reviewQueue.doubts')}
                    </th>
                    <th className="py-1.5 pr-4 font-semibold">{t('reviewQueue.why')}</th>
                    <th className="py-1.5 text-right font-semibold">{t('reviewQueue.drafts')}</th>
                  </tr>
                </thead>
                <tbody>
                  {queue.items.slice(0, limit).map((item) => (
                    <tr
                      key={item.page_id}
                      className="border-b border-[color:var(--color-rule)] align-top"
                    >
                      <td className="min-w-[14ch] py-1.5 pr-4 [overflow-wrap:anywhere]">
                        <Link to={studio(item)}>{pageLabel(item)}</Link>
                      </td>
                      <td className="mono py-1.5 pr-4 text-right font-semibold">
                        {item.checked ? item.doubts : '–'}
                      </td>
                      <td className="min-w-[24ch] py-1.5 pr-4 text-[color:var(--color-ink-2)]">
                        {why(item)}
                      </td>
                      <td className="mono py-1.5 text-right">{item.drafts}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {queue.items.length > limit && (
            <button type="button" className="btn mt-3" onClick={() => setLimit((n) => n + BATCH)}>
              {t('reviewQueue.more', { n: Math.min(BATCH, queue.items.length - limit) })}
            </button>
          )}
        </>
      )}
    </div>
  )
}
