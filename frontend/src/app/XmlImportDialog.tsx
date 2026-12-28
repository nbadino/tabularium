import { useRef, useState } from 'react'
import { tn, useI18n } from '../i18n'
import type {
  XmlImportItem,
  XmlImportMode,
  XmlImportPreview,
  XmlImportResult,
} from '../lib/xmlImport'
import { commitXmlImport, previewXmlImport } from '../lib/xmlImport'
import { ErrorNotice, Loading, Modal, WarnNotice } from './ui'

type Step =
  | { kind: 'pick' }
  | { kind: 'inspecting'; files: File[] }
  | { kind: 'preview'; files: File[]; preview: XmlImportPreview }
  | { kind: 'importing'; files: File[]; preview: XmlImportPreview }
  | { kind: 'done'; result: XmlImportResult }

function filesLabel(files: File[], multipleLabel: (n: number) => string): string {
  if (files.length === 1) return files[0].name
  return multipleLabel(files.length)
}

/**
 * PAGE XML and ALTO XML annotation import dialog: file picker, automatic filename matching
 * preview, conflict mode selector (`merge`, `replace_drafts`, `replace`), and final summary.
 */
export default function XmlImportDialog({
  projectId,
  onClose,
  onImported,
}: {
  projectId: number
  onClose: () => void
  onImported: () => void
}) {
  const { t } = useI18n()
  const [step, setStep] = useState<Step>({ kind: 'pick' })
  const [mode, setMode] = useState<XmlImportMode>('replace_drafts')
  const [error, setError] = useState<unknown>(null)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const handleFiles = async (list: FileList | File[] | null) => {
    const picked = list ? Array.from(list) : []
    if (picked.length === 0) return
    setError(null)
    setStep({ kind: 'inspecting', files: picked })
    try {
      const preview = await previewXmlImport(projectId, picked)
      setStep({ kind: 'preview', files: picked, preview })
    } catch (e) {
      setError(e)
      setStep({ kind: 'pick' })
    }
  }

  const handleCommit = async () => {
    if (step.kind !== 'preview') return
    setError(null)
    const { files, preview } = step
    setStep({ kind: 'importing', files, preview })
    try {
      const result = await commitXmlImport(projectId, files, mode)
      setStep({ kind: 'done', result })
      onImported()
    } catch (e) {
      setError(e)
      setStep({ kind: 'preview', files, preview })
    }
  }

  const busy = step.kind === 'inspecting' || step.kind === 'importing'

  const renderStatus = (item: XmlImportItem) => {
    if (item.status === 'matched') {
      if (item.existing_blocks > 0) {
        return (
          <span className="inline-block rounded-[var(--radius-sm)] border border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] px-1.5 py-0.5 font-mono text-[11px] text-[color:var(--color-warn)]">
            {tn('xmlImport.statusExisting', item.existing_blocks)}
          </span>
        )
      }
      return (
        <span className="text-[12px] font-medium text-[color:var(--color-ok)]">
          {t('xmlImport.statusMatched')}
        </span>
      )
    }
    if (item.status === 'unmatched') {
      return (
        <span
          className="inline-block rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-1.5 py-0.5 font-mono text-[11px] text-[color:var(--color-ink-2)]"
          title={item.reason ?? undefined}
        >
          {t('xmlImport.statusSkip')}
        </span>
      )
    }
    return (
      <span
        className="inline-block rounded-[var(--radius-sm)] border border-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)] px-1.5 py-0.5 font-mono text-[11px] text-[color:var(--color-sig-text)]"
        title={item.reason ?? undefined}
      >
        {t('xmlImport.statusInvalid')}
      </span>
    )
  }

  const footer =
    step.kind === 'preview' ? (
      <div className="flex w-full flex-wrap items-center justify-between gap-3">
        <span className="text-[12px] text-[color:var(--color-ink-2)]">
          {step.preview.matched_pages_count > 0
            ? tn('xmlImport.footerSummary', step.preview.matched_pages_count)
            : t('xmlImport.footerNone')}
        </span>
        <div className="flex items-center gap-2">
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={step.preview.matched_pages_count === 0}
            onClick={() => void handleCommit()}
          >
            {t('xmlImport.importButton')}
          </button>
        </div>
      </div>
    ) : step.kind === 'done' ? (
      <button type="button" className="btn btn-primary" onClick={onClose}>
        {t('common.close')}
      </button>
    ) : (
      <button type="button" className="btn" disabled={busy} onClick={onClose}>
        {t('common.cancel')}
      </button>
    )

  return (
    <Modal
      title={t('xmlImport.title')}
      onClose={busy ? () => undefined : onClose}
      wide
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      footer={footer}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept=".xml,.zip"
        className="hidden"
        onChange={(e) => {
          void handleFiles(e.target.files)
          e.target.value = ''
        }}
      />
      <div className="space-y-4 p-4">
        {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}

        {step.kind === 'pick' && (
          <div
            onDragOver={(e) => {
              e.preventDefault()
              setDragging(true)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
            }}
            onDrop={(e) => {
              e.preventDefault()
              setDragging(false)
              void handleFiles(e.dataTransfer.files)
            }}
            data-dragging={dragging || undefined}
            className="flex flex-col items-center gap-2 rounded-[var(--radius-md)] border-2 border-dashed border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] px-6 py-10 text-center data-[dragging]:border-[color:var(--color-sig)]"
          >
            <p className="text-[14px] font-semibold text-[color:var(--color-ink)]">
              {t('xmlImport.choosePrompt')}
            </p>
            <p className="max-w-[58ch] text-[12px] text-[color:var(--color-ink-2)]">
              {t('xmlImport.chooseHint')}
            </p>
            <button
              type="button"
              className="btn btn-primary mt-2"
              onClick={() => inputRef.current?.click()}
            >
              {t('xmlImport.chooseFiles')}
            </button>
          </div>
        )}

        {step.kind === 'inspecting' && (
          <div className="py-8 text-center">
            <Loading label={t('xmlImport.inspecting')} />
          </div>
        )}

        {step.kind === 'importing' && (
          <div className="py-8 text-center">
            <Loading label={t('xmlImport.importing')} />
          </div>
        )}

        {step.kind === 'preview' && (
          <>
            {/* File summary bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3.5 py-2.5">
              <div className="min-w-0 text-[12px] text-[color:var(--color-ink-2)]">
                <span className="font-mono font-medium text-[color:var(--color-ink)]">
                  {filesLabel(step.files, (n) => tn('xmlImport.multipleFiles', n))}
                </span>
                {step.preview.formats.length > 0 && <> · {step.preview.formats.join(', ')}</>}
                {' · '}
                {tn('xmlImport.filesFound', step.preview.total_xml_files)}
                {' · '}
                {t('xmlImport.matchedCount', { count: step.preview.matched_count })}
                {step.preview.unmatched_count > 0 && (
                  <> · {t('xmlImport.unmatchedCount', { count: step.preview.unmatched_count })}</>
                )}
                {step.preview.invalid_count > 0 && (
                  <> · {t('xmlImport.invalidCount', { count: step.preview.invalid_count })}</>
                )}
              </div>
              <button
                type="button"
                className="btn btn-sm shrink-0"
                onClick={() => inputRef.current?.click()}
              >
                {t('xmlImport.changeFile')}
              </button>
            </div>

            {/* Page matching preview table */}
            <div>
              <h3 className="mb-2 text-[13px] font-semibold text-[color:var(--color-ink)]">
                {t('xmlImport.previewHeading')}
              </h3>
              <div className="scroll-pad-sticky-thead max-h-[240px] overflow-auto border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
                <table className="w-full border-collapse text-left">
                  <thead className="sticky top-0 z-10 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]">
                    <tr className="font-mono text-[11px] uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                      <th className="px-3 py-2 font-medium">{t('xmlImport.colFile')}</th>
                      <th className="px-3 py-2 font-medium">{t('xmlImport.colFormat')}</th>
                      <th className="px-3 py-2 font-medium">{t('xmlImport.colPage')}</th>
                      <th className="px-3 py-2 text-right font-medium">
                        {t('xmlImport.colBlocks')}
                      </th>
                      <th className="px-3 py-2 text-right font-medium">
                        {t('xmlImport.colStatus')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[color:var(--color-rule)] text-[12px]">
                    {step.preview.items.map((item, idx) => (
                      <tr key={`${item.file_name}-${idx}`} className="min-h-9">
                        <td className="px-3 py-2 font-mono text-[color:var(--color-ink)]">
                          <div>{item.file_name}</div>
                          {item.reason && item.status === 'invalid' && (
                            <div className="mt-0.5 font-sans text-[11px] text-[color:var(--color-sig-text)]">
                              {item.reason}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-[color:var(--color-ink-2)]">
                          {item.format_short || '—'}
                        </td>
                        <td className="px-3 py-2">
                          {item.page_rel_path ? (
                            <span className="font-mono text-[color:var(--color-ink)]">
                              {item.page_rel_path}
                            </span>
                          ) : (
                            <span className="text-[color:var(--color-ink-2)]">
                              {t('xmlImport.noMatchingPage')}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-[color:var(--color-ink)]">
                          {item.blocks_count}
                        </td>
                        <td className="px-3 py-2 text-right">{renderStatus(item)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {step.preview.fallback_labels_total > 0 && (
              <WarnNotice title={t('xmlImport.previewHeading')}>
                <p className="text-[12px]">
                  {tn('xmlImport.fallbackWarning', step.preview.fallback_labels_total)}
                </p>
              </WarnNotice>
            )}

            {/* Existing annotations conflict mode */}
            <div>
              <h3 className="mb-2 text-[13px] font-semibold text-[color:var(--color-ink)]">
                {t('xmlImport.existingHeading')}
              </h3>
              <div
                className="space-y-1.5"
                role="radiogroup"
                aria-label={t('xmlImport.existingHeading')}
              >
                {[
                  {
                    value: 'merge' as const,
                    title: t('xmlImport.modeMergeTitle'),
                    desc: t('xmlImport.modeMergeDesc'),
                  },
                  {
                    value: 'replace_drafts' as const,
                    title: t('xmlImport.modeDraftsTitle'),
                    desc: t('xmlImport.modeDraftsDesc'),
                  },
                  {
                    value: 'replace' as const,
                    title: t('xmlImport.modeReplaceTitle'),
                    desc: t('xmlImport.modeReplaceDesc'),
                  },
                ].map((opt) => {
                  const selected = mode === opt.value
                  return (
                    <label
                      key={opt.value}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-md)] border p-2.5 transition-colors ${
                        selected
                          ? 'border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)]'
                          : 'border-transparent hover:bg-[color:var(--color-fill)]'
                      }`}
                    >
                      <input
                        type="radio"
                        name="xml_import_mode"
                        value={opt.value}
                        checked={selected}
                        onChange={() => setMode(opt.value)}
                        className="mt-0.5"
                      />
                      <div>
                        <div className="text-[13px] font-medium text-[color:var(--color-ink)]">
                          {opt.title}
                        </div>
                        <div className="text-[12px] text-[color:var(--color-ink-2)]">
                          {opt.desc}
                        </div>
                      </div>
                    </label>
                  )
                })}
              </div>
            </div>

            {mode === 'replace' && step.preview.verified_pages_affected > 0 && (
              <WarnNotice title={t('xmlImport.modeReplaceTitle')}>
                <p className="text-[12px]">
                  {tn('xmlImport.overwriteWarning', step.preview.verified_pages_affected)}
                </p>
              </WarnNotice>
            )}
          </>
        )}

        {step.kind === 'done' && (
          <div className="space-y-3">
            <h3 className="text-[14px] font-semibold text-[color:var(--color-ink)]">
              {t('xmlImport.doneTitle')}
            </h3>
            <ul className="space-y-1 text-[13px] text-[color:var(--color-ink)]">
              <li>{tn('xmlImport.donePages', step.result.pages_updated)}</li>
              <li>{tn('xmlImport.doneBlocks', step.result.blocks_imported)}</li>
              {step.result.blocks_removed > 0 && (
                <li className="text-[color:var(--color-ink-2)]">
                  {tn('xmlImport.doneRemoved', step.result.blocks_removed)}
                </li>
              )}
              {step.result.unmatched_count + step.result.invalid_count > 0 && (
                <li className="text-[color:var(--color-ink-2)]">
                  {tn(
                    'xmlImport.doneSkipped',
                    step.result.unmatched_count + step.result.invalid_count,
                  )}
                </li>
              )}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  )
}
