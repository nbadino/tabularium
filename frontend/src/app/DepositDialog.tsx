/**
 * The citable package of the project's tables: who made them, under which licence, what each
 * column means. The description is saved with the project, so the next version starts from it.
 */
import { useEffect, useMemo, useState } from 'react'
import { useI18n } from '../i18n'
import { apiDownloadFile, apiGet, apiPut } from '../lib/api'
import { saveBlob } from '../lib/saveBlob'
import type { Project, TableSeries } from '../lib/types'
import { useAuth } from './auth'
import { projectAccess } from './projectAccess'
import { ErrorNotice, Field, Modal, Select, SkeletonLines } from './ui'

interface Creator {
  name: string
  affiliation: string
  orcid: string
}
interface Metadata {
  title: string
  description: string
  version: string
  license: string | null
  creators: Creator[]
  keywords: string[]
  columns: Record<string, { description: string; unit: string }>
}

const LICENSES = ['CC-BY-4.0', 'CC-BY-SA-4.0', 'CC0-1.0', 'ODbL-1.0']
const NOTHING = { description: '', unit: '' }
const NOBODY: Creator = { name: '', affiliation: '', orcid: '' }

export default function DepositDialog({
  projectId,
  onClose,
}: {
  projectId: number
  onClose: () => void
}) {
  const { t } = useI18n()
  const auth = useAuth()
  const [meta, setMeta] = useState<Metadata | null>(null)
  const [metaLoading, setMetaLoading] = useState(true)
  const [metaRetry, setMetaRetry] = useState(0)
  const [keywords, setKeywords] = useState('')
  const [canEdit, setCanEdit] = useState(false)
  const [drafts, setDrafts] = useState(false)
  const [items, setItems] = useState<TableSeries[] | null>(null)
  const [itemsLoading, setItemsLoading] = useState(true)
  const [itemsRetry, setItemsRetry] = useState(0)
  // Left out rather than chosen: a series that appears with the drafts starts included.
  const [excluded, setExcluded] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  useEffect(() => {
    let alive = true
    setMetaLoading(true)
    Promise.all([
      apiGet<Metadata>(`/projects/${projectId}/deposit`),
      apiGet<Project>(`/projects/${projectId}`),
    ])
      .then(([saved, project]) => {
        if (!alive) return
        setMeta({ ...saved, creators: saved.creators.length ? saved.creators : [NOBODY] })
        setKeywords(saved.keywords.join(', '))
        setCanEdit(projectAccess(project, auth)?.can_edit === true)
      })
      .catch((e) => {
        if (alive) setError(e)
      })
      .finally(() => {
        if (alive) setMetaLoading(false)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, metaRetry])

  useEffect(() => {
    let alive = true
    setItems(null)
    setItemsLoading(true)
    apiGet<{ items: TableSeries[] }>(`/projects/${projectId}/table-series?verified_only=${!drafts}`)
      .then((out) => {
        if (alive) setItems(out.items)
      })
      .catch((e) => {
        if (alive) setError(e)
      })
      .finally(() => {
        if (alive) setItemsLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, drafts, itemsRetry])

  const retry =
    !meta || !items
      ? () => {
          setError(null)
          if (!meta) setMetaRetry((n) => n + 1)
          if (!items) setItemsRetry((n) => n + 1)
        }
      : undefined

  const chosen = useMemo(
    () => (items ?? []).filter((item) => !excluded.has(item.id)),
    [items, excluded],
  )
  const columns = useMemo(() => [...new Set(chosen.flatMap((item) => item.columns))], [chosen])

  const set = (change: Partial<Metadata>) => setMeta((cur) => cur && { ...cur, ...change })
  const setCreator = (index: number, change: Partial<Creator>) =>
    meta && set({ creators: meta.creators.map((c, i) => (i === index ? { ...c, ...change } : c)) })
  const setColumn = (name: string, change: Partial<{ description: string; unit: string }>) =>
    meta &&
    set({ columns: { ...meta.columns, [name]: { ...(meta.columns[name] ?? NOTHING), ...change } } })

  const complete =
    meta != null && meta.title.trim() !== '' && meta.creators.some((c) => c.name.trim())

  const download = async () => {
    if (!meta) return
    setBusy(true)
    setError(null)
    try {
      if (canEdit) {
        await apiPut(`/projects/${projectId}/deposit`, {
          ...meta,
          version: meta.version.trim() || '1.0',
          creators: meta.creators.filter((c) => c.name.trim()),
          keywords: keywords
            .split(',')
            .map((word) => word.trim())
            .filter(Boolean),
        })
      }
      const query = new URLSearchParams({ verified_only: String(!drafts) })
      if (chosen.length !== items?.length) {
        chosen.forEach((item) => {
          query.append('series', item.id)
        })
      }
      const { blob, filename } = await apiDownloadFile(
        `/projects/${projectId}/deposit/package?${query}`,
      )
      saveBlob(blob, filename ?? 'deposit.zip')
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={t('deposit.title')}
      wide
      closeOnBackdrop={false}
      onClose={onClose}
      footer={
        <>
          {meta && !complete && (
            <span className="mr-auto text-[12px] text-[color:var(--color-ink-2)]">
              {t('deposit.required')}
            </span>
          )}
          <button type="button" className="btn" onClick={onClose}>
            {t('common.close')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !complete || chosen.length === 0}
            onClick={() => void download()}
          >
            {t(busy ? 'deposit.preparing' : 'deposit.download')}
          </button>
        </>
      }
    >
      <div className="space-y-4 p-3 text-[13px]">
        <p className="max-w-[75ch] text-[color:var(--color-ink-2)]">{t('deposit.intro')}</p>
        {error != null && (
          <ErrorNotice
            error={error}
            onRetry={retry}
            retrying={metaLoading || itemsLoading}
            onDismiss={meta != null ? () => setError(null) : undefined}
          />
        )}
        {!meta ? (
          metaLoading && <SkeletonLines label={t('common.loading')} />
        ) : (
          <>
            {!canEdit && <p>{t('deposit.readOnly')}</p>}
            <fieldset disabled={!canEdit || busy} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-[minmax(0,3fr)_minmax(0,1fr)_minmax(0,1.3fr)]">
                <Field label={t('deposit.name')}>
                  <input
                    className="fld"
                    data-autofocus
                    maxLength={300}
                    value={meta.title}
                    onChange={(e) => set({ title: e.target.value })}
                  />
                </Field>
                <Field label={t('deposit.version')}>
                  <input
                    className="fld"
                    maxLength={40}
                    value={meta.version}
                    onChange={(e) => set({ version: e.target.value })}
                  />
                </Field>
                <Field label={t('deposit.license')}>
                  <Select
                    className="fld"
                    ariaLabel={t('deposit.license')}
                    value={meta.license ?? ''}
                    onChange={(v) => set({ license: v || null })}
                    options={[
                      { value: '', label: t('deposit.licenseNone') },
                      ...LICENSES.map((id) => ({ value: id, label: id })),
                    ]}
                  />
                </Field>
              </div>
              <Field label={t('deposit.description')}>
                <textarea
                  className="fld"
                  rows={3}
                  maxLength={10000}
                  value={meta.description}
                  onChange={(e) => set({ description: e.target.value })}
                />
              </Field>
              <fieldset>
                <legend className="lbl">{t('deposit.authors')}</legend>
                {meta.creators.map((creator, i) => (
                  <div key={i} className="mb-2 grid gap-2 sm:grid-cols-[2fr_2fr_1.5fr_auto]">
                    <input
                      className="fld"
                      aria-label={t('deposit.author', { n: i + 1 })}
                      placeholder={t('deposit.authorPlaceholder')}
                      maxLength={200}
                      value={creator.name}
                      onChange={(e) => setCreator(i, { name: e.target.value })}
                    />
                    <input
                      className="fld"
                      aria-label={`${t('deposit.affiliation')} ${i + 1}`}
                      placeholder={t('deposit.affiliation')}
                      maxLength={300}
                      value={creator.affiliation}
                      onChange={(e) => setCreator(i, { affiliation: e.target.value })}
                    />
                    <input
                      className="fld"
                      aria-label={`${t('deposit.orcid')} ${i + 1}`}
                      placeholder="0000-0000-0000-0000"
                      maxLength={19}
                      value={creator.orcid}
                      onChange={(e) => setCreator(i, { orcid: e.target.value })}
                    />
                    {meta.creators.length > 1 && (
                      <button
                        type="button"
                        className="btn"
                        aria-label={t('deposit.removeAuthor', { n: i + 1 })}
                        onClick={() => set({ creators: meta.creators.filter((_, k) => k !== i) })}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => set({ creators: [...meta.creators, NOBODY] })}
                >
                  {t('deposit.addAuthor')}
                </button>
              </fieldset>
              <Field label={t('deposit.keywords')} hint={t('deposit.keywordsHint')}>
                <input
                  className="fld"
                  value={keywords}
                  onChange={(e) => setKeywords(e.target.value)}
                />
              </Field>
            </fieldset>

            <fieldset disabled={busy}>
              <legend className="lbl">{t('deposit.tables')}</legend>
              <label className="mb-2 flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-[3px]"
                  checked={drafts}
                  onChange={(e) => setDrafts(e.target.checked)}
                />
                <span>
                  {t('deposit.drafts')}
                  <span className="block text-[12px] text-[color:var(--color-ink-2)]">
                    {t('deposit.draftsHint')}
                  </span>
                </span>
              </label>
              {!items ? (
                itemsLoading && <SkeletonLines label={t('tableSeries.loading')} />
              ) : items.length === 0 ? (
                <p>{t(drafts ? 'tableSeries.empty' : 'tableSeries.emptyVerified')}</p>
              ) : (
                <div className="max-h-48 overflow-y-auto border-y border-[color:var(--color-rule)]">
                  {items.map((item) => (
                    <label key={item.id} className="flex items-start gap-2 py-1">
                      <input
                        type="checkbox"
                        className="mt-[3px]"
                        checked={!excluded.has(item.id)}
                        onChange={(e) =>
                          setExcluded((cur) => {
                            const next = new Set(cur)
                            if (e.target.checked) next.delete(item.id)
                            else next.add(item.id)
                            return next
                          })
                        }
                      />
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {item.columns.join(', ')}
                        <span className="block text-[12px] text-[color:var(--color-ink-2)]">
                          {t('tableSeries.summary', {
                            tables: item.tables,
                            pages: item.pages,
                            rows: item.rows,
                          })}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </fieldset>

            {columns.length > 0 && (
              <details>
                <summary className="cursor-pointer font-semibold">{t('deposit.columns')}</summary>
                <p className="my-1 text-[12px] text-[color:var(--color-ink-2)]">
                  {t('deposit.columnsHint')}
                </p>
                <fieldset
                  disabled={!canEdit || busy}
                  className="max-h-72 space-y-1 overflow-y-auto"
                >
                  {columns.map((name) => (
                    <div
                      key={name}
                      className="grid items-center gap-2 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,3fr)_minmax(0,1fr)]"
                    >
                      <span className="[overflow-wrap:anywhere]">{name}</span>
                      <input
                        className="fld"
                        aria-label={t('deposit.columnDescription', { name })}
                        maxLength={2000}
                        value={meta.columns[name]?.description ?? ''}
                        onChange={(e) => setColumn(name, { description: e.target.value })}
                      />
                      <input
                        className="fld"
                        aria-label={t('deposit.columnUnit', { name })}
                        placeholder={t('deposit.unit')}
                        maxLength={300}
                        value={meta.columns[name]?.unit ?? ''}
                        onChange={(e) => setColumn(name, { unit: e.target.value })}
                      />
                    </div>
                  ))}
                </fieldset>
              </details>
            )}
            <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('deposit.noAudit')}</p>
          </>
        )}
      </div>
    </Modal>
  )
}
