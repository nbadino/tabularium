import { useEffect, useRef, useState } from 'react'
import { tn, useI18n } from '../i18n'
import { describeError } from '../lib/errors'
import type { XmlImportMode } from '../lib/xmlImport'
import type { ZipDestination, ZipJob, ZipLayout, ZipPlan, ZipReport } from '../lib/zipImport'
import {
  defaultCollectionName,
  importZip,
  inspectZip,
  uploadZip,
  ZIP_SKIP_REASONS,
} from '../lib/zipImport'
import { useCollections } from './collections'
import { useConfirm } from './confirm'
import { useLiveAnnounce } from './LiveAnnouncer'
import { Modal, Select } from './ui'

type Step =
  | { kind: 'uploading'; sent: number; size: number; retrying?: boolean }
  | { kind: 'inspecting' }
  | { kind: 'choosing'; plan: ZipPlan }
  | { kind: 'importing'; job: ZipJob | null }
  | { kind: 'done'; report: ZipReport }
  | { kind: 'failed'; message: string }

const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)

export function Bar({ value, label }: { value: number; label: string }) {
  return (
    <div
      className="mt-2 h-1.5 overflow-hidden border border-[color:var(--color-rule-field)]"
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(value * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className="h-full bg-[color:var(--color-sig)] transition-[width] duration-300"
        style={{ width: `${Math.max(3, value * 100)}%` }}
      />
    </div>
  )
}

/**
 * One ZIP archive from upload to summary. It always asks where the pages go before
 * importing: several folders can become one collection each, and pages imported
 * together go into a new collection (named after the archive), an existing one, or
 * none. `collectionId` is the collection being viewed, the preselected answer.
 */
export default function ZipImportDialog({
  projectId,
  file,
  collectionId,
  onClose,
  onImported,
  onProgress,
  onJobStarted,
  onJobFinished,
  pollMs = 500,
}: {
  projectId: number
  file: File
  collectionId: number | null
  onClose: () => void
  onImported: () => void
  /** The import job while it runs, null once it ends: the page shows it after the dialog closes. */
  onProgress?: (job: ZipJob | null) => void
  /** Called as soon as the server creates the background import job so the page can track it after unmount. */
  onJobStarted?: (job: ZipJob) => void
  /** Called with the final done/failed job when polling finishes inside the dialog. */
  onJobFinished?: (job: ZipJob) => void
  pollMs?: number
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const announce = useLiveAnnounce()
  const [step, setStep] = useState<Step>({ kind: 'uploading', sent: 0, size: file.size })
  const [layout, setLayout] = useState<ZipLayout>('collections')
  const [selectedFolders, setSelectedFolders] = useState<Set<string> | null>(null)
  const [importAnnotations, setImportAnnotations] = useState(true)
  const [annotationMode, setAnnotationMode] = useState<XmlImportMode>('replace_drafts')
  const [destination, setDestination] = useState<ZipDestination>(
    collectionId != null ? { kind: 'existing', id: collectionId } : { kind: 'new', name: '' },
  )
  const { overview } = useCollections(projectId)
  const collections = overview?.collections ?? []
  const uploadId = useRef<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  const importAbort = useRef<AbortController | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (onJobStarted) importAbort.current?.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const fail = (e: unknown) => {
    if (mounted.current) setStep({ kind: 'failed', message: describeError(e).messaggio })
  }

  const runImport = async (id: string, chosen: ZipLayout, plan?: ZipPlan) => {
    const overwrites =
      (plan?.xml_files ?? 0) > 0 && importAnnotations && annotationMode === 'replace'
    if (
      overwrites &&
      !(await confirm({
        title: t('xmlImport.modeReplaceTitle'),
        message: t('zip.replaceConfirm'),
        acceptLabel: t('zip.import'),
      }))
    )
      return
    setStep({ kind: 'importing', job: null })
    const controller = new AbortController()
    importAbort.current = controller
    let handedOff = false
    let latestJob: ZipJob | null = null
    try {
      const allCount = plan?.folders.length ?? 0
      const includeFolders =
        selectedFolders && selectedFolders.size < allCount ? [...selectedFolders] : undefined
      const hasBundledXml = (plan?.xml_files ?? 0) > 0
      const report = await importZip(
        projectId,
        id,
        chosen,
        destination,
        (job) => {
          latestJob = { ...job, filename: job.filename || file.name }
          if (mounted.current) setStep({ kind: 'importing', job: latestJob })
          if (job.status === 'running') onProgress?.(latestJob)
        },
        pollMs,
        includeFolders,
        {
          signal: onJobStarted ? controller.signal : undefined,
          annotations: hasBundledXml
            ? { import_annotations: importAnnotations, annotation_mode: annotationMode }
            : undefined,
          onStarted: (jobId) => {
            const initial: ZipJob = {
              id: jobId,
              project_id: projectId,
              filename: file.name,
              status: 'running',
              phase: 'extracting',
              current: 0,
              total: 0,
              report: null,
              error: null,
            }
            latestJob = initial
            onJobStarted?.(initial)
          },
        },
      )
      const finished: ZipJob = {
        ...(latestJob ?? {
          filename: file.name,
          phase: 'registering',
          current: report.registered,
          total: report.registered,
        }),
        status: 'done',
        report,
        error: null,
      }
      if (mounted.current) setStep({ kind: 'done', report })
      onJobFinished?.(finished)
      onImported()
    } catch (e) {
      if (controller.signal.aborted && onJobStarted) {
        handedOff = true
        return
      }
      const message = describeError(e).messaggio
      const failed: ZipJob = {
        ...(latestJob ?? {
          filename: file.name,
          phase: 'extracting',
          current: 0,
          total: 0,
        }),
        status: 'failed',
        report: null,
        error: message,
      }
      if (mounted.current) setStep({ kind: 'failed', message })
      onJobFinished?.(failed)
    } finally {
      if (!handedOff) onProgress?.(null)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    abort.current = controller
    void (async () => {
      try {
        const id = await uploadZip(
          projectId,
          file,
          (sent, size, retrying) => setStep({ kind: 'uploading', sent, size, retrying }),
          controller.signal,
        )
        uploadId.current = id
        setStep({ kind: 'inspecting' })
        const plan = await inspectZip(projectId, id)
        setLayout(plan.needs_choice ? 'collections' : 'flat')
        setSelectedFolders(plan.needs_choice ? new Set(plan.folders.map((f) => f.name)) : null)
        setDestination((cur) =>
          cur.kind === 'new' && !cur.name
            ? { kind: 'new', name: defaultCollectionName(plan, file.name) }
            : cur,
        )
        setStep({ kind: 'choosing', plan })
      } catch (e) {
        if (!controller.signal.aborted) fail(e)
      }
    })()
    return () => controller.abort()
    // The dialog handles one file for its whole life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const busy = step.kind === 'uploading' || step.kind === 'inspecting' || step.kind === 'importing'
  const close = () => {
    if (step.kind === 'uploading') abort.current?.abort()
    onClose()
  }

  const noFolderSelected =
    step.kind === 'choosing' &&
    step.plan.needs_choice &&
    selectedFolders != null &&
    selectedFolders.size === 0 &&
    step.plan.loose_files === 0

  const footer =
    step.kind === 'choosing' ? (
      <>
        <button type="button" className="btn" onClick={close}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={
            noFolderSelected ||
            (layout === 'flat' && destination.kind === 'new' && !destination.name.trim())
          }
          onClick={() => uploadId.current && void runImport(uploadId.current, layout, step.plan)}
        >
          {t('zip.import')}
        </button>
      </>
    ) : (
      <button type="button" className={busy ? 'btn' : 'btn btn-primary'} onClick={close}>
        {busy && step.kind === 'uploading' ? t('common.cancel') : t('common.close')}
      </button>
    )

  const zipPhase = step.kind === 'importing' ? (step.job?.phase ?? 'starting') : step.kind
  useEffect(() => {
    const key = `zip-import:${file.name}`
    if (zipPhase === 'uploading') {
      announce(t('zip.uploadingLabel'), { dedupeKey: key })
    } else if (zipPhase === 'inspecting') {
      announce(t('zip.inspecting'), { dedupeKey: key })
    } else if (
      zipPhase === 'extracting' ||
      zipPhase === 'registering' ||
      zipPhase === 'annotating' ||
      zipPhase === 'starting'
    ) {
      announce(t('zip.importingLabel'), { dedupeKey: key })
    }
    return () => {
      announce('', { dedupeKey: key })
    }
  }, [zipPhase, file.name, announce, t])

  return (
    <Modal
      title={t('zip.title', { name: file.name })}
      onClose={close}
      closeOnBackdrop={!busy}
      footer={footer}
    >
      <div className="p-3">
        {step.kind === 'uploading' && (
          <div>
            <p className="text-[13px]">
              {t('zip.uploading', { sent: mb(step.sent), size: mb(step.size) })}
            </p>
            <Bar value={step.size ? step.sent / step.size : 0} label={t('zip.uploadingLabel')} />
            {step.retrying && (
              <p role="status" className="mt-2 text-[12px] text-[color:var(--color-warn)]">
                {t('zip.retrying')}
              </p>
            )}
          </div>
        )}
        {step.kind === 'inspecting' && (
          <p role="status" className="text-[13px]">
            {t('zip.inspecting')}
          </p>
        )}
        {step.kind === 'importing' && (
          <div>
            <p className="text-[13px]">
              {step.job && step.job.total > 0
                ? t(
                    step.job.phase === 'extracting'
                      ? 'zip.extracting'
                      : step.job.phase === 'annotating'
                        ? 'zip.annotating'
                        : 'zip.registering',
                    {
                      current: step.job.current,
                      total: step.job.total,
                    },
                  )
                : t('zip.starting')}
            </p>
            <Bar
              value={step.job && step.job.total ? step.job.current / step.job.total : 0}
              label={t('zip.importingLabel')}
            />
            {(step.job?.phase === 'registering' || step.job?.phase === 'annotating') && (
              <p className="mt-2 text-[12px] text-[color:var(--color-ink-3)]">
                {t('zip.inBackground')}
              </p>
            )}
          </div>
        )}
        {step.kind === 'choosing' && (
          <div className="space-y-4">
            {(() => {
              const xmlCount = step.plan.xml_files ?? 0
              const xmlFormatLabel =
                step.plan.xml_formats && step.plan.xml_formats.length > 0
                  ? step.plan.xml_formats.join(' / ')
                  : 'XML'
              return (
                <>
                  <div className="space-y-1">
                    <p className="text-[13px]">
                      {xmlCount > 0
                        ? t('zip.filesAndXmlFound', {
                            pages: tn('zip.pages', step.plan.files),
                            xml: tn('zip.xmlFiles', xmlCount, { format: xmlFormatLabel }),
                          })
                        : tn('zip.filesFound', step.plan.files)}
                    </p>
                    {step.plan.has_mets && (
                      <p className="text-[12px] text-[color:var(--color-ink-2)]">
                        {t('zip.metsDetected', { name: step.plan.mets_filename || 'METS.xml' })}
                      </p>
                    )}
                  </div>
                  {xmlCount > 0 && (
                    <div className="space-y-3 rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-3">
                      <label className="flex cursor-pointer items-center justify-between gap-3">
                        <span className="flex items-center gap-2 text-[13px] font-medium text-[color:var(--color-ink)]">
                          <input
                            type="checkbox"
                            checked={importAnnotations}
                            onChange={(e) => setImportAnnotations(e.target.checked)}
                          />
                          <span>{t('zip.importAnnotations')}</span>
                        </span>
                        <span className="mono shrink-0 text-[12px] text-[color:var(--color-ink-2)]">
                          {xmlCount} {xmlFormatLabel}
                        </span>
                      </label>
                      {importAnnotations && (
                        <div className="space-y-2 border-t border-[color:var(--color-rule)] pt-2.5">
                          <div className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
                            {t('xmlImport.existingHeading')}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                            {(
                              [
                                ['merge', 'xmlImport.modeMergeTitle'],
                                ['replace_drafts', 'xmlImport.modeDraftsTitle'],
                                ['replace', 'xmlImport.modeReplaceTitle'],
                              ] as const
                            ).map(([value, labelKey]) => (
                              <label
                                key={value}
                                className="flex cursor-pointer items-center gap-2 text-[13px]"
                              >
                                <input
                                  type="radio"
                                  name="zip-annotation-mode"
                                  checked={annotationMode === value}
                                  onChange={() => setAnnotationMode(value)}
                                />
                                <span>{t(labelKey)}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )
            })()}
            {step.plan.needs_choice && (
              <fieldset className="space-y-3">
                <legend className="mb-2 text-[13px]">
                  {tn('zip.foldersFound', step.plan.folders.length)}
                </legend>
                <ul className="max-h-40 overflow-auto border border-[color:var(--color-rule)] text-[12px]">
                  {step.plan.folders.map((folder) => {
                    const checked = selectedFolders ? selectedFolders.has(folder.name) : true
                    return (
                      <li
                        key={folder.name}
                        className="border-b border-[color:var(--color-rule)] last:border-b-0"
                      >
                        <label className="flex cursor-pointer items-center justify-between gap-3 px-2 py-1 hover:bg-[color:var(--color-fill)]">
                          <span className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setSelectedFolders((cur) => {
                                  const next = new Set(cur ?? step.plan.folders.map((f) => f.name))
                                  if (e.target.checked) next.add(folder.name)
                                  else next.delete(folder.name)
                                  return next
                                })
                              }}
                            />
                            <span className="truncate">{folder.name}</span>
                          </span>
                          <span className="mono shrink-0 text-[color:var(--color-ink-2)]">
                            {tn('zip.files', folder.files)}
                          </span>
                        </label>
                      </li>
                    )
                  })}
                </ul>
                <label className="flex items-start gap-2 text-[13px]">
                  <input
                    type="radio"
                    name="zip-layout"
                    checked={layout === 'collections'}
                    onChange={() => setLayout('collections')}
                  />
                  <span>
                    <b className="font-semibold">{t('zip.layoutCollections')}</b>
                    <span className="block text-[12px] text-[color:var(--color-ink-2)]">
                      {t('zip.layoutCollectionsHint')}
                      {step.plan.loose_files > 0 && (
                        <> {tn('zip.looseFiles', step.plan.loose_files)}</>
                      )}
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-[13px]">
                  <input
                    type="radio"
                    name="zip-layout"
                    checked={layout === 'flat'}
                    onChange={() => setLayout('flat')}
                  />
                  <span>
                    <b className="font-semibold">{t('zip.layoutFlat')}</b>
                    <span className="block text-[12px] text-[color:var(--color-ink-2)]">
                      {t('zip.layoutFlatHint')}
                    </span>
                  </span>
                </label>
              </fieldset>
            )}
            {layout === 'flat' && (
              <fieldset className="space-y-2.5">
                <legend className="mb-2 text-[13px] font-semibold">{t('zip.whereTitle')}</legend>
                <label className="flex items-center gap-2 text-[13px]">
                  <input
                    type="radio"
                    name="zip-destination"
                    checked={destination.kind === 'new'}
                    onChange={() =>
                      setDestination({
                        kind: 'new',
                        name: defaultCollectionName(step.plan, file.name),
                      })
                    }
                  />
                  <span className="shrink-0">{t('zip.whereNew')}</span>
                  <input
                    className="fld min-w-0 flex-1"
                    aria-label={t('collections.name')}
                    maxLength={120}
                    value={destination.kind === 'new' ? destination.name : ''}
                    placeholder={defaultCollectionName(step.plan, file.name)}
                    onFocus={() =>
                      destination.kind !== 'new' &&
                      setDestination({
                        kind: 'new',
                        name: defaultCollectionName(step.plan, file.name),
                      })
                    }
                    onChange={(e) => setDestination({ kind: 'new', name: e.target.value })}
                  />
                </label>
                {collections.length > 0 && (
                  <label className="flex items-center gap-2 text-[13px]">
                    <input
                      type="radio"
                      name="zip-destination"
                      checked={destination.kind === 'existing'}
                      onChange={() => setDestination({ kind: 'existing', id: collections[0].id })}
                    />
                    <span className="shrink-0">{t('zip.whereExisting')}</span>
                    <Select
                      className="fld min-w-0 flex-1"
                      ariaLabel={t('zip.whereExisting')}
                      value={destination.kind === 'existing' ? String(destination.id) : ''}
                      onChange={(v) => v && setDestination({ kind: 'existing', id: Number(v) })}
                      options={[
                        ...(destination.kind !== 'existing' ? [{ value: '', label: '—' }] : []),
                        ...collections.map((c) => ({
                          value: String(c.id),
                          label: `${c.name} (${c.pages})`,
                        })),
                      ]}
                    />
                  </label>
                )}
                <label className="flex items-center gap-2 text-[13px]">
                  <input
                    type="radio"
                    name="zip-destination"
                    checked={destination.kind === 'none'}
                    onChange={() => setDestination({ kind: 'none' })}
                  />
                  <span>{t('collections.none')}</span>
                </label>
                <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('zip.whereHint')}</p>
              </fieldset>
            )}
            {step.plan.skipped_total > 0 && (
              <p className="text-[12px] text-[color:var(--color-ink-2)]">
                {tn('zip.willSkip', step.plan.skipped_total)}
              </p>
            )}
          </div>
        )}
        {step.kind === 'done' && <ZipSummary report={step.report} />}
        {step.kind === 'failed' && (
          <p role="alert" className="text-[13px] text-[color:var(--color-sig-text)]">
            {step.message}
          </p>
        )}
      </div>
    </Modal>
  )
}

export function ZipSummary({ report }: { report: ZipReport }) {
  const { t } = useI18n()
  return (
    <div role="status" className="space-y-3 text-[13px]">
      <p className="text-[15px] font-semibold">{tn('zip.imported', report.registered)}</p>
      {(report.collections.length > 0 || report.unassigned_pages > 0) && (
        <ul className="border border-[color:var(--color-rule)] text-[12px]">
          {report.collections.map((c) => (
            <li
              key={c.id}
              className="flex justify-between gap-3 border-b border-[color:var(--color-rule)] px-2 py-1 last:border-b-0"
            >
              <span className="truncate">
                {c.name}{' '}
                <span className="text-[color:var(--color-ink-2)]">
                  · {t(c.created ? 'zip.created' : 'zip.existing')}
                </span>
              </span>
              <span className="mono">{tn('zip.pages', c.pages)}</span>
            </li>
          ))}
          {report.unassigned_pages > 0 && (
            <li className="flex justify-between gap-3 px-2 py-1">
              <span>{t('collections.none')}</span>
              <span className="mono">{tn('zip.pages', report.unassigned_pages)}</span>
            </li>
          )}
        </ul>
      )}
      {report.duplicates > 0 && <p>{tn('zip.duplicates', report.duplicates)}</p>}
      {(report.annotations_blocks_imported ?? 0) > 0 && (
        <p className="font-medium text-[color:var(--color-ink)]">
          {tn('zip.annotationsImported', report.annotations_blocks_imported ?? 0, {
            pages: tn('zip.pages', report.annotations_pages_updated ?? 0),
          })}
        </p>
      )}
      {(report.annotations_unmatched ?? 0) > 0 && (
        <p className="text-[12px] text-[color:var(--color-ink-2)]">
          {tn('zip.annotationsUnmatched', report.annotations_unmatched ?? 0)}
        </p>
      )}
      {(report.annotations_fallback_labels ?? 0) > 0 && (
        <p className="text-[12px] text-[color:var(--color-warn)]">
          {tn('xmlImport.fallbackWarning', report.annotations_fallback_labels ?? 0)}
        </p>
      )}
      {report.skipped_total > 0 && (
        <div>
          <p className="font-semibold">{tn('zip.skipped', report.skipped_total)}</p>
          <ul className="mt-1 list-inside list-disc text-[12px]">
            {ZIP_SKIP_REASONS.filter((r) => report.skipped_counts[r]).map((r) => (
              <li key={r}>
                {t(`zip.reason.${r}`)}: <span className="mono">{report.skipped_counts[r]}</span>
              </li>
            ))}
          </ul>
          <details className="mt-1 text-[12px]">
            <summary className="cursor-pointer">{t('zip.skippedNames')}</summary>
            <ul className="mono mt-1 max-h-32 overflow-auto text-[11px]">
              {report.skipped.map((s, i) => (
                <li key={i} className="break-all">
                  {s.name} — {t(`zip.reason.${s.reason}`)}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}
      {report.errors.length > 0 && (
        <div>
          <p className="font-semibold">{tn('zip.errors', report.errors.length)}</p>
          <ul className="mono mt-1 max-h-32 overflow-auto text-[11px]">
            {report.errors.map((e, i) => (
              <li key={i} className="break-all">
                {e}
              </li>
            ))}
          </ul>
        </div>
      )}
      {report.ignored > 0 && (
        <p className="text-[12px] text-[color:var(--color-ink-2)]">
          {tn('zip.ignored', report.ignored)}
        </p>
      )}
    </div>
  )
}
