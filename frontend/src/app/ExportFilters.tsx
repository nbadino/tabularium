import { useCallback, useId, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { TAG_TYPES } from '../lib/standoff'
import type { BlockTagType } from '../lib/types'

export const EXPORT_REGION_LABELS = [
  'Text',
  'Title',
  'Table',
  'Section-header',
  'List-item',
  'Note',
  'Page-header',
  'Headline',
  'Formula',
] as const

export const INLINE_TAG_FORMATS: ReadonlySet<string> = new Set(['page_zip', 'tei_xml', 'docx'])

export function supportsInlineTags(format: string): boolean {
  return INLINE_TAG_FORMATS.has(format)
}

export type TagMode = 'all' | 'selected' | 'none'

export interface ExportPageOption {
  id: number
  rel_path: string
  pdf_page?: number | null
}

export interface ExportFilterParams {
  pageSelectionMode: 'all' | 'custom'
  selectedPageIds: number[]
  excludedLabels: string[]
  tagMode: TagMode
  selectedTagTypes: BlockTagType[]
  supportsInlineTags?: boolean
  isDocx: boolean
  pageBreaks: boolean
  lineBreaks: boolean
  includePageHeaders: boolean
}

export function formatExportSize(bytes: number, locale: string): string {
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(mb)} MB`
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.max(1, bytes / 1024))} KB`
}

export function appendExportFilterParams(query: URLSearchParams, state: ExportFilterParams): void {
  if (state.pageSelectionMode === 'custom' && state.selectedPageIds.length > 0) {
    query.set('page_ids', state.selectedPageIds.join(','))
  }
  // What is left out, not what is kept: the project has classes this list does not offer.
  if (state.excludedLabels.length > 0) {
    query.set('exclude_labels', state.excludedLabels.join(','))
  }
  if (state.supportsInlineTags !== false && state.tagMode !== 'all') {
    query.set('tag_mode', state.tagMode)
    if (state.tagMode === 'selected' && state.selectedTagTypes.length > 0) {
      query.set('tag_types', state.selectedTagTypes.join(','))
    }
  }
  if (state.isDocx) {
    if (!state.pageBreaks) query.set('page_breaks', 'false')
    if (state.lineBreaks) query.set('line_breaks', 'true')
    if (!state.includePageHeaders) query.set('include_page_headers', 'false')
  }
}

export function useExportFilters(matchingPages: ExportPageOption[]) {
  const [pageSelectionMode, setPageSelectionMode] = useState<'all' | 'custom'>('all')
  const [selectedPageIds, setSelectedPageIds] = useState<Set<number>>(() => new Set())
  const [pickerOpen, setPickerOpen] = useState(false)
  const [availableLabels, setLabels] = useState<readonly string[]>(EXPORT_REGION_LABELS)
  const availableLabelsRef = useRef<readonly string[]>(EXPORT_REGION_LABELS)
  const [selectedLabels, setSelectedLabels] = useState<Set<string>>(
    () => new Set(EXPORT_REGION_LABELS),
  )
  const [tagMode, setTagMode] = useState<TagMode>('all')
  const [selectedTagTypes, setSelectedTagTypes] = useState<Set<BlockTagType>>(
    () => new Set(TAG_TYPES),
  )
  const [pageBreaks, setPageBreaks] = useState(true)
  const [lineBreaks, setLineBreaks] = useState(false)
  const [includePageHeaders, setIncludePageHeaders] = useState(true)

  /** Replaces the classes on offer: everything is selected but what was already left out. */
  const setAvailableLabels = useCallback((nextLabels: readonly string[]) => {
    const prevLabels = availableLabelsRef.current
    availableLabelsRef.current = nextLabels
    setLabels(nextLabels)
    setSelectedLabels((prev) => {
      const prevExcluded = new Set(prevLabels.filter((label) => !prev.has(label)))
      const nextSelected = new Set(nextLabels.filter((label) => !prevExcluded.has(label)))
      return nextSelected.size > 0 ? nextSelected : new Set(nextLabels)
    })
  }, [])

  const matchingSelectedIds = useMemo(
    () => matchingPages.filter((p) => selectedPageIds.has(p.id)).map((p) => p.id),
    [matchingPages, selectedPageIds],
  )

  const activeTagCount =
    tagMode === 'none' ? 0 : tagMode === 'all' ? TAG_TYPES.length : selectedTagTypes.size

  const handlePageModeChange = (next: 'all' | 'custom') => {
    setPageSelectionMode(next)
    if (next === 'custom' && matchingSelectedIds.length === 0) {
      setSelectedPageIds(new Set(matchingPages.map((p) => p.id)))
    }
    if (next === 'all') setPickerOpen(false)
  }

  const togglePage = (id: number) => {
    setSelectedPageIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleLabel = (label: string) => {
    setSelectedLabels((prev) => {
      const next = new Set(prev)
      if (next.has(label)) {
        if (availableLabels.filter((l) => next.has(l)).length > 1) next.delete(label)
      } else {
        next.add(label)
      }
      return next
    })
  }

  const toggleTagType = (tagType: BlockTagType) => {
    setSelectedTagTypes((prev) => {
      const next = new Set(prev)
      if (next.has(tagType)) next.delete(tagType)
      else next.add(tagType)
      return next
    })
  }

  const togglePicker = () => setPickerOpen((open) => !open)

  const selectAllPages = () => setSelectedPageIds(new Set(matchingPages.map((p) => p.id)))

  const clearPages = () => setSelectedPageIds(new Set())

  const appendFilterParams = (query: URLSearchParams, isDocx: boolean, canFilterTags = true) => {
    appendExportFilterParams(query, {
      pageSelectionMode,
      selectedPageIds: matchingSelectedIds,
      excludedLabels: availableLabels.filter((l) => !selectedLabels.has(l)),
      tagMode,
      supportsInlineTags: canFilterTags,
      selectedTagTypes: TAG_TYPES.filter((tt) => selectedTagTypes.has(tt)),
      isDocx,
      pageBreaks,
      lineBreaks,
      includePageHeaders,
    })
  }

  return {
    pageSelectionMode,
    selectedPageIds,
    pickerOpen,
    availableLabels,
    setAvailableLabels,
    selectedLabels,
    tagMode,
    selectedTagTypes,
    pageBreaks,
    lineBreaks,
    includePageHeaders,
    matchingSelectedIds,
    activeTagCount,
    handlePageModeChange,
    togglePage,
    toggleLabel,
    toggleTagType,
    togglePicker,
    selectAllPages,
    clearPages,
    setTagMode,
    setPageBreaks,
    setLineBreaks,
    setIncludePageHeaders,
    appendFilterParams,
  }
}

export function ExportPagePicker({
  pages,
  mode,
  selectedIds,
  pickerOpen,
  disabled,
  onModeChange,
  onTogglePicker,
  onTogglePage,
  onSelectAll,
  onClear,
}: {
  pages: ExportPageOption[]
  mode: 'all' | 'custom'
  selectedIds: Set<number>
  pickerOpen: boolean
  disabled: boolean
  onModeChange: (mode: 'all' | 'custom') => void
  onTogglePicker: () => void
  onTogglePage: (id: number) => void
  onSelectAll: () => void
  onClear: () => void
}) {
  const { t } = useI18n()
  const pickerListId = useId()
  const selectedCount = pages.filter((p) => selectedIds.has(p.id)).length

  return (
    <div className="space-y-2">
      <div
        role="group"
        aria-label={t('project.export.selectPages')}
        className="inline-flex w-full rounded-[var(--radius-md)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] p-0.5"
      >
        <button
          type="button"
          disabled={disabled}
          aria-pressed={mode === 'all'}
          onClick={() => onModeChange('all')}
          className={`flex-1 rounded-[var(--radius-sm)] px-2.5 py-1 text-[12px] font-medium transition-colors ${
            mode === 'all'
              ? 'border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] text-[color:var(--color-ink)] shadow-xs'
              : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
          }`}
        >
          {t('project.export.allMatching')}
        </button>
        <button
          type="button"
          disabled={disabled || pages.length === 0}
          aria-pressed={mode === 'custom'}
          onClick={() => onModeChange('custom')}
          className={`flex-1 rounded-[var(--radius-sm)] px-2.5 py-1 text-[12px] font-medium transition-colors ${
            mode === 'custom'
              ? 'border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] text-[color:var(--color-ink)] shadow-xs'
              : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
          }`}
        >
          {t('project.export.selectPages')}
        </button>
      </div>

      {mode === 'custom' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] tabular-nums text-[color:var(--color-ink-2)]">
              {t('project.export.selectedPagesCount', {
                selected: selectedCount,
                total: pages.length,
              })}
            </span>
            <button
              type="button"
              disabled={disabled}
              aria-expanded={pickerOpen}
              aria-controls={pickerOpen ? pickerListId : undefined}
              onClick={onTogglePicker}
              className="rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] px-2.5 py-1 text-[12px] font-medium text-[color:var(--color-ink)] transition-colors hover:bg-[color:var(--color-fill)]"
            >
              {pickerOpen ? t('project.export.hidePages') : t('project.export.choosePages')}
            </button>
          </div>

          {pickerOpen && (
            <div
              id={pickerListId}
              className="rounded-[var(--radius-md)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)]"
            >
              <div className="flex items-center justify-end gap-3 border-b border-[color:var(--color-rule)] px-2.5 py-1.5 text-[11px]">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={onSelectAll}
                  className="font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]"
                >
                  {t('project.export.selectAll')}
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={onClear}
                  className="font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]"
                >
                  {t('project.export.clearSelection')}
                </button>
              </div>
              <div className="max-h-36 divide-y divide-[color:var(--color-rule)] overflow-y-auto">
                {pages.map((page) => {
                  const checked = selectedIds.has(page.id)
                  const display =
                    page.pdf_page != null
                      ? `p. ${page.pdf_page + 1} · ${page.rel_path}`
                      : page.rel_path
                  return (
                    <label
                      key={page.id}
                      className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-[12px] text-[color:var(--color-ink)] hover:bg-[color:var(--color-fill)]"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => onTogglePage(page.id)}
                      />
                      <span className="truncate">{display}</span>
                    </label>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function ExportContentFilters({
  labels = EXPORT_REGION_LABELS,
  selectedLabels,
  supportsInlineTags: inlineTagsSupported = true,
  tagMode,
  selectedTagTypes,
  disabled,
  onToggleLabel,
  onTagModeChange,
  onToggleTagType,
}: {
  labels?: readonly string[]
  selectedLabels: Set<string>
  supportsInlineTags?: boolean
  tagMode: TagMode
  selectedTagTypes: Set<BlockTagType>
  disabled: boolean
  onToggleLabel: (label: string) => void
  onTagModeChange: (mode: TagMode) => void
  onToggleTagType: (tagType: BlockTagType) => void
}) {
  const { t } = useI18n()
  const regionTypesId = useId()
  const inlineTagsId = useId()

  return (
    <div className="space-y-3 border-t border-[color:var(--color-rule)] pt-4">
      <div className="text-[13px] font-semibold text-[color:var(--color-ink)]">
        {t('project.export.contentFilters')}
      </div>

      {/* Region types */}
      <div className="space-y-1.5">
        <div id={regionTypesId} className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
          {t('project.export.regionTypes')}
        </div>
        <div role="group" aria-labelledby={regionTypesId} className="flex flex-wrap gap-1.5">
          {labels.map((label) => {
            const active = selectedLabels.has(label)
            return (
              <button
                key={label}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => onToggleLabel(label)}
                className={`rounded-[var(--radius-sm)] border px-2 py-1 text-[12px] transition-colors ${
                  active
                    ? 'border-[color:var(--color-ink)] bg-[color:var(--color-fill)] font-medium text-[color:var(--color-ink)]'
                    : 'border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
                }`}
              >
                {labelName(label)}
              </button>
            )
          })}
        </div>
      </div>

      {/* Inline standoff tags */}
      {inlineTagsSupported ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span
              id={inlineTagsId}
              className="text-[12px] font-medium text-[color:var(--color-ink-2)]"
            >
              {t('project.export.inlineTags')}
            </span>
            <div
              role="group"
              aria-labelledby={inlineTagsId}
              className="inline-flex rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] p-0.5"
            >
              {(
                [
                  ['all', 'project.export.tagModeAll'],
                  ['selected', 'project.export.tagModeSelected'],
                  ['none', 'project.export.tagModeNone'],
                ] as const
              ).map(([value, key]) => (
                <button
                  key={value}
                  type="button"
                  disabled={disabled}
                  aria-pressed={tagMode === value}
                  onClick={() => onTagModeChange(value)}
                  className={`rounded-[var(--radius-sm)] px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    tagMode === value
                      ? 'border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] text-[color:var(--color-ink)] shadow-xs'
                      : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
                  }`}
                >
                  {t(key)}
                </button>
              ))}
            </div>
          </div>

          {tagMode === 'selected' && (
            <div
              role="group"
              aria-labelledby={inlineTagsId}
              className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-0.5 sm:grid-cols-3"
            >
              {TAG_TYPES.map((tagType) => (
                <label
                  key={tagType}
                  className="flex cursor-pointer items-center gap-1.5 text-[12px] text-[color:var(--color-ink)]"
                >
                  <input
                    type="checkbox"
                    checked={selectedTagTypes.has(tagType)}
                    disabled={disabled}
                    onChange={() => onToggleTagType(tagType)}
                  />
                  <span>{t(`tags.type.${tagType}`)}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
            {t('project.export.inlineTags')}
          </div>
          <p className="rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px] leading-snug text-[color:var(--color-ink-2)]">
            {t('project.export.inlineTagsUnsupported')}
          </p>
        </div>
      )}
    </div>
  )
}

export function ExportDocxOptions({
  pageBreaks,
  lineBreaks,
  includePageHeaders,
  disabled,
  onPageBreaksChange,
  onLineBreaksChange,
  onIncludePageHeadersChange,
}: {
  pageBreaks: boolean
  lineBreaks: boolean
  includePageHeaders: boolean
  disabled: boolean
  onPageBreaksChange: (value: boolean) => void
  onLineBreaksChange: (value: boolean) => void
  onIncludePageHeadersChange: (value: boolean) => void
}) {
  const { t } = useI18n()

  return (
    <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
      <legend className="w-full border-t border-[color:var(--color-rule)] p-0 pt-4 text-[13px] font-semibold text-[color:var(--color-ink)]">
        {t('project.export.docxLayout')}
      </legend>
      <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[color:var(--color-ink)]">
        <input
          type="checkbox"
          checked={pageBreaks}
          disabled={disabled}
          onChange={(e) => onPageBreaksChange(e.target.checked)}
        />
        <span>{t('project.export.docxPageBreaks')}</span>
      </label>
      <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[color:var(--color-ink)]">
        <input
          type="checkbox"
          checked={lineBreaks}
          disabled={disabled}
          onChange={(e) => onLineBreaksChange(e.target.checked)}
        />
        <span>{t('project.export.docxLineBreaks')}</span>
      </label>
      <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[color:var(--color-ink)]">
        <input
          type="checkbox"
          checked={includePageHeaders}
          disabled={disabled}
          onChange={(e) => onIncludePageHeadersChange(e.target.checked)}
        />
        <span>{t('project.export.docxPageHeaders')}</span>
      </label>
    </fieldset>
  )
}
