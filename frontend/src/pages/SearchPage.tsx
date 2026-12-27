/**
 * Full-text search in a project: the passages on one side, their place on the scan on the other.
 * The query lives in the URL, so a search can be linked and the browser's back returns to it.
 */

import type { FormEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { projectPath } from '../app/projectPaths'
import { Badge, ErrorNotice, Field, Loading, PageHeader } from '../app/ui'
import { tn, useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { apiGet } from '../lib/api'
import { API_BASE } from '../lib/endpoints'
import { pageLabel } from '../lib/pageLabel'
import type { SearchItem, SearchOut, SearchPassage } from '../lib/types'

const LIMIT = 30
/** The scan is drawn wider than its frame: a whole newspaper page would be unreadable. */
const ZOOM = 1.8

/** The scan with the passage marked, scrolled to it. */
function PagePlace({ item, passage }: { item: SearchItem; passage: SearchPassage }) {
  const { t } = useI18n()
  const frame = useRef<HTMLDivElement>(null)
  const mark = useRef<HTMLSpanElement>(null)
  const [x1, y1, x2, y2] = passage.box ?? [0, 0, 0, 0]
  const pct = (value: number, of: number) => `${of > 0 ? (value / of) * 100 : 0}%`

  const centre = () => {
    const box = frame.current
    const target = mark.current
    if (!box || !target) return
    box.scrollTop = target.offsetTop + target.offsetHeight / 2 - box.clientHeight / 2
    // A box wider than the frame shows its beginning, not its middle.
    box.scrollLeft =
      target.offsetWidth > box.clientWidth
        ? target.offsetLeft - 12
        : target.offsetLeft + target.offsetWidth / 2 - box.clientWidth / 2
  }
  useEffect(centre, [item, passage])

  return (
    <div
      ref={frame}
      className="lighttable relative h-[45vh] overflow-auto border border-[color:var(--color-rule)] lg:h-[70vh]"
    >
      <div
        className="relative"
        style={{
          width: `${ZOOM * 100}%`,
          aspectRatio:
            item.width > 0 && item.height > 0 ? `${item.width} / ${item.height}` : undefined,
        }}
      >
        <img
          src={`${API_BASE}/pages/${item.page_id}/preview`}
          alt={t('search.previewAlt', { page: pageLabel(item) })}
          onLoad={centre}
          className="block h-auto w-full bg-white"
        />
        {passage.box && (
          <span
            ref={mark}
            data-testid="passage-box"
            className="absolute border-2 border-[color:var(--color-warn)] bg-[color:var(--color-warn)]/15"
            style={{
              left: pct(x1, item.width),
              top: pct(y1, item.height),
              width: pct(x2 - x1, item.width),
              height: pct(y2 - y1, item.height),
            }}
          />
        )}
      </div>
    </div>
  )
}

export default function SearchPage() {
  const { t } = useI18n()
  const projectId = Number(useParams().id)
  const [params, setParams] = useSearchParams()
  const q = params.get('q') ?? ''
  const fuzzy = params.get('fuzzy') === '1'
  const [text, setText] = useState(q)
  const [result, setResult] = useState<SearchOut | null>(null)
  const [selected, setSelected] = useState<{ item: SearchItem; passage: SearchPassage } | null>(
    null,
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  /** Only the answer to the last question counts. */
  const asked = useRef(0)

  const load = async (offset: number) => {
    const turn = ++asked.current
    setBusy(true)
    setError(null)
    try {
      const query = new URLSearchParams({ q, limit: String(LIMIT), offset: String(offset) })
      if (fuzzy) query.set('fuzzy', 'true')
      const out = await apiGet<SearchOut>(`/projects/${projectId}/search?${query}`)
      if (turn !== asked.current) return
      setResult((cur) =>
        offset > 0 && cur ? { ...out, items: [...cur.items, ...out.items] } : out,
      )
      if (offset === 0) {
        const first = out.items.find((item) => item.passages.length > 0)
        setSelected(first ? { item: first, passage: first.passages[0] } : null)
      }
    } catch (e) {
      if (turn === asked.current) setError(e)
    } finally {
      if (turn === asked.current) setBusy(false)
    }
  }

  useEffect(() => {
    setText(q)
    setResult(null)
    setSelected(null)
    if (q.trim()) void load(0)
    else {
      asked.current++
      setBusy(false)
    }
    return () => {
      asked.current++
    }
  }, [projectId, q, fuzzy])

  const go = (nextQ: string, nextFuzzy: boolean) => {
    const next = new URLSearchParams()
    if (nextQ.trim()) next.set('q', nextQ.trim())
    if (nextFuzzy) next.set('fuzzy', '1')
    setParams(next)
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    go(text, fuzzy)
  }

  return (
    <div>
      <PageHeader title={t('search.title')} />
      <form role="search" onSubmit={submit} className="mb-4">
        <div className="flex max-w-3xl items-end gap-2">
          <div className="min-w-0 flex-1">
            <Field label={t('search.field')}>
              <input
                type="search"
                autoFocus
                maxLength={200}
                className="fld"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </Field>
          </div>
          <button type="submit" className="btn btn-primary">
            {t('search.submit')}
          </button>
        </div>
        <p className="mt-1 max-w-[75ch] text-[12px] text-[color:var(--color-ink-2)]">
          {t('search.hint')}
        </p>
        <label className="mt-2 flex items-start gap-2 text-[13px]">
          <input
            type="checkbox"
            className="mt-[3px]"
            checked={fuzzy}
            onChange={(e) => go(text, e.target.checked)}
          />
          <span>
            {t('search.fuzzy')}
            <span className="block text-[12px] text-[color:var(--color-ink-2)]">
              {t('search.fuzzyHint')}
            </span>
          </span>
        </label>
      </form>
      {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
      {busy && !result && <Loading label={t('search.searching')} />}
      {result && result.items.length === 0 && (
        <div className="flex flex-col items-start gap-2">
          <p role="status" className="text-[13px]">
            {t('search.none', { q })}
          </p>
          {!fuzzy && (
            <button type="button" className="btn" onClick={() => go(q, true)}>
              {t('search.tryFuzzy')}
            </button>
          )}
        </div>
      )}
      {result && result.items.length > 0 && (
        <>
          <p role="status" className="mb-2 text-[12px] text-[color:var(--color-ink-2)]">
            {tn('search.count', result.blocks, { pages: result.pages })}
          </p>
          <div className="grid items-start gap-6 lg:grid-cols-2">
            {selected && (
              <aside
                aria-label={t('search.preview')}
                className="sticky top-14 z-10 min-w-0 bg-[color:var(--color-sheet)] pb-2 lg:order-last"
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="mono min-w-0 truncate text-[12px]">
                    {pageLabel(selected.item)}
                  </span>
                  <Link
                    className="btn btn-sm no-underline"
                    to={projectPath(projectId, 'studio', {
                      page: selected.item.page_id,
                      block: selected.item.block_id,
                    })}
                  >
                    {t('search.openStudio')}
                  </Link>
                </div>
                <PagePlace item={selected.item} passage={selected.passage} />
                {!selected.passage.box && (
                  <p className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">
                    {t('search.noBox')}
                  </p>
                )}
              </aside>
            )}
            <div className="min-w-0">
              <ul>
                {result.items.map((item) => (
                  <li
                    key={item.block_id}
                    className="border-t border-[color:var(--color-rule)] py-2.5"
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-2 text-[12px] text-[color:var(--color-ink-2)]">
                      <span className="mono min-w-0 [overflow-wrap:anywhere]">
                        {pageLabel(item)}
                      </span>
                      <span>{labelName(item.label)}</span>
                      {item.draft && <Badge tone="warn">{t('search.draft')}</Badge>}
                    </div>
                    {item.passages.map((passage, i) => (
                      <button
                        key={i}
                        type="button"
                        aria-pressed={selected?.passage === passage}
                        onClick={() => setSelected({ item, passage })}
                        className="block w-full cursor-pointer border-l-2 border-transparent px-2 py-1 text-left text-[13px] [overflow-wrap:anywhere] hover:bg-[color:var(--color-fill)] aria-pressed:border-[color:var(--color-ink)] aria-pressed:bg-[color:var(--color-fill)]"
                      >
                        {passage.row != null && (
                          <span className="mr-2 text-[11px] text-[color:var(--color-ink-2)]">
                            {t('search.tableRow', { n: passage.row + 1 })}
                          </span>
                        )}
                        {passage.segments.map((s, k) =>
                          s.hit ? (
                            <mark
                              key={k}
                              className="bg-[color:var(--color-warn-wash)] font-semibold text-[color:var(--color-ink)] underline"
                            >
                              {s.text}
                            </mark>
                          ) : (
                            <span key={k}>{s.text}</span>
                          ),
                        )}
                      </button>
                    ))}
                    {item.passage_count > item.passages.length && (
                      <p className="px-2 text-[12px] text-[color:var(--color-ink-2)]">
                        {tn('search.morePassages', item.passage_count - item.passages.length)}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
              {result.items.length < result.blocks && (
                <button
                  type="button"
                  className="btn mt-3"
                  disabled={busy}
                  onClick={() => void load(result.items.length)}
                >
                  {t('search.more')}
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
