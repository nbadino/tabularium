import { useState } from 'react'
import { tn, useI18n } from '../i18n'
import type { RetryInfo } from '../lib/uploadBatches'
import type { ZipJob, ZipReport } from '../lib/zipImport'
import type { IiifJob, IiifReport } from './IiifImportDialog'
import { IiifSummary } from './IiifImportDialog'
import { Modal } from './ui'
import { ZipSummary } from './ZipImportDialog'

export interface IngestionActivityBarProps {
  uploadProgress: { sent: number; total: number } | null
  uploadRetry: RetryInfo | null
  queuedUploadCount: number
  uploadCancelled: { sent: number; total: number } | null
  onCancelUpload: () => void
  onDismissUploadCancelled: () => void
  zipJobs: ZipJob[]
  zipWaitingCount: number
  iiifJobs: IiifJob[]
  stoppingIiifIds: Set<string>
  onStopIiif: (jobId: string) => void
  onDismissJob: (key: string) => void
}

type SummaryModalState =
  | { kind: 'zip'; title: string; report: ZipReport }
  | { kind: 'iiif'; title: string; report: IiifReport }
  | null

function ThinProgressBar({ value, label }: { value: number; label: string }) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  const pct = Math.round(clamped * 100)
  return (
    <div
      className="h-1 w-full overflow-hidden rounded-[var(--radius-sm)] bg-[color:var(--color-fill-2)]"
      role="progressbar"
      aria-label={label}
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className="h-full rounded-[var(--radius-sm)] bg-[color:var(--color-sig)] transition-[width] duration-300"
        style={{ width: `${clamped > 0 ? Math.max(3, clamped * 100) : 0}%` }}
      />
    </div>
  )
}

function WarningIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M8 2.2L14.2 13.2H1.8L8 2.2Z" />
      <path d="M8 6.2V9.2" />
      <circle cx="8" cy="11.3" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  )
}

/**
 * Unified project-level ingestion activity bar rendered above the page gallery.
 * Tracks active folder uploads (with retry backoff, queued drops, and cancel),
 * background ZIP imports, background IIIF imports (with inline stop), and
 * dismissible terminal summaries or error notices.
 */
export default function IngestionActivityBar({
  uploadProgress,
  uploadRetry,
  queuedUploadCount,
  uploadCancelled,
  onCancelUpload,
  onDismissUploadCancelled,
  zipJobs,
  zipWaitingCount,
  iiifJobs,
  stoppingIiifIds,
  onStopIiif,
  onDismissJob,
}: IngestionActivityBarProps) {
  const { t } = useI18n()
  const [summaryModal, setSummaryModal] = useState<SummaryModalState>(null)

  const runningZipJobs = zipJobs.filter((j) => j.status === 'running')
  const finishedZipJobs = zipJobs.filter((j) => j.status !== 'running')
  const runningIiifJobs = iiifJobs.filter((j) => j.status === 'running')
  const finishedIiifJobs = iiifJobs.filter((j) => j.status !== 'running')

  const activeCount = (uploadProgress ? 1 : 0) + runningZipJobs.length + runningIiifJobs.length
  const completedCount =
    (uploadCancelled && !uploadProgress ? 1 : 0) + finishedZipJobs.length + finishedIiifJobs.length

  if (activeCount === 0 && completedCount === 0) return null

  return (
    <>
      <section
        aria-label={t('ingestion.title')}
        className="mb-3 overflow-hidden rounded-[var(--radius-lg)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)]"
      >
        <div className="flex items-center justify-between gap-2 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3.5 py-2">
          <h2 className="text-[12px] font-semibold text-[color:var(--color-ink-2)]">
            {t('ingestion.title')}
          </h2>
          <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
            {activeCount > 0
              ? tn('ingestion.activeTasks', activeCount)
              : tn('ingestion.completedTasks', completedCount)}
          </span>
        </div>

        <div className="divide-y divide-[color:var(--color-rule)]">
          {/* Active folder/file upload */}
          {uploadProgress && (
            <div
              role="status"
              className="flex flex-col justify-between gap-3 px-3.5 py-3 md:flex-row md:items-center"
            >
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-[color:var(--color-ink)]">
                    {t('project.uploadProgress', {
                      sent: uploadProgress.sent,
                      total: uploadProgress.total,
                    })}
                  </span>
                  {queuedUploadCount > 0 && (
                    <span className="text-[12px] text-[color:var(--color-ink-2)]">
                      {tn('ingestion.queuedNext', queuedUploadCount)}
                    </span>
                  )}
                </div>
                <ThinProgressBar
                  value={uploadProgress.total ? uploadProgress.sent / uploadProgress.total : 0}
                  label={t('project.uploading')}
                />
                {uploadRetry && (
                  <p className="flex items-center gap-1.5 pt-0.5 text-[12px] text-[color:var(--color-warn)]">
                    <WarningIcon />
                    <span>
                      {t('ingestion.retrying', {
                        attempt: uploadRetry.attempt,
                        max: uploadRetry.maxAttempts,
                        seconds: Math.max(1, Math.round(uploadRetry.delayMs / 1000)),
                      })}
                    </span>
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center">
                <button type="button" className="btn btn-sm" onClick={onCancelUpload}>
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          )}

          {/* Dismissible cancelled upload notice */}
          {uploadCancelled && !uploadProgress && (
            <div
              role="status"
              className="flex flex-col justify-between gap-2 border-l-[3px] border-l-[color:var(--color-warn)] bg-[color:var(--color-warn-wash)] px-3.5 py-2.5 md:flex-row md:items-center"
            >
              <p className="text-[13px] text-[color:var(--color-ink)]">
                {t('ingestion.uploadCancelled', {
                  sent: uploadCancelled.sent,
                  total: uploadCancelled.total,
                })}
              </p>
              <div className="flex shrink-0 items-center">
                <button
                  type="button"
                  className="px-2 py-1 text-[12px] font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]"
                  onClick={onDismissUploadCancelled}
                >
                  {t('ingestion.dismiss')}
                </button>
              </div>
            </div>
          )}

          {/* Active background ZIP jobs */}
          {runningZipJobs.map((job, idx) => {
            const name = job.filename || 'archive.zip'
            const progressLabel =
              job.total > 0
                ? t(
                    job.phase === 'extracting'
                      ? 'ingestion.zipExtracting'
                      : job.phase === 'annotating'
                        ? 'ingestion.zipAnnotating'
                        : 'ingestion.zipImporting',
                    {
                      name,
                      current: job.current,
                      total: job.total,
                    },
                  )
                : t('ingestion.zipStarting', { name })
            return (
              <div
                key={job.id ?? `zip-running-${idx}`}
                role="status"
                className="flex flex-col justify-between gap-3 px-3.5 py-3 md:flex-row md:items-center"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-medium text-[color:var(--color-ink)]">
                      {progressLabel}
                    </span>
                    {idx === 0 && zipWaitingCount > 0 && (
                      <span className="text-[12px] text-[color:var(--color-ink-2)]">
                        {tn('ingestion.zipQueued', zipWaitingCount)}
                      </span>
                    )}
                  </div>
                  <ThinProgressBar
                    value={job.total ? job.current / job.total : 0}
                    label={t('zip.importingLabel')}
                  />
                </div>
              </div>
            )
          })}

          {/* Active background IIIF jobs */}
          {runningIiifJobs.map((job) => {
            const stopping = stoppingIiifIds.has(job.id)
            return (
              <div
                key={job.id}
                role="status"
                className="flex flex-col justify-between gap-3 px-3.5 py-3 md:flex-row md:items-center"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-medium text-[color:var(--color-ink)]">
                      {job.label} ·{' '}
                      {t('iiif.downloading', { current: job.current, total: job.total })}
                    </span>
                  </div>
                  <ThinProgressBar
                    value={job.total ? job.current / job.total : 0}
                    label={t('iiif.progress')}
                  />
                </div>
                <div className="flex shrink-0 items-center">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={stopping}
                    onClick={() => onStopIiif(job.id)}
                  >
                    {t(stopping ? 'iiif.stopping' : 'iiif.stop')}
                  </button>
                </div>
              </div>
            )
          })}

          {/* Terminal ZIP jobs */}
          {finishedZipJobs.map((job, idx) => {
            const id = job.id ?? `zip-done-${idx}`
            const name = job.filename || 'archive.zip'
            const isFailed = job.status === 'failed'
            const hasWarnings =
              !isFailed &&
              Boolean(job.report && (job.report.errors.length > 0 || job.report.skipped_total > 0))
            const toneClass = isFailed
              ? 'border-l-[3px] border-l-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)]'
              : hasWarnings
                ? 'border-l-[3px] border-l-[color:var(--color-warn)] bg-[color:var(--color-warn-wash)]'
                : 'bg-[color:var(--color-sheet)]'
            const headline = isFailed
              ? t('ingestion.zipFailed', { name })
              : job.report
                ? job.report.errors.length > 0
                  ? `${name} · ${tn('zip.errors', job.report.errors.length)}`
                  : `${name} · ${tn('zip.imported', job.report.registered)}`
                : name
            const previewItems = job.report?.errors.slice(0, 3) ?? []
            return (
              <div
                key={id}
                role={isFailed ? 'alert' : 'status'}
                className={`flex flex-col justify-between gap-3 px-3.5 py-3 md:flex-row md:items-center ${toneClass}`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-[13px] font-medium text-[color:var(--color-ink)]">
                    {headline}
                  </div>
                  {isFailed && job.error && (
                    <p className="text-[12px] text-[color:var(--color-sig-text)] [overflow-wrap:anywhere]">
                      {job.error}
                    </p>
                  )}
                  {!isFailed && previewItems.length > 0 && (
                    <div className="mono truncate text-[11px] text-[color:var(--color-ink-2)]">
                      {previewItems.join(' · ')}
                    </div>
                  )}
                  {!isFailed &&
                    previewItems.length === 0 &&
                    job.report &&
                    job.report.skipped_total > 0 && (
                      <div className="text-[12px] text-[color:var(--color-ink-2)]">
                        {tn('zip.skipped', job.report.skipped_total)}
                      </div>
                    )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {job.report && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        setSummaryModal({ kind: 'zip', title: name, report: job.report! })
                      }
                    >
                      {t('ingestion.viewSummary')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="px-2 py-1 text-[12px] font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]"
                    onClick={() => onDismissJob(`zip:${id}`)}
                  >
                    {t('ingestion.dismiss')}
                  </button>
                </div>
              </div>
            )
          })}

          {/* Terminal IIIF jobs */}
          {finishedIiifJobs.map((job) => {
            const isFailed = job.status === 'failed'
            const hasWarnings =
              !isFailed &&
              Boolean(
                job.report &&
                  (job.report.failed > 0 ||
                    job.report.stopped ||
                    job.report.reduced > 0 ||
                    job.report.cancelled),
              )
            const toneClass = isFailed
              ? 'border-l-[3px] border-l-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)]'
              : hasWarnings
                ? 'border-l-[3px] border-l-[color:var(--color-warn)] bg-[color:var(--color-warn-wash)]'
                : 'bg-[color:var(--color-sheet)]'
            const headline = isFailed
              ? t('ingestion.iiifFailed', { label: job.label })
              : job.report && job.report.failed > 0
                ? `${job.label} · ${tn('iiif.failed', job.report.failed)}`
                : job.report
                  ? `${job.label} · ${tn('iiif.imported', job.report.registered)}`
                  : job.label
            const previewItems = job.report?.errors.slice(0, 3) ?? []
            return (
              <div
                key={job.id}
                role={isFailed ? 'alert' : 'status'}
                className={`flex flex-col justify-between gap-3 px-3.5 py-3 md:flex-row md:items-center ${toneClass}`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-[13px] font-medium text-[color:var(--color-ink)]">
                    {headline}
                  </div>
                  {isFailed && job.error && (
                    <p className="text-[12px] text-[color:var(--color-sig-text)] [overflow-wrap:anywhere]">
                      {job.error}
                    </p>
                  )}
                  {!isFailed && previewItems.length > 0 && (
                    <div className="mono truncate text-[11px] text-[color:var(--color-ink-2)]">
                      {previewItems.join(' · ')}
                    </div>
                  )}
                  {!isFailed && previewItems.length === 0 && job.report?.stopped && (
                    <p className="text-[12px] text-[color:var(--color-sig-text)]">
                      {job.report.stopped}
                    </p>
                  )}
                  {!isFailed &&
                    previewItems.length === 0 &&
                    !job.report?.stopped &&
                    job.report?.cancelled && (
                      <p className="text-[12px] text-[color:var(--color-ink-2)]">
                        {t('iiif.cancelled')}
                      </p>
                    )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {job.report && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        setSummaryModal({ kind: 'iiif', title: job.label, report: job.report! })
                      }
                    >
                      {t('ingestion.viewSummary')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="px-2 py-1 text-[12px] font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]"
                    onClick={() => onDismissJob(`iiif:${job.id}`)}
                  >
                    {t('ingestion.dismiss')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </section>

      {summaryModal && (
        <Modal
          title={summaryModal.title || t('ingestion.summaryTitle')}
          onClose={() => setSummaryModal(null)}
          footer={
            <button type="button" className="btn btn-primary" onClick={() => setSummaryModal(null)}>
              {t('common.close')}
            </button>
          }
        >
          <div className="p-3 text-[13px]">
            {summaryModal.kind === 'zip' ? (
              <ZipSummary report={summaryModal.report} />
            ) : (
              <IiifSummary report={summaryModal.report} />
            )}
          </div>
        </Modal>
      )}
    </>
  )
}
