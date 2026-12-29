import { useMemo, useState } from 'react'
import { useI18n } from '../i18n'
import { apiDownloadFile } from '../lib/api'
import { saveBlob } from '../lib/saveBlob'
import type { CollectionsOverview, PageItem } from '../lib/types'
import { type CollectionFilter, UNASSIGNED } from './collections'
import {
  ExportContentFilters,
  ExportDocxOptions,
  ExportPagePicker,
  formatExportSize,
  useExportFilters,
} from './ExportFilters'
import { ErrorNotice, Modal, Select } from './ui'

export const ARCHIVAL_FORMATS = [
  { key: 'page_zip', ext: 'zip' },
  { key: 'alto_zip', ext: 'zip' },
  { key: 'tei_xml', ext: 'xml' },
] as const

export const STANDARD_FORMATS = [
  { key: 'docx', ext: 'docx' },
  { key: 'pdf', ext: 'pdf' },
  { key: 'markdown', ext: 'md' },
  { key: 'text', ext: 'txt' },
  { key: 'csv', ext: 'csv' },
  { key: 'json', ext: 'json' },
] as const

export type ProjectExportFormat =
  (typeof ARCHIVAL_FORMATS)[number]['key'] | (typeof STANDARD_FORMATS)[number]['key']

const ALL_FORMATS = [...ARCHIVAL_FORMATS, ...STANDARD_FORMATS] as const

function isArchivalZipFormat(fmt: ProjectExportFormat): boolean {
  return fmt === 'page_zip' || fmt === 'alto_zip'
}

function initialCollectionValue(filter?: CollectionFilter): string {
  if (filter === UNASSIGNED) return UNASSIGNED
  if (typeof filter === 'number') return String(filter)
  return 'all'
}

export default function ExportDialog({
  projectId,
  pages,
  collectionsOverview,
  initialCollection,
  onClose,
}: {
  projectId: number
  pages: PageItem[]
  collectionsOverview: CollectionsOverview | null
  initialCollection?: CollectionFilter
  onClose: () => void
}) {
  const { t, locale } = useI18n()
  const [format, setFormat] = useState<ProjectExportFormat>('page_zip')
  const [collection, setCollection] = useState<string>(() =>
    initialCollectionValue(initialCollection),
  )
  const [approvedOnly, setApprovedOnly] = useState(false)
  const [includeMets, setIncludeMets] = useState(true)
  const [includeImages, setIncludeImages] = useState(false)
  const [received, setReceived] = useState<number | null>(null)
  const [error, setError] = useState<unknown>(null)

  const collections = collectionsOverview?.collections ?? []
  const unassignedCount = useMemo(
    () => pages.filter((p) => p.collection_id == null).length,
    [pages],
  )
  const collectionCounts = useMemo(() => {
    const map = new Map<number, number>()
    for (const p of pages) {
      if (p.collection_id != null) {
        map.set(p.collection_id, (map.get(p.collection_id) ?? 0) + 1)
      }
    }
    return map
  }, [pages])

  const scopedPages = useMemo(() => {
    if (collection === 'all') return pages
    if (collection === UNASSIGNED) return pages.filter((p) => p.collection_id == null)
    const cid = Number(collection)
    return pages.filter((p) => p.collection_id === cid)
  }, [pages, collection])

  const approvedPages = useMemo(
    () => scopedPages.filter((p) => p.status === 'approved' || p.status === 'exported'),
    [scopedPages],
  )

  const matchingPages = approvedOnly ? approvedPages : scopedPages
  const filters = useExportFilters(matchingPages)

  const activeCount =
    filters.pageSelectionMode === 'custom'
      ? filters.matchingSelectedIds.length
      : matchingPages.length
  const ext = ALL_FORMATS.find((item) => item.key === format)?.ext ?? 'zip'
  const isZip = isArchivalZipFormat(format)
  const isDocx = format === 'docx'
  const isTei = format === 'tei_xml'
  const busy = received !== null

  const download = async () => {
    setError(null)
    setReceived(0)
    try {
      const query = new URLSearchParams({ format })
      if (collection !== 'all') query.set('collection', collection)
      if (approvedOnly) query.set('approved_only', 'true')
      if (isZip) {
        query.set('include_mets', String(includeMets))
        query.set('include_images', String(includeImages))
      }
      filters.appendFilterParams(query, isDocx)
      const { blob, filename } = await apiDownloadFile(
        `/projects/${projectId}/export?${query}`,
        setReceived,
      )
      saveBlob(blob, filename ?? `tabularium-project-${projectId}.${ext}`)
    } catch (err) {
      setError(err)
    } finally {
      setReceived(null)
    }
  }

  const summaryText = isZip
    ? t(includeMets ? 'project.export.summaryZipMets' : 'project.export.summaryZip', {
        n: activeCount,
      })
    : isTei
      ? filters.activeTagCount > 0
        ? t('project.export.summaryTeiTags', { n: activeCount, tags: filters.activeTagCount })
        : t('project.export.summaryTei', { n: activeCount })
      : isDocx
        ? t('project.export.summaryDocx', { n: activeCount })
        : t('project.export.summaryStandard', { ext: ext.toUpperCase(), n: activeCount })

  return (
    <Modal title={t('project.export.title')} onClose={onClose} maxWidth="max-w-[840px]">
      <div className="p-5">
        {error != null && (
          <div className="mb-4">
            <ErrorNotice error={error} onDismiss={() => setError(null)} />
          </div>
        )}

        <div className="grid gap-x-7 gap-y-5 md:grid-cols-[minmax(0,6fr)_minmax(0,6fr)]">
          {/* Left column: format selection */}
          <fieldset className="min-w-0 space-y-4" disabled={busy}>
            <legend className="text-[13px] font-semibold text-[color:var(--color-ink)]">
              {t('recognition.export.format')}
            </legend>

            {/* Archival XML */}
            <div className="space-y-2">
              <div className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
                {t('project.export.archivalXml')}
              </div>
              {ARCHIVAL_FORMATS.map((item) => {
                const selected = format === item.key
                return (
                  <label
                    key={item.key}
                    className={`flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-md)] border p-3 transition-colors duration-150 ${
                      selected
                        ? 'border-[color:var(--color-ink)] bg-[color:var(--color-fill)]'
                        : 'border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] hover:bg-[color:var(--color-fill)]'
                    }`}
                  >
                    <input
                      type="radio"
                      name="project-export-format"
                      value={item.key}
                      checked={selected}
                      onChange={() => setFormat(item.key)}
                      className="mt-[3px]"
                    />
                    <span className="min-w-0">
                      <span className="flex items-center gap-2">
                        <b className="text-[13px] font-semibold text-[color:var(--color-ink)]">
                          {t(`recognition.export.${item.key}`)}
                        </b>
                        <span className="mono rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] px-1.5 py-0.5 text-[11px] leading-none text-[color:var(--color-ink-2)]">
                          .{item.ext}
                        </span>
                      </span>
                      <span className="mt-1 block text-[12px] leading-snug text-[color:var(--color-ink-2)]">
                        {t(`recognition.export.${item.key}Hint`)}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>

            {/* Standard formats */}
            <div className="space-y-1.5">
              <div className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
                {t('project.export.standardFormats')}
              </div>
              <div className="divide-y divide-[color:var(--color-rule)] overflow-hidden rounded-[var(--radius-md)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)]">
                {STANDARD_FORMATS.map((item) => {
                  const selected = format === item.key
                  return (
                    <label
                      key={item.key}
                      className={`flex cursor-pointer items-center justify-between px-3 py-2 transition-colors duration-150 ${
                        selected
                          ? 'bg-[color:var(--color-fill)]'
                          : 'hover:bg-[color:var(--color-fill)]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 text-[13px] text-[color:var(--color-ink)]">
                        <input
                          type="radio"
                          name="project-export-format"
                          value={item.key}
                          checked={selected}
                          onChange={() => setFormat(item.key)}
                        />
                        <span className={selected ? 'font-medium' : ''}>
                          {t(`recognition.export.${item.key}`)}
                        </span>
                      </span>
                      <span className="mono rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-1.5 py-0.5 text-[11px] leading-none text-[color:var(--color-ink-2)]">
                        .{item.ext}
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>
          </fieldset>

          {/* Right column: scope, content filters, format options, download action */}
          <div className="flex min-w-0 flex-col justify-between gap-4">
            <div className="space-y-4">
              {/* Pages scope */}
              <div className="space-y-2.5">
                <label className="block">
                  <span className="mb-1.5 block text-[13px] font-semibold text-[color:var(--color-ink)]">
                    {t('recognition.export.pages')}
                  </span>
                  <Select
                    className="fld w-full"
                    ariaLabel={t('recognition.export.pages')}
                    value={collection}
                    disabled={busy}
                    onChange={setCollection}
                    options={[
                      {
                        value: 'all',
                        label: t('project.export.allCollectionsCount', { n: pages.length }),
                      },
                      ...collections.map((c) => ({
                        value: String(c.id),
                        label: t('project.export.collectionCount', {
                          name: c.name,
                          n: collectionCounts.get(c.id) ?? c.pages,
                        }),
                      })),
                      ...(collections.length > 0 && unassignedCount > 0
                        ? [
                            {
                              value: UNASSIGNED,
                              label: t('project.export.unassignedCount', { n: unassignedCount }),
                            },
                          ]
                        : []),
                    ]}
                  />
                </label>

                <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[color:var(--color-ink)]">
                  <input
                    type="checkbox"
                    checked={approvedOnly}
                    disabled={busy}
                    onChange={(e) => setApprovedOnly(e.target.checked)}
                  />
                  <span>{t('project.export.approvedOnly', { n: approvedPages.length })}</span>
                </label>

                <ExportPagePicker
                  pages={matchingPages}
                  mode={filters.pageSelectionMode}
                  selectedIds={filters.selectedPageIds}
                  pickerOpen={filters.pickerOpen}
                  disabled={busy}
                  onModeChange={filters.handlePageModeChange}
                  onTogglePicker={filters.togglePicker}
                  onTogglePage={filters.togglePage}
                  onSelectAll={filters.selectAllPages}
                  onClear={filters.clearPages}
                />
              </div>

              {/* Content filters: region labels & inline tags */}
              <ExportContentFilters
                selectedLabels={filters.selectedLabels}
                tagMode={filters.tagMode}
                selectedTagTypes={filters.selectedTagTypes}
                disabled={busy}
                onToggleLabel={filters.toggleLabel}
                onTagModeChange={filters.setTagMode}
                onToggleTagType={filters.toggleTagType}
              />

              {/* Archival package options (PAGE/ALTO ZIP only) */}
              {isZip && (
                <div className="space-y-2 border-t border-[color:var(--color-rule)] pt-4">
                  <div className="text-[13px] font-semibold text-[color:var(--color-ink)]">
                    {t('project.export.archivalPackage')}
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[color:var(--color-ink)]">
                    <input
                      type="checkbox"
                      checked={includeMets}
                      disabled={busy}
                      onChange={(e) => setIncludeMets(e.target.checked)}
                    />
                    <span>
                      {t('project.export.includeMets')}{' '}
                      <span className="mono text-[12px] text-[color:var(--color-ink-2)]">
                        (METS.xml)
                      </span>
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[color:var(--color-ink)]">
                    <input
                      type="checkbox"
                      checked={includeImages}
                      disabled={busy}
                      onChange={(e) => setIncludeImages(e.target.checked)}
                    />
                    <span>{t('project.export.includeImages')}</span>
                  </label>
                </div>
              )}

              {/* Word layout options (DOCX only) */}
              {isDocx && (
                <ExportDocxOptions
                  pageBreaks={filters.pageBreaks}
                  lineBreaks={filters.lineBreaks}
                  includePageHeaders={filters.includePageHeaders}
                  disabled={busy}
                  onPageBreaksChange={filters.setPageBreaks}
                  onLineBreaksChange={filters.setLineBreaks}
                  onIncludePageHeadersChange={filters.setIncludePageHeaders}
                />
              )}
            </div>

            {/* Bottom action area */}
            <div className="space-y-2 border-t border-[color:var(--color-rule)] pt-3">
              <button
                type="button"
                className="btn btn-primary w-full justify-center py-2 text-[13px]"
                disabled={busy || (filters.pageSelectionMode === 'custom' && activeCount === 0)}
                aria-busy={busy}
                onClick={() => void download()}
              >
                {busy
                  ? received
                    ? t('recognition.export.preparingSize', {
                        size: formatExportSize(received, locale),
                      })
                    : t('recognition.export.preparing')
                  : t('recognition.export.download', { ext })}
              </button>
              <p
                className="text-center text-[12px] tabular-nums text-[color:var(--color-ink-2)]"
                aria-live="polite"
              >
                {summaryText}
              </p>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  )
}
