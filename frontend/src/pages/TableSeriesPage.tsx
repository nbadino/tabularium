/** Tables with the same columns gathered into one, previewed and exported with their origin. */
import { Fragment, useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { DataTable, Th } from '../app/DataTable'
import DepositDialog from '../app/DepositDialog'
import EntityLayerPanel from '../app/EntityLayerPanel'
import { projectPath } from '../app/projectPaths'
import QualityAuditPanel from '../app/QualityAuditPanel'
import { ErrorNotice, PageHeader, SkeletonLines } from '../app/ui'
import ValueRulesPanel from '../app/ValueRulesPanel'
import { tn, useI18n } from '../i18n'
import { apiDownloadFile, apiGet } from '../lib/api'
import { pageLabel } from '../lib/pageLabel'
import { saveBlob } from '../lib/saveBlob'
import type { TableSeries, TableSeriesListResponse, TableSeriesPreview } from '../lib/types'

type Format = 'xlsx' | 'parquet' | 'csv'

export default function TableSeriesPage() {
  const { t } = useI18n()
  const projectId = Number(useParams().id)
  const [verifiedOnly, setVerifiedOnly] = useState(false)
  const [continuations, setContinuations] = useState(true)
  const [items, setItems] = useState<TableSeries[] | null>(null)
  const [itemsLoading, setItemsLoading] = useState(true)
  const [listRetry, setListRetry] = useState(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [preview, setPreview] = useState<TableSeriesPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewRetry, setPreviewRetry] = useState(0)
  const [exporting, setExporting] = useState<Format | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [errorSource, setErrorSource] = useState<'list' | 'preview' | 'export' | null>(null)
  const [depositOpen, setDepositOpen] = useState(false)
  const [includeRulesXlsx, setIncludeRulesXlsx] = useState(true)
  const [rulesRefreshKey, setRulesRefreshKey] = useState(0)
  const selected = items?.find((item) => item.id === selectedId) ?? null
  const selectedIdRef = useRef<string | null>(selectedId)
  selectedIdRef.current = selectedId
  const continuationsRef = useRef(continuations)
  continuationsRef.current = continuations
  const previewRetryRef = useRef(previewRetry)
  previewRetryRef.current = previewRetry
  const bundledPreviewRef = useRef<{ key: string; preview: TableSeriesPreview } | null>(null)

  useEffect(() => {
    let alive = true
    const reqContinuations = continuationsRef.current
    bundledPreviewRef.current = null
    setItems(null)
    setItemsLoading(true)
    setError(null)
    setErrorSource(null)
    apiGet<TableSeriesListResponse>(
      `/projects/${projectId}/table-series?verified_only=${verifiedOnly}&include_preview=true&continuations=${reqContinuations}`,
    )
      .then((out) => {
        if (!alive) return
        const cur = selectedIdRef.current
        const nextId = out.items.some((item) => item.id === cur) ? cur : (out.items[0]?.id ?? null)
        if (
          out.preview &&
          nextId != null &&
          nextId === out.items[0]?.id &&
          reqContinuations === continuationsRef.current
        ) {
          const reqQuery = `verified_only=${verifiedOnly}&continuations=${reqContinuations}`
          bundledPreviewRef.current = {
            key: `${projectId}:${nextId}:${reqQuery}:${previewRetryRef.current}`,
            preview: out.preview,
          }
        } else {
          bundledPreviewRef.current = null
        }
        setItems(out.items)
        setSelectedId(nextId)
      })
      .catch((e) => {
        if (!alive) return
        setError(e)
        setErrorSource('list')
      })
      .finally(() => {
        if (alive) setItemsLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, verifiedOnly, listRetry])

  const query = `verified_only=${verifiedOnly}&continuations=${continuations}`
  const loadedId = selected?.id
  useEffect(() => {
    let alive = true
    if (!loadedId) {
      setPreview(null)
      setPreviewLoading(false)
      return
    }
    const key = `${projectId}:${loadedId}:${query}:${previewRetry}`
    if (bundledPreviewRef.current?.key === key) {
      setPreview(bundledPreviewRef.current.preview)
      setPreviewLoading(false)
      setError(null)
      setErrorSource(null)
      return
    }
    setPreview(null)
    setPreviewLoading(true)
    setError(null)
    setErrorSource(null)
    apiGet<TableSeriesPreview>(`/projects/${projectId}/table-series/${loadedId}?${query}`)
      .then((out) => {
        if (alive) setPreview(out)
      })
      .catch((e) => {
        if (!alive) return
        setError(e)
        setErrorSource('preview')
      })
      .finally(() => {
        if (alive) setPreviewLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, loadedId, query, previewRetry])

  const name = (item: TableSeries) =>
    item.titled ? item.columns.join(', ') : tn('tableSeries.untitled', item.columns.length)

  const download = async (format: Format) => {
    if (!selected) return
    setExporting(format)
    setError(null)
    setErrorSource(null)
    try {
      const rulesParam = format === 'xlsx' && !includeRulesXlsx ? '&include_rules=false' : ''
      const { blob, filename } = await apiDownloadFile(
        `/projects/${projectId}/table-series/${selected.id}/export?format=${format}&${query}${rulesParam}`,
      )
      saveBlob(blob, filename ?? `tables.${format}`)
    } catch (e) {
      setError(e)
      setErrorSource('export')
    } finally {
      setExporting(null)
    }
  }

  return (
    <div>
      <PageHeader title={t('tableSeries.title')} />
      <p className="mb-3 max-w-[75ch] text-[13px] text-[color:var(--color-ink-2)]">
        {t('tableSeries.intro')}
      </p>
      <label className="mb-4 flex items-center gap-2 text-[13px]">
        <input
          type="checkbox"
          checked={verifiedOnly}
          disabled={exporting != null}
          onChange={(e) => setVerifiedOnly(e.target.checked)}
        />
        {t('tableSeries.verifiedOnly')}
      </label>
      {items && items.length > 0 && (
        <button
          type="button"
          className="btn mb-4"
          disabled={exporting != null}
          onClick={() => setDepositOpen(true)}
        >
          {t('deposit.open')}
        </button>
      )}
      {depositOpen && <DepositDialog projectId={projectId} onClose={() => setDepositOpen(false)} />}
      {error != null && (
        <ErrorNotice
          error={error}
          onRetry={
            errorSource === 'list'
              ? () => setListRetry((n) => n + 1)
              : errorSource === 'preview'
                ? () => {
                    bundledPreviewRef.current = null
                    setPreviewRetry((n) => n + 1)
                  }
                : undefined
          }
          retrying={
            errorSource === 'list'
              ? itemsLoading
              : errorSource === 'preview'
                ? previewLoading
                : false
          }
          onDismiss={
            items != null
              ? () => {
                  setError(null)
                  setErrorSource(null)
                }
              : undefined
          }
        />
      )}
      {!items && itemsLoading && <SkeletonLines lines={5} label={t('tableSeries.loading')} />}
      {items?.length === 0 && (
        <p className="text-[13px]">
          {t(verifiedOnly ? 'tableSeries.emptyVerified' : 'tableSeries.empty')}
        </p>
      )}
      {items && items.length > 0 && (
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(16rem,1fr)_minmax(0,3fr)]">
          <fieldset className="min-w-0" disabled={exporting != null}>
            <legend className="lbl">{t('tableSeries.list')}</legend>
            <div className="max-h-[40vh] overflow-y-auto lg:max-h-[75vh]">
              {items.map((item) => (
                <label
                  key={item.id}
                  className="flex cursor-pointer items-start gap-2 border-t border-[color:var(--color-rule)] py-2 text-[13px]"
                >
                  <input
                    type="radio"
                    name="table-series"
                    className="mt-[3px]"
                    checked={item.id === selectedId}
                    onChange={() => {
                      bundledPreviewRef.current = null
                      setSelectedId(item.id)
                    }}
                  />
                  <span className="min-w-0">
                    <span
                      className="line-clamp-2 font-semibold [overflow-wrap:anywhere]"
                      title={name(item)}
                    >
                      {name(item)}
                    </span>
                    <span className="block text-[12px] text-[color:var(--color-ink-2)]">
                      {t('tableSeries.summary', {
                        tables: item.tables,
                        pages: item.pages,
                        rows: item.rows,
                      })}
                    </span>
                    <span className="block text-[12px] text-[color:var(--color-ink-2)]">
                      {t('tableSeries.verified', { n: item.verified_tables, tables: item.tables })}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {selected && (
            <section aria-label={t('tableSeries.preview')} className="min-w-0">
              {selected.continuations > 0 && (
                <label className="mb-3 flex items-start gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="mt-[3px]"
                    checked={continuations}
                    disabled={exporting != null}
                    onChange={(e) => {
                      bundledPreviewRef.current = null
                      setContinuations(e.target.checked)
                    }}
                  />
                  {tn('tableSeries.continuations', selected.continuations, {
                    rows: selected.continuation_rows,
                  })}
                </label>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={exporting != null}
                  onClick={() => void download('xlsx')}
                >
                  {exporting === 'xlsx' ? t('tableSeries.exporting') : t('tableSeries.exportXlsx')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={exporting != null}
                  onClick={() => void download('parquet')}
                >
                  {exporting === 'parquet'
                    ? t('tableSeries.exporting')
                    : t('tableSeries.exportParquet')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={exporting != null}
                  onClick={() => void download('csv')}
                >
                  {exporting === 'csv' ? t('tableSeries.exporting') : t('tableSeries.exportCsv')}
                </button>
              </div>
              <p className="mb-4 mt-1 max-w-[75ch] text-[12px] text-[color:var(--color-ink-2)]">
                {t('tableSeries.exportHint')}
              </p>
              {preview?.value_columns && preview.value_columns.length > 0 && (
                <label className="mb-3 flex items-center gap-2 text-[12px]">
                  <input
                    type="checkbox"
                    checked={includeRulesXlsx}
                    disabled={exporting != null}
                    onChange={(e) => setIncludeRulesXlsx(e.target.checked)}
                  />
                  {t('valueRules.includeRulesXlsx')}
                </label>
              )}
              <ValueRulesPanel
                projectId={projectId}
                seriesId={selected.id}
                verifiedOnly={verifiedOnly}
                continuations={continuations}
                refreshKey={rulesRefreshKey}
                onChanged={() => {
                  bundledPreviewRef.current = null
                  setPreviewRetry((n) => n + 1)
                }}
              />
              <EntityLayerPanel
                projectId={projectId}
                seriesId={selected.id}
                verifiedOnly={verifiedOnly}
                continuations={continuations}
                refreshKey={rulesRefreshKey}
                onChanged={() => {
                  bundledPreviewRef.current = null
                  setPreviewRetry((n) => n + 1)
                }}
              />
              <QualityAuditPanel
                projectId={projectId}
                seriesId={selected.id}
                verifiedOnly={verifiedOnly}
                continuations={continuations}
                onCorrected={() => {
                  bundledPreviewRef.current = null
                  setPreviewRetry((n) => n + 1)
                  setRulesRefreshKey((n) => n + 1)
                }}
              />
              <h2 className="lbl">{t('tableSeries.preview')}</h2>
              {!preview ? (
                previewLoading && <SkeletonLines lines={4} label={t('tableSeries.loading')} />
              ) : (
                <DataTable
                  caption={t('tableSeries.preview')}
                  stickyHeader
                  wrapperClassName="max-h-[60vh] overflow-auto border border-[color:var(--color-rule)]"
                  className="border-collapse text-left text-[12px]"
                >
                  <thead className="sticky top-0 bg-[color:var(--color-fill)]">
                    <tr>
                      <Th className="border border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                        {t('tableSeries.source')}
                      </Th>
                      {preview.columns.map((column) => {
                        const ruled = preview.value_columns?.includes(column) === true
                        const hasEntity = Boolean(preview.entity_columns?.[column])
                        return (
                          <Fragment key={column}>
                            <Th className="border border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                              {column}
                            </Th>
                            {ruled && (
                              <>
                                <Th className="border border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                                  {`${column}_value`}
                                </Th>
                                <Th className="border border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                                  {`${column}_rule`}
                                </Th>
                              </>
                            )}
                            {hasEntity && (
                              <>
                                <Th className="border border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                                  {`${column}_entity`}
                                </Th>
                                <Th className="border border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                                  {`${column}_entity_id`}
                                </Th>
                              </>
                            )}
                          </Fragment>
                        )
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((row) => (
                      <tr key={`${row.block_id}-${row.table_row}`}>
                        <td className="whitespace-nowrap border border-[color:var(--color-rule)] px-2 py-1">
                          <Link
                            to={projectPath(projectId, 'studio', {
                              page: row.page_id,
                              block: row.block_id,
                            })}
                          >
                            {pageLabel(row)}
                          </Link>
                        </td>
                        {row.cells.map((cell, i) => {
                          const column = preview.columns[i]
                          const ruled = preview.value_columns?.includes(column) === true
                          const hasEntity = Boolean(preview.entity_columns?.[column])
                          return (
                            <Fragment key={column ?? i}>
                              <td className="border border-[color:var(--color-rule)] px-2 py-1">
                                {cell}
                              </td>
                              {ruled && (
                                <>
                                  <td className="border border-[color:var(--color-rule)] px-2 py-1">
                                    {row.values?.[i] ?? ''}
                                  </td>
                                  <td className="border border-[color:var(--color-rule)] px-2 py-1 text-[color:var(--color-ink-2)]">
                                    {row.rules?.[i] ?? ''}
                                  </td>
                                </>
                              )}
                              {hasEntity && (
                                <>
                                  <td className="border border-[color:var(--color-rule)] px-2 py-1">
                                    {row.entities?.[i] ?? ''}
                                  </td>
                                  <td className="border border-[color:var(--color-rule)] px-2 py-1 font-mono text-[11px] text-[color:var(--color-ink-2)]">
                                    {row.entity_ids?.[i] ?? ''}
                                  </td>
                                </>
                              )}
                            </Fragment>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                </DataTable>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  )
}
