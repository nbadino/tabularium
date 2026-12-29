/**
 * Full-text search and project-wide Find & Replace: the passages (or inline diffs) on one side,
 * their place on the scan on the other.
 * The search query lives in the URL, so a search can be linked and the browser's back returns to it.
 */

import type { SubmitEvent } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { useAuth } from '../app/auth'
import { parseCollectionFilter, UNASSIGNED } from '../app/collections'
import { useConfirm } from '../app/confirm'
import { IconWarn } from '../app/icons'
import { projectAccess } from '../app/projectAccess'
import { projectPath } from '../app/projectPaths'
import {
  Badge,
  ErrorNotice,
  Field,
  PageHeader,
  ScrollRegion,
  Select,
  SkeletonLines,
} from '../app/ui'
import VisualSearchPanel from '../components/VisualSearchPanel'
import { tn, useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { apiGet, apiPost } from '../lib/api'
import { API_BASE } from '../lib/endpoints'
import { pageLabel } from '../lib/pageLabel'
import type {
  CollectionsOverview,
  LabelDef,
  Project,
  SearchItem,
  SearchOut,
  SearchPassage,
  SearchReplaceIn,
  SearchReplaceItem,
  SearchReplaceOut,
  SearchReplacePassage,
} from '../lib/types'

const LIMIT = 30
/** The scan is drawn wider than its frame: a whole newspaper page would be unreadable. */
const ZOOM = 1.8

type PlaceItem = {
  page_id: number
  rel_path: string
  pdf_page: number | null
  page_no: string | null
  width: number
  height: number
}

type PlacePassage = {
  box: [number, number, number, number] | null
}

type ReplaceParamsSnapshot = {
  find: string
  replace: string
  case_sensitive: boolean
  whole_word: boolean
  include_tables: boolean
  collection_id: number | 'none' | null
  status: 'all' | 'draft' | 'confirmed'
}

type ConflictPageInfo = {
  page_id: number
  label: string
  expected_revision?: number
  current_revision?: number
}

function isSearchReplaceConflictError(
  err: unknown,
): err is { status: number; code: string; body: string } {
  return (
    err != null &&
    typeof err === 'object' &&
    'status' in err &&
    'code' in err &&
    'body' in err &&
    (err as { status: unknown }).status === 409 &&
    (err as { code: unknown }).code === 'search_replace_conflict' &&
    typeof (err as { body: unknown }).body === 'string'
  )
}

function extractConflictPages(err: unknown): ConflictPageInfo[] {
  if (!isSearchReplaceConflictError(err)) {
    return []
  }
  try {
    const parsed = JSON.parse(err.body) as {
      detail?: { conflicting_pages?: unknown }
    }
    const list = parsed?.detail?.conflicting_pages
    if (!Array.isArray(list)) return []
    return list.filter(
      (item): item is ConflictPageInfo =>
        item != null &&
        typeof item === 'object' &&
        typeof (item as ConflictPageInfo).page_id === 'number' &&
        typeof (item as ConflictPageInfo).label === 'string',
    )
  } catch {
    return []
  }
}

/** The scan with the passage marked, scrolled to it. */
function PagePlace({ item, passage }: { item: PlaceItem; passage: PlacePassage }) {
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
    <ScrollRegion
      ref={frame}
      label={t('common.previewScrollRegion', { page: pageLabel(item) })}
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
    </ScrollRegion>
  )
}

export default function SearchPage() {
  const { t } = useI18n()
  const confirm = useConfirm()
  const projectId = Number(useParams().id)
  const auth = useAuth()
  const [params, setParams] = useSearchParams()
  const q = params.get('q') ?? ''
  const fuzzy = params.get('fuzzy') === '1'
  const parsedCollection = parseCollectionFilter(params.get('collection'))
  const collection = parsedCollection === 'all' ? 'all' : String(parsedCollection)
  const rawStatus = params.get('status')
  const status: 'all' | 'draft' | 'confirmed' =
    rawStatus === 'draft' || rawStatus === 'confirmed' ? rawStatus : 'all'
  const label = (params.get('label') ?? '').trim()
  const rawType = params.get('type')
  const contentType: 'all' | 'text' | 'table' =
    rawType === 'text' || rawType === 'table' ? rawType : 'all'
  const hasActiveFilters =
    collection !== 'all' || status !== 'all' || label !== '' || contentType !== 'all'

  // --- Project edit access (viewers see only read-only search) ---
  const [project, setProject] = useState<Project | null>(null)
  const directCanEdit = auth.phase === 'ready' && (!auth.enabled || auth.user?.role === 'admin')
  useEffect(() => {
    if (auth.phase !== 'ready' || directCanEdit) {
      setProject(null)
      return
    }
    let alive = true
    apiGet<Project>(`/projects/${projectId}`)
      .then((p) => {
        if (alive) setProject(p)
      })
      .catch(() => {
        if (alive) setProject(null)
      })
    return () => {
      alive = false
    }
  }, [projectId, auth.phase, directCanEdit])
  const canEdit =
    directCanEdit || (project ? projectAccess(project, auth)?.can_edit === true : false)

  // --- Mode: Search vs Visual pre-OCR vs Find & Replace ---
  const [mode, setMode] = useState<'search' | 'visual' | 'replace'>('search')
  useEffect(() => {
    if (!canEdit && mode === 'replace') setMode('search')
  }, [canEdit, mode])

  // --- Read-only Search state ---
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
      if (collection !== 'all') query.set('collection_id', collection)
      if (status !== 'all') query.set('status', status)
      if (label) query.set('label', label)
      if (contentType !== 'all') query.set('content_type', contentType)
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
  }, [projectId, q, fuzzy, collection, status, label, contentType])

  const go = (
    nextQ: string,
    nextFuzzy: boolean,
    overrides?: {
      collection?: string
      status?: 'all' | 'draft' | 'confirmed'
      label?: string
      contentType?: 'all' | 'text' | 'table'
    },
  ) => {
    const next = new URLSearchParams()
    const nextCollection = overrides?.collection ?? collection
    const nextStatus = overrides?.status ?? status
    const nextLabel = overrides?.label ?? label
    const nextType = overrides?.contentType ?? contentType
    if (nextQ.trim()) next.set('q', nextQ.trim())
    if (nextFuzzy) next.set('fuzzy', '1')
    if (nextCollection !== 'all') next.set('collection', nextCollection)
    if (nextStatus !== 'all') next.set('status', nextStatus)
    if (nextLabel) next.set('label', nextLabel)
    if (nextType !== 'all') next.set('type', nextType)
    setParams(next)
  }
  const resetFilters = () =>
    go(q, fuzzy, { collection: 'all', status: 'all', label: '', contentType: 'all' })
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    go(text, fuzzy)
  }

  // --- Shared metadata (collections & labels) and Find & Replace state ---
  const [collections, setCollections] = useState<CollectionsOverview | null>(null)
  const [labels, setLabels] = useState<LabelDef[]>([])
  useEffect(() => {
    let alive = true
    setCollections(null)
    setLabels([])
    apiGet<CollectionsOverview>(`/projects/${projectId}/collections`)
      .then((ov) => {
        if (alive && ov && Array.isArray(ov.collections)) setCollections(ov)
      })
      .catch(() => {
        if (alive) setCollections(null)
      })
    apiGet<{ labels: LabelDef[] }>(`/projects/${projectId}/labels`)
      .then((res) => {
        if (alive && res && Array.isArray(res.labels)) setLabels(res.labels)
      })
      .catch(() => {
        if (alive) setLabels([])
      })
    return () => {
      alive = false
    }
  }, [projectId])

  const [findText, setFindText] = useState('')
  const [replaceText, setReplaceText] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [includeTables, setIncludeTables] = useState(false)
  const [collectionFilter, setCollectionFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'draft' | 'confirmed'>('all')
  const [preview, setPreview] = useState<SearchReplaceOut | null>(null)
  const [previewParams, setPreviewParams] = useState<ReplaceParamsSnapshot | null>(null)
  const [checkedIds, setCheckedIds] = useState<Set<number>>(new Set())
  const [activeReplace, setActiveReplace] = useState<{
    item: SearchReplaceItem
    passage: SearchReplacePassage
  } | null>(null)
  const [replaceBusy, setReplaceBusy] = useState<'preview' | 'apply' | null>(null)
  const [replaceError, setReplaceError] = useState<unknown>(null)
  const [appliedSummary, setAppliedSummary] = useState<{
    blocks: number
    pages: number
    replacements: number
  } | null>(null)

  const liveCollectionId = useMemo<number | 'none' | null>(() => {
    if (collectionFilter === 'all') return null
    if (collectionFilter === UNASSIGNED) return 'none'
    const num = Number(collectionFilter)
    return Number.isInteger(num) && num > 0 ? num : null
  }, [collectionFilter])

  const liveReplaceParams = useMemo<ReplaceParamsSnapshot>(
    () => ({
      find: findText,
      replace: replaceText,
      case_sensitive: caseSensitive,
      whole_word: wholeWord,
      include_tables: includeTables,
      collection_id: liveCollectionId,
      status: statusFilter,
    }),
    [
      findText,
      replaceText,
      caseSensitive,
      wholeWord,
      includeTables,
      liveCollectionId,
      statusFilter,
    ],
  )

  const isPreviewStale = useMemo(() => {
    if (!preview || !previewParams) return false
    return (
      liveReplaceParams.find !== previewParams.find ||
      liveReplaceParams.replace !== previewParams.replace ||
      liveReplaceParams.case_sensitive !== previewParams.case_sensitive ||
      liveReplaceParams.whole_word !== previewParams.whole_word ||
      liveReplaceParams.include_tables !== previewParams.include_tables ||
      liveReplaceParams.collection_id !== previewParams.collection_id ||
      liveReplaceParams.status !== previewParams.status
    )
  }, [preview, previewParams, liveReplaceParams])

  const isReplaceConflict = isSearchReplaceConflictError(replaceError)
  const conflictPages = useMemo(() => extractConflictPages(replaceError), [replaceError])

  const runPreview = async (
    e?: SubmitEvent<HTMLFormElement>,
    options?: { preserveSelection?: boolean },
  ) => {
    e?.preventDefault()
    setReplaceBusy('preview')
    setReplaceError(null)
    setAppliedSummary(null)
    const snapshot: ReplaceParamsSnapshot = { ...liveReplaceParams }
    try {
      const payload: SearchReplaceIn = {
        ...snapshot,
        dry_run: true,
      }
      const out = await apiPost<SearchReplaceOut>(`/projects/${projectId}/search/replace`, payload)
      setPreview(out)
      setPreviewParams(snapshot)
      if (options?.preserveSelection) {
        const matchingIds = new Set(out.items.map((item) => item.block_id))
        setCheckedIds((prev) => {
          const kept = new Set<number>()
          for (const id of prev) {
            if (matchingIds.has(id)) kept.add(id)
          }
          return kept
        })
      } else {
        setCheckedIds(new Set(out.items.map((item) => item.block_id)))
      }
      const activeBlockId = options?.preserveSelection ? activeReplace?.item.block_id : undefined
      const preferred =
        activeBlockId != null
          ? out.items.find((item) => item.block_id === activeBlockId && item.passages.length > 0)
          : undefined
      const first = preferred ?? out.items.find((item) => item.passages.length > 0)
      setActiveReplace(first ? { item: first, passage: first.passages[0] } : null)
    } catch (err) {
      setReplaceError(err)
    } finally {
      setReplaceBusy(null)
    }
  }

  const runApply = async () => {
    if (!preview || !previewParams || isPreviewStale || checkedIds.size === 0) return
    const snapshot = previewParams
    const selectedItems = preview.items.filter((item) => checkedIds.has(item.block_id))
    if (selectedItems.length === 0) return
    const selectedPages = new Set(selectedItems.map((item) => item.page_id)).size
    const selectedReplacements = selectedItems.reduce(
      (sum, item) => sum + item.replacement_count,
      0,
    )
    const isDeletion = snapshot.replace === ''
    const pagesText = tn('search.previewSummaryPages', selectedPages)
    const ok = await confirm({
      title: isDeletion
        ? tn('search.confirmDeleteTitle', selectedReplacements)
        : tn('search.confirmApplyTitle', selectedReplacements),
      message: isDeletion
        ? tn('search.confirmDeleteMessage', selectedItems.length, { pages: pagesText })
        : tn('search.confirmApplyMessage', selectedItems.length, { pages: pagesText }),
      acceptLabel: isDeletion ? t('search.confirmDeleteAction') : t('search.confirmApplyAction'),
    })
    if (!ok) return

    setReplaceBusy('apply')
    setReplaceError(null)
    setAppliedSummary(null)
    try {
      const expectedRevisions: Record<number, number> = {}
      for (const item of selectedItems) {
        expectedRevisions[item.page_id] = item.annotation_revision
      }
      const payload: SearchReplaceIn = {
        find: snapshot.find,
        replace: snapshot.replace,
        case_sensitive: snapshot.case_sensitive,
        whole_word: snapshot.whole_word,
        collection_id: snapshot.collection_id,
        status: snapshot.status,
        include_tables: snapshot.include_tables,
        dry_run: false,
        block_ids: selectedItems.map((item) => item.block_id),
        expected_revisions: expectedRevisions,
      }
      const out = await apiPost<SearchReplaceOut>(`/projects/${projectId}/search/replace`, payload)
      setAppliedSummary({ blocks: out.blocks, pages: out.pages, replacements: out.replacements })
      setPreview(null)
      setPreviewParams(null)
      setCheckedIds(new Set())
      setActiveReplace(null)
    } catch (err) {
      setReplaceError(err)
    } finally {
      setReplaceBusy(null)
    }
  }

  const toggleBlock = (blockId: number) => {
    setCheckedIds((prev) => {
      const next = new Set(prev)
      if (next.has(blockId)) next.delete(blockId)
      else next.add(blockId)
      return next
    })
  }

  const selectedStats = useMemo(() => {
    if (!preview) return { blocks: 0, pages: 0, replacements: 0 }
    const pages = new Set<number>()
    let blocks = 0
    let replacements = 0
    for (const item of preview.items) {
      if (!checkedIds.has(item.block_id)) continue
      blocks += 1
      pages.add(item.page_id)
      replacements += item.replacement_count
    }
    return { blocks, pages: pages.size, replacements }
  }, [preview, checkedIds])

  const switchMode = (nextMode: 'search' | 'visual' | 'replace') => {
    if (nextMode === 'replace' && !findText && text.trim()) {
      setFindText(text.trim())
    }
    setMode(nextMode)
  }

  return (
    <div>
      <PageHeader
        title={t('search.title')}
        aux={
          <div
            role="group"
            aria-label={t('search.title')}
            className="inline-flex items-center rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={mode === 'search'}
              onClick={() => switchMode('search')}
              className={`cursor-pointer rounded-[var(--radius-sm)] px-3 py-1 text-[12px] font-medium transition-colors ${
                mode === 'search'
                  ? 'border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] font-semibold text-[color:var(--color-ink)]'
                  : 'border border-transparent text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
              }`}
            >
              {t('search.modeSearch')}
            </button>
            <button
              type="button"
              aria-pressed={mode === 'visual'}
              onClick={() => switchMode('visual')}
              className={`cursor-pointer rounded-[var(--radius-sm)] px-3 py-1 text-xs font-medium transition-colors ${
                mode === 'visual'
                  ? 'border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] font-semibold text-[color:var(--color-ink)]'
                  : 'border border-transparent text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
              }`}
            >
              {t('search.modeVisual')}
            </button>
            {canEdit && (
              <button
                type="button"
                aria-pressed={mode === 'replace'}
                onClick={() => switchMode('replace')}
                className={`cursor-pointer rounded-[var(--radius-sm)] px-3 py-1 text-xs font-medium transition-colors ${
                  mode === 'replace'
                    ? 'border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] font-semibold text-[color:var(--color-ink)]'
                    : 'border border-transparent text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
                }`}
              >
                {t('search.modeReplace')}
              </button>
            )}
          </div>
        }
      />

      {mode === 'visual' ? (
        <VisualSearchPanel projectId={projectId} canEdit={canEdit} />
      ) : mode === 'search' ? (
        <>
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
            <p className="mt-1 max-w-[75ch] text-xs text-[color:var(--color-ink-2)]">
              {t('search.hint')}
            </p>
            <div className="mt-3 flex flex-wrap items-end justify-between gap-3 rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2">
              <div className="flex flex-wrap items-end gap-3">
                <Field label={t('search.collectionFilter')}>
                  <Select
                    ariaLabel={t('search.collectionFilter')}
                    className="fld !w-auto"
                    value={collection}
                    onChange={(v) => go(text, fuzzy, { collection: v })}
                    options={[
                      { value: 'all', label: t('search.allCollections') },
                      ...(collections?.collections ?? []).map((c) => ({
                        value: String(c.id),
                        label: c.name,
                      })),
                      ...((collections?.unassigned?.pages ?? 0) > 0
                        ? [{ value: UNASSIGNED, label: t('collections.none') }]
                        : []),
                    ]}
                  />
                </Field>
                <Field label={t('search.statusFilter')}>
                  <Select
                    ariaLabel={t('search.statusFilter')}
                    className="fld !w-auto"
                    value={status}
                    onChange={(v) =>
                      go(text, fuzzy, {
                        status: v as 'all' | 'draft' | 'confirmed',
                      })
                    }
                    options={[
                      { value: 'all', label: t('search.statusAll') },
                      { value: 'draft', label: t('search.statusDraft') },
                      { value: 'confirmed', label: t('search.statusConfirmed') },
                    ]}
                  />
                </Field>
                <Field label={t('search.labelFilter')}>
                  <Select
                    ariaLabel={t('search.labelFilter')}
                    className="fld !w-auto"
                    value={label}
                    onChange={(v) => go(text, fuzzy, { label: v })}
                    options={[
                      { value: '', label: t('search.allLabels') },
                      ...labels.map((l) => ({
                        value: l.name,
                        label: labelName(l.name),
                      })),
                      ...(label && !labels.some((l) => l.name === label)
                        ? [{ value: label, label: labelName(label) }]
                        : []),
                    ]}
                  />
                </Field>
                <Field label={t('search.contentFilter')}>
                  <Select
                    ariaLabel={t('search.contentFilter')}
                    className="fld !w-auto"
                    value={contentType}
                    onChange={(v) =>
                      go(text, fuzzy, {
                        contentType: v as 'all' | 'text' | 'table',
                      })
                    }
                    options={[
                      { value: 'all', label: t('search.contentAll') },
                      { value: 'text', label: t('search.contentText') },
                      { value: 'table', label: t('search.contentTable') },
                    ]}
                  />
                </Field>
              </div>
              {hasActiveFilters && (
                <button type="button" className="btn btn-sm" onClick={resetFilters}>
                  {t('search.resetFilters')}
                </button>
              )}
            </div>
            <label className="mt-2.5 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-[3px]"
                checked={fuzzy}
                onChange={(e) => go(text, e.target.checked)}
              />
              <span>
                {t('search.fuzzy')}
                <span className="block text-xs text-[color:var(--color-ink-2)]">
                  {t('search.fuzzyHint')}
                </span>
              </span>
            </label>
          </form>
          {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
          {busy && !result && <SkeletonLines lines={4} label={t('search.searching')} />}
          {result && result.items.length === 0 && (
            <div className="flex flex-col items-start gap-2">
              <p role="status" className="text-sm">
                {t('search.none', { q })}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {hasActiveFilters && (
                  <button type="button" className="btn" onClick={resetFilters}>
                    {t('search.resetFilters')}
                  </button>
                )}
                {!fuzzy && (
                  <button type="button" className="btn" onClick={() => go(q, true)}>
                    {t('search.tryFuzzy')}
                  </button>
                )}
              </div>
            </div>
          )}
          {result && result.items.length > 0 && (
            <>
              <p role="status" className="mb-2 text-xs text-[color:var(--color-ink-2)]">
                {tn('search.count', result.blocks, { pages: result.pages })}
              </p>
              <div className="grid items-start gap-6 lg:grid-cols-2">
                {selected && (
                  <aside
                    aria-label={t('search.preview')}
                    className="min-w-0 bg-[color:var(--color-sheet)] pb-2 lg:sticky lg:top-[calc(var(--sticky-header-h,52px)+var(--focus-clearance,12px))] lg:z-10 lg:order-last"
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <span className="mono min-w-0 truncate text-xs">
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
                      <p className="mt-1 text-xs text-[color:var(--color-ink-2)]">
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
                        <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-[color:var(--color-ink-2)]">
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
                            className="block w-full cursor-pointer border-l-2 border-transparent px-2 py-1 text-left text-sm [overflow-wrap:anywhere] hover:bg-[color:var(--color-fill)] aria-pressed:border-[color:var(--color-ink)] aria-pressed:bg-[color:var(--color-fill)]"
                          >
                            {passage.row != null && (
                              <span className="mr-2 text-2xs text-[color:var(--color-ink-2)]">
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
                          <p className="px-2 text-xs text-[color:var(--color-ink-2)]">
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
        </>
      ) : (
        <>
          <form
            onSubmit={runPreview}
            className="mb-4 rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-3"
          >
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[180px] flex-1">
                <Field label={t('search.field')}>
                  <input
                    type="text"
                    maxLength={200}
                    className="fld mono bg-[color:var(--color-sheet)]"
                    value={findText}
                    onChange={(e) => setFindText(e.target.value)}
                  />
                </Field>
              </div>
              <div className="min-w-[180px] flex-1">
                <Field label={t('search.replaceField')}>
                  <input
                    type="text"
                    maxLength={200}
                    className="fld mono bg-[color:var(--color-sheet)]"
                    value={replaceText}
                    onChange={(e) => setReplaceText(e.target.value)}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap items-center gap-3 pb-1.5">
                <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={caseSensitive}
                    onChange={(e) => setCaseSensitive(e.target.checked)}
                  />
                  <span>{t('search.matchCase')}</span>
                </label>
                <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={wholeWord}
                    onChange={(e) => setWholeWord(e.target.checked)}
                  />
                  <span>{t('search.wholeWord')}</span>
                </label>
                <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={includeTables}
                    onChange={(e) => setIncludeTables(e.target.checked)}
                  />
                  <span>{t('search.includeTables')}</span>
                </label>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <Field label={t('search.collectionFilter')}>
                  <Select
                    ariaLabel={t('search.collectionFilter')}
                    className="fld !w-auto"
                    value={collectionFilter}
                    onChange={setCollectionFilter}
                    options={[
                      { value: 'all', label: t('search.allCollections') },
                      ...(collections?.collections ?? []).map((c) => ({
                        value: String(c.id),
                        label: c.name,
                      })),
                      ...((collections?.unassigned.pages ?? 0) > 0
                        ? [{ value: UNASSIGNED, label: t('collections.none') }]
                        : []),
                    ]}
                  />
                </Field>
                <Field label={t('search.statusFilter')}>
                  <Select
                    ariaLabel={t('search.statusFilter')}
                    className="fld !w-auto"
                    value={statusFilter}
                    onChange={(v) => setStatusFilter(v as 'all' | 'draft' | 'confirmed')}
                    options={[
                      { value: 'all', label: t('search.statusAll') },
                      { value: 'draft', label: t('search.statusDraft') },
                      { value: 'confirmed', label: t('search.statusConfirmed') },
                    ]}
                  />
                </Field>
              </div>
              <button type="submit" className="btn" disabled={replaceBusy !== null}>
                {t('search.previewAction')}
              </button>
            </div>
          </form>

          {isPreviewStale && (
            <div
              role="status"
              className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] px-3 py-2 text-[13px] text-[color:var(--color-warn)]"
            >
              <span className="inline-flex items-center gap-2 font-medium">
                <IconWarn size={14} className="shrink-0" />
                <span>{t('search.stalePreviewNotice')}</span>
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={replaceBusy !== null}
                onClick={() => void runPreview()}
              >
                {t('search.refreshPreview')}
              </button>
            </div>
          )}

          {replaceError != null && (
            <div className="mb-3">
              <ErrorNotice
                error={replaceError}
                onDismiss={() => setReplaceError(null)}
                onRetry={
                  isReplaceConflict
                    ? () => void runPreview(undefined, { preserveSelection: true })
                    : undefined
                }
                retrying={replaceBusy === 'preview'}
                retryLabel={isReplaceConflict ? t('search.refreshPreview') : undefined}
              >
                {conflictPages.length > 0 && (
                  <div className="mt-2 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2.5 py-2 text-[12px]">
                    <p className="font-medium text-[color:var(--color-ink)]">
                      {t('search.conflictPagesLabel')}
                    </p>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[color:var(--color-ink-2)]">
                      {conflictPages.map((p) => (
                        <li key={p.page_id} className="mono">
                          {p.label}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </ErrorNotice>
            </div>
          )}

          {appliedSummary && (
            <p
              role="status"
              className="mb-3 rounded-[var(--radius-md)] border border-[color:var(--color-ok-rule)] bg-[color:var(--color-ok-wash)] px-3 py-2 text-sm font-medium text-[color:var(--color-ok)]"
            >
              {tn('search.appliedSummary', appliedSummary.blocks, {
                replacements: appliedSummary.replacements,
                pages: appliedSummary.pages,
              })}
            </p>
          )}

          {replaceBusy === 'preview' && <SkeletonLines lines={4} label={t('search.previewing')} />}
          {replaceBusy === 'apply' && <SkeletonLines lines={4} label={t('search.applying')} />}

          {preview && preview.items.length === 0 && (
            <p role="status" className="text-sm">
              {t('search.previewNone', { find: previewParams?.find ?? '' })}
            </p>
          )}

          {preview && preview.items.length > 0 && (
            <>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <p role="status" className="text-sm text-[color:var(--color-ink-2)]">
                    <span className="font-semibold text-[color:var(--color-ink)]">
                      {tn('search.previewSummaryBlocks', preview.blocks)}
                    </span>
                    {' · '}
                    {tn('search.previewSummaryPages', preview.pages)}
                    {' · '}
                    <span className="font-semibold text-[color:var(--color-ink)]">
                      {tn('search.previewSummaryReplacements', selectedStats.replacements)}
                    </span>
                  </p>
                  <button
                    type="button"
                    className="btn-link-sm text-xs text-[color:var(--color-ink-2)] underline hover:text-[color:var(--color-ink)]"
                    onClick={() =>
                      setCheckedIds(
                        checkedIds.size === preview.items.length
                          ? new Set()
                          : new Set(preview.items.map((item) => item.block_id)),
                      )
                    }
                  >
                    {checkedIds.size === preview.items.length
                      ? t('search.deselectAll')
                      : t('search.selectAll')}
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={checkedIds.size === 0 || replaceBusy !== null || isPreviewStale}
                  onClick={() => void runApply()}
                >
                  {tn('search.applyAction', selectedStats.blocks)}
                </button>
              </div>

              {preview.truncated && (
                <p className="mb-3 text-xs text-[color:var(--color-warn)]">
                  {t('search.previewTruncated', {
                    shown: preview.items.length,
                    total: preview.blocks,
                  })}
                </p>
              )}

              <div className="grid grid-cols-1 overflow-hidden rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] lg:grid-cols-12">
                <div className="min-w-0 divide-y divide-[color:var(--color-rule)] border-b border-[color:var(--color-rule)] lg:col-span-7 lg:border-b-0 lg:border-r">
                  {preview.items.map((item) => {
                    const isChecked = checkedIds.has(item.block_id)
                    const isActive = activeReplace?.item.block_id === item.block_id
                    return (
                      <div
                        key={item.block_id}
                        className={`flex items-start gap-3 p-3 transition-colors ${
                          isActive
                            ? 'border-l-2 border-l-[color:var(--color-sig)] bg-[color:var(--color-fill)]'
                            : 'border-l-2 border-l-transparent hover:bg-[color:var(--color-fill)]/60'
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="mt-1 shrink-0"
                          checked={isChecked}
                          aria-label={t('search.selectBlock', { id: item.block_id })}
                          onChange={() => toggleBlock(item.block_id)}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 text-xs text-[color:var(--color-ink-2)]">
                              <span className="mono font-medium text-[color:var(--color-ink)] [overflow-wrap:anywhere]">
                                {pageLabel(item)}
                              </span>
                              <span className="rounded border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-1.5 py-0.5 text-2xs">
                                {item.is_table ? t('search.tableBadge') : labelName(item.label)}
                              </span>
                              {item.draft && <Badge tone="warn">{t('search.draft')}</Badge>}
                            </div>
                            <span className="text-2xs text-[color:var(--color-ink-2)]">
                              {tn('search.matchCount', item.replacement_count)}
                            </span>
                          </div>
                          {item.passages.map((passage, idx) => (
                            <button
                              key={idx}
                              type="button"
                              aria-pressed={activeReplace?.passage === passage}
                              onClick={() => setActiveReplace({ item, passage })}
                              className="block w-full cursor-pointer py-0.5 text-left text-sm leading-relaxed text-[color:var(--color-ink)] [overflow-wrap:anywhere]"
                            >
                              {passage.row != null && (
                                <span className="mr-2 text-2xs text-[color:var(--color-ink-2)]">
                                  {t('search.tableRow', { n: passage.row + 1 })}
                                </span>
                              )}
                              {passage.segments.map((s, k) =>
                                s.hit ? (
                                  <span key={k}>
                                    <del className="diff-del px-1">{s.text}</del>
                                    {s.replacement != null && s.replacement !== '' && (
                                      <ins className="diff-ins ml-0.5 px-1 font-medium">
                                        {s.replacement}
                                      </ins>
                                    )}
                                  </span>
                                ) : (
                                  <span key={k}>{s.text}</span>
                                ),
                              )}
                            </button>
                          ))}
                          {item.passage_count > item.passages.length && (
                            <p className="mt-0.5 text-xs text-[color:var(--color-ink-2)]">
                              {tn('search.morePassages', item.passage_count - item.passages.length)}
                            </p>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
                {activeReplace && (
                  <aside
                    aria-label={t('search.preview')}
                    className="flex min-w-0 flex-col bg-[color:var(--color-fill)]/50 lg:col-span-5"
                  >
                    <div className="flex flex-col lg:sticky lg:top-[calc(var(--sticky-header-h,52px)+var(--focus-clearance,12px))]">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2">
                        <span className="mono min-w-0 truncate text-xs font-medium">
                          {pageLabel(activeReplace.item)}
                        </span>
                        <Link
                          className="btn btn-sm no-underline"
                          to={projectPath(projectId, 'studio', {
                            page: activeReplace.item.page_id,
                            block: activeReplace.item.block_id,
                          })}
                        >
                          {t('search.openStudio')}
                        </Link>
                      </div>
                      <div className="p-3">
                        <PagePlace item={activeReplace.item} passage={activeReplace.passage} />
                        {!activeReplace.passage.box && (
                          <p className="mt-1 text-xs text-[color:var(--color-ink-2)]">
                            {t('search.noBox')}
                          </p>
                        )}
                      </div>
                    </div>
                  </aside>
                )}
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
