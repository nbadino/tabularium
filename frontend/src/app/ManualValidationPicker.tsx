import { useMemo, useState } from 'react'
import { useI18n } from '../i18n'
import type { CollectionsOverview, PageItem } from '../lib/types'
import { IconChevron, IconSearch } from './icons'
import { Notice, Select } from './ui'

function formatPageLabel(page: PageItem, collectionName: string | null): string {
  const parts: string[] = []
  const pageTag = page.page_no
    ? `p.${page.page_no}`
    : page.rel_path.split('/').pop() || `#${page.id}`
  parts.push(pageTag)
  const issue = page.issue_no || page.issue_date
  if (issue) parts.push(issue)
  if (collectionName) parts.push(collectionName)
  return parts.join(' · ')
}

export default function ManualValidationPicker({
  eligiblePages,
  validationIds,
  onChangeValidationIds,
  collections,
  goldExcludedCount,
  filteredOutCount,
}: {
  eligiblePages: PageItem[]
  validationIds: number[]
  onChangeValidationIds: (next: number[]) => void
  collections: CollectionsOverview | null
  goldExcludedCount: number
  filteredOutCount: number
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [checkedTrain, setCheckedTrain] = useState<number[]>([])
  const [assignCollection, setAssignCollection] = useState('')

  const collectionNames = useMemo(() => {
    const map = new Map<number, string>()
    for (const c of collections?.collections ?? []) {
      map.set(c.id, c.name)
    }
    return map
  }, [collections])

  const valSet = useMemo(() => new Set(validationIds), [validationIds])

  const { trainPages, valPages } = useMemo(() => {
    const train: PageItem[] = []
    const val: PageItem[] = []
    for (const p of eligiblePages) {
      if (valSet.has(p.id)) val.push(p)
      else train.push(p)
    }
    return { trainPages: train, valPages: val }
  }, [eligiblePages, valSet])

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const matchesQuery = (page: PageItem) => {
    if (!normalizedQuery) return true
    const colName =
      page.collection_id != null ? (collectionNames.get(page.collection_id) ?? '') : ''
    const haystack = [
      page.page_no ?? '',
      page.rel_path,
      page.issue_no ?? '',
      page.issue_date ?? '',
      colName,
      String(page.id),
    ]
      .join(' ')
      .toLocaleLowerCase()
    return haystack.includes(normalizedQuery)
  }

  const visibleTrain = useMemo(
    () => trainPages.filter(matchesQuery),
    [trainPages, normalizedQuery, collectionNames],
  )
  const visibleVal = useMemo(
    () => valPages.filter(matchesQuery),
    [valPages, normalizedQuery, collectionNames],
  )

  const moveToValidation = (ids: number[]) => {
    if (ids.length === 0) return
    const next = new Set(validationIds)
    for (const id of ids) next.add(id)
    onChangeValidationIds(Array.from(next))
    setCheckedTrain((prev) => prev.filter((id) => !next.has(id)))
  }

  const moveToTraining = (id: number) => {
    onChangeValidationIds(validationIds.filter((x) => x !== id))
  }

  const toggleCheckedTrain = (id: number) => {
    setCheckedTrain((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const handleAssignCollection = (value: string) => {
    setAssignCollection('')
    if (!value) return
    const matching =
      value === 'none'
        ? eligiblePages.filter((p) => p.collection_id == null)
        : eligiblePages.filter((p) => p.collection_id === Number(value))
    moveToValidation(matching.map((p) => p.id))
  }

  const hasCollections = (collections?.collections.length ?? 0) > 0
  const activeCheckedTrain = checkedTrain.filter((id) => !valSet.has(id))

  return (
    <div className="mt-3 space-y-3">
      {/* Compact filter & collection assignment toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex items-center">
            <IconSearch
              size={13}
              className="pointer-events-none absolute left-2.5 text-[color:var(--color-ink-3)]"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('dataset.manualFilterPlaceholder')}
              aria-label={t('dataset.manualFilterLabel')}
              className="fld w-56 !pl-8 text-[12px]"
            />
          </div>

          {hasCollections && collections && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[12px] text-[color:var(--color-ink-2)]">
                {t('dataset.manualAssignCollection')}
              </span>
              <Select
                value={assignCollection}
                onChange={handleAssignCollection}
                ariaLabel={t('dataset.manualAssignCollection')}
                className="fld min-w-[180px]"
                options={[
                  { value: '', label: t('dataset.manualAssignCollectionPlaceholder') },
                  ...collections.collections.map((c) => ({
                    value: String(c.id),
                    label: c.name,
                  })),
                  ...(collections.unassigned.pages > 0
                    ? [{ value: 'none', label: t('collections.none') }]
                    : []),
                ]}
              />
            </div>
          )}
        </div>

        <div className="mono text-[12px] text-[color:var(--color-ink-2)]">
          {t('dataset.manualCounts', { train: trainPages.length, val: valPages.length })}
          {goldExcludedCount > 0 && (
            <> · {t('dataset.manualGoldExcluded', { n: goldExcludedCount })}</>
          )}
        </div>
      </div>

      {filteredOutCount > 0 && (
        <Notice tone="warn">{t('dataset.manualFilteredWarn', { n: filteredOutCount })}</Notice>
      )}

      {/* Two-column Training set / Validation set transfer list */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2" data-testid="manual-validation-picker">
        {/* Left column: Training set */}
        <div className="overflow-hidden border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
          <div className="flex items-center justify-between gap-2 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2">
            <span className="text-[12px] font-semibold">
              {t('dataset.manualTrainHeader', { n: trainPages.length })}
            </span>
            {activeCheckedTrain.length > 0 && (
              <button
                type="button"
                onClick={() => moveToValidation(activeCheckedTrain)}
                className="btn btn-sm !py-0.5 text-[11px]"
              >
                {t('dataset.manualMoveSelected', { n: activeCheckedTrain.length })}
              </button>
            )}
          </div>
          {visibleTrain.length === 0 ? (
            <p className="px-3 py-4 text-[12px] text-[color:var(--color-ink-2)]">
              {t('dataset.manualTrainEmpty')}
            </p>
          ) : (
            <ul className="max-h-72 divide-y divide-[color:var(--color-rule)] overflow-y-auto">
              {visibleTrain.map((page) => {
                const colName =
                  page.collection_id != null
                    ? (collectionNames.get(page.collection_id) ?? null)
                    : null
                const label = formatPageLabel(page, colName)
                return (
                  <li
                    key={page.id}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-[color:var(--color-fill)]"
                  >
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-[12px]">
                      <input
                        type="checkbox"
                        checked={activeCheckedTrain.includes(page.id)}
                        onChange={() => toggleCheckedTrain(page.id)}
                      />
                      <span className="truncate">{label}</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => moveToValidation([page.id])}
                      aria-label={t('dataset.manualMoveToVal', { page: label })}
                      title={t('dataset.manualMoveToVal', { page: label })}
                      className="shrink-0 p-1 text-[color:var(--color-ink-3)] hover:text-[color:var(--color-ink)]"
                    >
                      <IconChevron size={13} className="-rotate-90" />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {/* Right column: Validation set */}
        <div className="overflow-hidden border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
          <div className="flex items-center justify-between gap-2 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2">
            <span className="text-[12px] font-semibold">
              {t('dataset.manualValHeader', { n: valPages.length })}
            </span>
          </div>
          {visibleVal.length === 0 ? (
            <p className="px-3 py-4 text-[12px] text-[color:var(--color-ink-2)]">
              {t('dataset.manualValEmpty')}
            </p>
          ) : (
            <ul className="max-h-72 divide-y divide-[color:var(--color-rule)] overflow-y-auto">
              {visibleVal.map((page) => {
                const colName =
                  page.collection_id != null
                    ? (collectionNames.get(page.collection_id) ?? null)
                    : null
                const label = formatPageLabel(page, colName)
                return (
                  <li
                    key={page.id}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-[color:var(--color-fill)]"
                  >
                    <span className="min-w-0 flex-1 truncate text-[12px]">{label}</span>
                    <button
                      type="button"
                      onClick={() => moveToTraining(page.id)}
                      aria-label={t('dataset.manualMoveToTrain', { page: label })}
                      title={t('dataset.manualMoveToTrain', { page: label })}
                      className="shrink-0 p-1 text-[color:var(--color-ink-3)] hover:text-[color:var(--color-ink)]"
                    >
                      <IconChevron size={13} className="rotate-90" />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}
