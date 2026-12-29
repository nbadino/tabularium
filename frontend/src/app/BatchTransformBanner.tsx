import { tn, useI18n } from '../i18n'
import type { BatchTransformAngle, BatchTransformJob, BatchTransformOperation } from '../lib/types'

export function batchTransformActionLabel(
  operation: BatchTransformOperation,
  angle: BatchTransformAngle | null | undefined,
  t: (key: string) => string,
): string {
  if (operation === 'rotate') {
    if (angle === 270) return t('batchTransform.rotate90Ccw')
    if (angle === 180) return t('batchTransform.rotate180')
    return t('batchTransform.rotate90Cw')
  }
  if (operation === 'deskew') return t('batchTransform.autoDeskew')
  return t('batchTransform.reset')
}

export interface BatchTransformBannerProps {
  job: BatchTransformJob
  cancelling: boolean
  onCancel: () => void
  onDismiss: () => void
  resolvePageLabel?: (pageId: number) => string
}

export default function BatchTransformBanner({
  job,
  cancelling,
  onCancel,
  onDismiss,
  resolvePageLabel,
}: BatchTransformBannerProps) {
  const { t } = useI18n()
  const action = batchTransformActionLabel(job.operation, job.angle, t)

  if (job.status === 'running') {
    const ratio = job.total > 0 ? Math.max(0, Math.min(1, job.current / job.total)) : 0
    const pct = Math.round(ratio * 100)
    return (
      <section
        data-testid="batch-transform-banner"
        role="status"
        className="mb-3 flex flex-col justify-between gap-3 rounded-[var(--radius-lg)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] px-3.5 py-2.5 md:flex-row md:items-center"
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-[color:var(--color-ink)]">
              {t('batchTransform.running', {
                action,
                current: job.current,
                total: job.total,
              })}
            </span>
            <span className="mono text-[11px] tabular-nums text-[color:var(--color-ink-2)]">
              {pct}%
            </span>
          </div>
          <div
            className="h-1 w-full overflow-hidden rounded-[var(--radius-sm)] bg-[color:var(--color-fill-2)]"
            role="progressbar"
            aria-label={t('batchTransform.progressLabel')}
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="h-full rounded-[var(--radius-sm)] bg-[color:var(--color-sig)] transition-[width] duration-300"
              style={{ width: `${ratio > 0 ? Math.max(3, ratio * 100) : 0}%` }}
            />
          </div>
        </div>
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            data-testid="batch-transform-cancel"
            className="btn btn-sm"
            disabled={cancelling}
            onClick={onCancel}
          >
            {cancelling ? t('batchTransform.cancelling') : t('common.cancel')}
          </button>
        </div>
      </section>
    )
  }

  const isFailed = job.status === 'failed'
  const isCancelled = job.status === 'cancelled' || Boolean(job.cancelled)
  const hasWarnings =
    !isFailed && (isCancelled || job.failed.length > 0 || job.skipped_ids.length > 0)
  const toneClass = isFailed
    ? 'border-l-[3px] border-l-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)]'
    : hasWarnings
      ? 'border-l-[3px] border-l-[color:var(--color-warn)] bg-[color:var(--color-warn-wash)]'
      : 'border-l-[3px] border-l-[color:var(--color-ok)] bg-[color:var(--color-sheet)]'

  const headline = isFailed
    ? t('batchTransform.failedHeadline', { action })
    : isCancelled
      ? t('batchTransform.cancelledHeadline', { action })
      : t('batchTransform.doneHeadline', { action })

  const remaining = isCancelled ? Math.max(0, job.total - job.current) : 0
  const parts: string[] = []
  if (
    job.transformed_ids.length > 0 ||
    (!isCancelled &&
      !isFailed &&
      job.skipped_ids.length === 0 &&
      job.noop_ids.length === 0 &&
      job.failed.length === 0)
  ) {
    parts.push(tn('batchTransform.summaryTransformed', job.transformed_ids.length))
  }
  if (job.skipped_ids.length > 0) {
    parts.push(tn('batchTransform.summarySkipped', job.skipped_ids.length))
  }
  if (job.noop_ids.length > 0) {
    parts.push(tn('batchTransform.summaryNoop', job.noop_ids.length))
  }
  if (remaining > 0) {
    parts.push(tn('batchTransform.summaryRemaining', remaining))
  }
  if (job.failed.length > 0) {
    parts.push(tn('batchTransform.summaryFailed', job.failed.length))
  }

  const failurePreview = job.failed
    .slice(0, 3)
    .map((f) => `${resolvePageLabel ? resolvePageLabel(f.page_id) : `#${f.page_id}`}: ${f.error}`)

  return (
    <section
      data-testid="batch-transform-banner"
      role={isFailed ? 'alert' : 'status'}
      className={`mb-3 flex flex-col justify-between gap-2 rounded-[var(--radius-lg)] border border-[color:var(--color-rule-strong)] px-3.5 py-2.5 md:flex-row md:items-center ${toneClass}`}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px]">
          <span className="font-medium text-[color:var(--color-ink)]">{headline}</span>
          {parts.length > 0 && (
            <span className="text-[12px] text-[color:var(--color-ink-2)]">{parts.join(' · ')}</span>
          )}
        </div>
        {isFailed && job.error && (
          <p className="text-[12px] text-[color:var(--color-sig-text)] [overflow-wrap:anywhere]">
            {job.error}
          </p>
        )}
        {failurePreview.length > 0 && (
          <div className="mono truncate text-[11px] text-[color:var(--color-ink-2)]">
            {failurePreview.join(' · ')}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center">
        <button
          type="button"
          data-testid="batch-transform-dismiss"
          className="px-2 py-1 text-[12px] font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]"
          onClick={onDismiss}
        >
          {t('batchTransform.dismiss')}
        </button>
      </div>
    </section>
  )
}
