import { useMemo, useState } from 'react'
import { useI18n } from '../i18n'
import { apiDownloadFile } from '../lib/api'
import { saveBlob } from '../lib/saveBlob'
import { TAG_TYPES } from '../lib/standoff'
import type { BlockTagType, RecognitionRun } from '../lib/types'
import { UNASSIGNED, useCollections } from './collections'
import {
  appendExportFilterParams,
  EXPORT_REGION_LABELS,
  ExportContentFilters,
  ExportDocxOptions,
  type ExportPageOption,
  ExportPagePicker,
  type TagMode,
} from './ExportFilters'
import { Module, Select } from './ui'

export const RUN_STANDARD_FORMATS = [
  { key: 'pdf', ext: 'pdf' },
  { key: 'markdown', ext: 'md' },
  { key: 'text', ext: 'txt' },
  { key: 'csv', ext: 'csv' },
  { key: 'json', ext: 'json' },
  { key: 'docx', ext: 'docx' },
] as const

export const RUN_ARCHIVAL_FORMATS = [
  { key: 'page_zip', ext: 'zip' },
  { key: 'alto_zip', ext: 'zip' },
  { key: 'tei_xml', ext: 'xml' },
] as const

/** The formats, most useful first. The key is the API `format`. */
export const EXPORT_FORMATS = [...RUN_STANDARD_FORMATS, ...RUN_ARCHIVAL_FORMATS] as const

export type ExportFormat = (typeof EXPORT_FORMATS)[number]['key']
type Scope = 'reviewed' | 'raw'

const FORMAT_KEY = 'tabularium.export.format'

function rememberedFormat(): ExportFormat {
  try {
    const saved = localStorage.getItem(FORMAT_KEY)
    const known = EXPORT_FORMATS.find((format) => format.key === saved)
    if (known) return known.key
  } catch {
    // Storage may be unavailable (private window): the default still works.
  }
  return 'pdf'
}

function rememberFormat(format: ExportFormat) {
  try {
    localStorage.setItem(FORMAT_KEY, format)
  } catch {
    // Not remembering the choice is harmless.
  }
}

function formatSize(bytes: number, locale: string): string {
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(mb)} MB`
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.max(1, bytes / 1024))} KB`
}

/**
 * Export of one recognition run: pick a format, pick which text and filters, download.
 * One button, named after the file it produces.
 */
export function RunExport({
  run,
  busyRun,
  primary,
  onError,
}: {
  run: RecognitionRun
  /** The run is still going: its text is not final yet. */
  busyRun: boolean
  /** Export is the main action of the screen (nothing left to check). */
  primary: boolean
  onError: (error: unknown) => void
}) {
  const { t, locale } = useI18n()
  const { overview } = useCollections(run.project_id)
  const [format, setFormat] = useState<ExportFormat>(rememberedFormat)
  const [scope, setScope] = useState<Scope>('reviewed')
  const [collection, setCollection] = useState('all')
  const [pageSelectionMode, setPageSelectionMode] = useState<'all' | 'custom'>('all')
  const [selectedPageIds, setSelectedPageIds] = useState<Set<number>>(() => new Set())
  const [pickerOpen, setPickerOpen] = useState(false)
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
  // null when idle; the bytes received so far while downloading.
  const [received, setReceived] = useState<number | null>(null)
  const ext = EXPORT_FORMATS.find((item) => item.key === format)?.ext ?? format
  const allCollections = overview?.collections ?? []
  const runItems = run.items
  const collections =
    runItems && runItems.length > 0
      ? allCollections.filter((c) => runItems.some((item) => item.collection_id === c.id))
      : allCollections
  const showUnassigned =
    !runItems || runItems.length === 0 || runItems.some((item) => item.collection_id == null)
  const hasCollectionPicker = collections.length > 0 && (collections.length > 1 || showUnassigned)

  const matchingPages: ExportPageOption[] = useMemo(() => {
    if (!runItems || runItems.length === 0) return []
    const scoped =
      collection === 'all'
        ? runItems
        : collection === UNASSIGNED
          ? runItems.filter((item) => item.collection_id == null)
          : runItems.filter((item) => item.collection_id === Number(collection))
    return scoped.map((item) => ({
      id: item.page_id,
      rel_path: item.rel_path,
      pdf_page: item.pdf_page,
    }))
  }, [runItems, collection])

  const matchingSelectedIds = useMemo(
    () => matchingPages.filter((p) => selectedPageIds.has(p.id)).map((p) => p.id),
    [matchingPages, selectedPageIds],
  )
  const activeCount =
    matchingPages.length > 0
      ? pageSelectionMode === 'custom'
        ? matchingSelectedIds.length
        : matchingPages.length
      : run.total_pages

  const pick = (next: ExportFormat) => {
    setFormat(next)
    rememberFormat(next)
  }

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
        if (next.size > 1) next.delete(label)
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

  const download = async () => {
    setReceived(0)
    try {
      const query = new URLSearchParams({ scope, format })
      if (collection !== 'all') query.set('collection', collection)
      appendExportFilterParams(query, {
        pageSelectionMode,
        selectedPageIds: matchingSelectedIds,
        excludedLabels: EXPORT_REGION_LABELS.filter((l) => !selectedLabels.has(l)),
        tagMode,
        selectedTagTypes: TAG_TYPES.filter((tt) => selectedTagTypes.has(tt)),
        isDocx: format === 'docx',
        pageBreaks,
        lineBreaks,
        includePageHeaders,
      })
      const { blob, filename } = await apiDownloadFile(
        `/projects/${run.project_id}/recognition-runs/${run.id}/export?${query}`,
        setReceived,
      )
      saveBlob(blob, filename ?? `tabularium-run-${run.id}.${ext}`)
    } catch (error) {
      onError(error)
    } finally {
      setReceived(null)
    }
  }

  const busy = received !== null
  const activeTagCount =
    tagMode === 'none' ? 0 : tagMode === 'all' ? TAG_TYPES.length : selectedTagTypes.size

  const renderFormatItem = (item: (typeof EXPORT_FORMATS)[number]) => (
    <label key={item.key} className="flex items-start gap-2 text-[13px]">
      <input
        type="radio"
        name={`export-format-${run.id}`}
        className="mt-[3px]"
        checked={format === item.key}
        onChange={() => pick(item.key)}
      />
      <span className="min-w-0">
        <b className="font-semibold">{t(`recognition.export.${item.key}`)}</b>
        <span className="mono ml-1.5 text-[11px] text-[color:var(--color-ink-3)]">.{item.ext}</span>
        <span className="block text-[12px] text-[color:var(--color-ink-2)]">
          {t(`recognition.export.${item.key}Hint`)}
        </span>
      </span>
    </label>
  )

  return (
    <Module tab={t('recognition.export.title')}>
      <div className="grid gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,3fr)_minmax(18rem,2fr)]">
        <fieldset className="min-w-0 space-y-4" disabled={busy}>
          <legend className="lbl">{t('recognition.export.format')}</legend>

          <div className="space-y-2">
            <div className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
              {t('project.export.standardFormats')}
            </div>
            <div className="space-y-2">{RUN_STANDARD_FORMATS.map(renderFormatItem)}</div>
          </div>

          <div className="space-y-2 border-t border-[color:var(--color-rule)] pt-3">
            <div className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
              {t('project.export.archivalXml')}
            </div>
            <div className="space-y-2">{RUN_ARCHIVAL_FORMATS.map(renderFormatItem)}</div>
          </div>
        </fieldset>

        <div className="min-w-0 space-y-4">
          <fieldset disabled={busy}>
            <legend className="lbl">{t('recognition.export.version')}</legend>
            <div className="space-y-2">
              {(['reviewed', 'raw'] as const).map((value) => (
                <label key={value} className="flex items-start gap-2 text-[13px]">
                  <input
                    type="radio"
                    name={`export-scope-${run.id}`}
                    className="mt-[3px]"
                    checked={scope === value}
                    onChange={() => setScope(value)}
                  />
                  <span className="min-w-0">
                    <b className="font-semibold">{t(`recognition.export.${value}`)}</b>
                    <span className="block text-[12px] text-[color:var(--color-ink-2)]">
                      {t(`recognition.export.${value}Hint`)}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {hasCollectionPicker && (
            <label className="block">
              <span className="lbl">{t('recognition.export.pages')}</span>
              <Select
                className="fld"
                ariaLabel={t('recognition.export.pages')}
                value={collection}
                disabled={busy}
                onChange={setCollection}
                options={[
                  { value: 'all', label: t('scope.allCollections') },
                  ...collections.map((c) => ({ value: String(c.id), label: c.name })),
                  ...(showUnassigned ? [{ value: UNASSIGNED, label: t('collections.none') }] : []),
                ]}
              />
            </label>
          )}

          {matchingPages.length > 0 && (
            <ExportPagePicker
              pages={matchingPages}
              mode={pageSelectionMode}
              selectedIds={selectedPageIds}
              pickerOpen={pickerOpen}
              disabled={busy}
              onModeChange={handlePageModeChange}
              onTogglePicker={() => setPickerOpen((open) => !open)}
              onTogglePage={togglePage}
              onSelectAll={() => setSelectedPageIds(new Set(matchingPages.map((p) => p.id)))}
              onClear={() => setSelectedPageIds(new Set())}
            />
          )}

          <ExportContentFilters
            selectedLabels={selectedLabels}
            tagMode={tagMode}
            selectedTagTypes={selectedTagTypes}
            disabled={busy}
            onToggleLabel={toggleLabel}
            onTagModeChange={setTagMode}
            onToggleTagType={toggleTagType}
          />

          {format === 'docx' && (
            <ExportDocxOptions
              pageBreaks={pageBreaks}
              lineBreaks={lineBreaks}
              includePageHeaders={includePageHeaders}
              disabled={busy}
              onPageBreaksChange={setPageBreaks}
              onLineBreaksChange={setLineBreaks}
              onIncludePageHeadersChange={setIncludePageHeaders}
            />
          )}

          <div className="border-t border-[color:var(--color-rule)] pt-3">
            <button
              type="button"
              className={`btn ${primary ? 'btn-primary' : ''}`}
              disabled={
                busyRun ||
                busy ||
                (matchingPages.length > 0 && pageSelectionMode === 'custom' && activeCount === 0)
              }
              aria-busy={busy}
              onClick={() => void download()}
            >
              {busy
                ? received
                  ? t('recognition.export.preparingSize', { size: formatSize(received, locale) })
                  : t('recognition.export.preparing')
                : t('recognition.export.download', { ext })}
            </button>
            <p
              className="mt-1.5 text-[12px] tabular-nums text-[color:var(--color-ink-2)]"
              aria-live="polite"
            >
              {busyRun
                ? t('recognition.export.waitRun')
                : activeCount > 0
                  ? format === 'tei_xml'
                    ? activeTagCount > 0
                      ? t('project.export.summaryTeiTags', {
                          n: activeCount,
                          tags: activeTagCount,
                        })
                      : t('project.export.summaryTei', { n: activeCount })
                    : format === 'docx'
                      ? t('project.export.summaryDocx', { n: activeCount })
                      : t('project.export.summaryStandard', {
                          ext: ext.toUpperCase(),
                          n: activeCount,
                        })
                  : ''}
            </p>
          </div>
        </div>
      </div>
    </Module>
  )
}
