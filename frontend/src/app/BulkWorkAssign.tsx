import { useCallback, useState } from 'react'
import { tn, useI18n } from '../i18n'
import type { BulkWorkSkippedItem, BulkWorkTarget } from '../lib/bulkWork'
import {
  countBulkReassignments,
  isSameBulkWorkMember,
  nextBulkWorkSelection,
  parseBulkWorkMemberId,
  submitBulkWork,
} from '../lib/bulkWork'
import type { BulkWorkReport, WorkMember } from '../lib/types'
import type { Confirmer } from './confirm'
import { useConfirm } from './confirm'

export interface UseBulkWorkAssignOptions {
  projectId: number
  targets: readonly BulkWorkTarget[]
  setSelected: (next: Set<number>) => void
  onClearSelectionAnchor?: () => void
  onSuccess?: (report: BulkWorkReport) => void
  onError: (error: unknown) => void
  confirm?: Confirmer
  /** Optional external state so callers can share busy/notice/skipped with other batch actions. */
  busy?: boolean
  setBusy?: (busy: boolean) => void
  notice?: string | null
  setNotice?: (notice: string | null) => void
  skipped?: BulkWorkSkippedItem[]
  setSkipped?: (skipped: BulkWorkSkippedItem[]) => void
}

export interface UseBulkWorkAssignResult {
  assignee: string
  setAssignee: (value: string) => void
  reviewer: string
  setReviewer: (value: string) => void
  busy: boolean
  notice: string | null
  skipped: BulkWorkSkippedItem[]
  apply: () => Promise<void>
  resetResult: () => void
}

export function useBulkWorkAssign({
  projectId,
  targets,
  setSelected,
  onClearSelectionAnchor,
  onSuccess,
  onError,
  confirm: confirmOverride,
  busy: externalBusy,
  setBusy: externalSetBusy,
  notice: externalNotice,
  setNotice: externalSetNotice,
  skipped: externalSkipped,
  setSkipped: externalSetSkipped,
}: UseBulkWorkAssignOptions): UseBulkWorkAssignResult {
  const { t } = useI18n()
  const defaultConfirm = useConfirm()
  const confirm = confirmOverride ?? defaultConfirm

  const [assignee, setAssignee] = useState('')
  const [reviewer, setReviewer] = useState('')
  const [internalBusy, setInternalBusy] = useState(false)
  const [internalNotice, setInternalNotice] = useState<string | null>(null)
  const [internalSkipped, setInternalSkipped] = useState<BulkWorkSkippedItem[]>([])

  const busy = externalBusy ?? internalBusy
  const setBusy = externalSetBusy ?? setInternalBusy
  const notice = externalNotice !== undefined ? externalNotice : internalNotice
  const setNotice = externalSetNotice ?? setInternalNotice
  const skipped = externalSkipped ?? internalSkipped
  const setSkipped = externalSetSkipped ?? setInternalSkipped

  const resetResult = useCallback(() => {
    setNotice(null)
    setSkipped([])
  }, [setNotice, setSkipped])

  const apply = async () => {
    if (busy || targets.length === 0) return
    if (isSameBulkWorkMember(assignee, reviewer)) return
    const assigneeId = parseBulkWorkMemberId(assignee)
    const reviewerId = parseBulkWorkMemberId(reviewer)
    const reassignCount = countBulkReassignments(targets, assigneeId, reviewerId)
    let confirmReassign = false
    if (reassignCount > 0) {
      const ok = await confirm({
        title: t('work.bulkReassignTitle'),
        message: tn('work.bulkReassignHint', reassignCount),
      })
      if (!ok) return
      confirmReassign = true
    }
    setBusy(true)
    setNotice(null)
    setSkipped([])
    onError(null)
    try {
      const report = await submitBulkWork({
        projectId,
        targets,
        assigneeId,
        reviewerId,
        confirmReassign,
      })
      onSuccess?.(report)
      setNotice(
        t('work.bulkResult', {
          updated: report.updated,
          unchanged: report.unchanged,
          skipped: report.skipped_count,
        }),
      )
      setSkipped(report.skipped.map((item) => ({ page_id: item.page_id, reason: item.reason })))
      const next = nextBulkWorkSelection(report)
      setSelected(next.selected)
      if (next.clearAnchor) {
        onClearSelectionAnchor?.()
      }
    } catch (error) {
      onError(error)
    } finally {
      setBusy(false)
    }
  }

  return {
    assignee,
    setAssignee,
    reviewer,
    setReviewer,
    busy,
    notice,
    skipped,
    apply,
    resetResult,
  }
}

export interface BulkAssignControlsProps {
  members: readonly WorkMember[]
  assignee: string
  reviewer: string
  onAssigneeChange: (value: string) => void
  onReviewerChange: (value: string) => void
  busy: boolean
  onApply: () => void
  annotatorAriaLabel: string
  reviewerAriaLabel: string
  className?: string
  labelClassName?: string
}

const DEFAULT_LABEL_CLASS =
  'inline-flex items-center gap-1 text-[12px] text-[color:var(--color-ink-2)]'

export function BulkAssignControls({
  members,
  assignee,
  reviewer,
  onAssigneeChange,
  onReviewerChange,
  busy,
  onApply,
  annotatorAriaLabel,
  reviewerAriaLabel,
  className,
  labelClassName = DEFAULT_LABEL_CLASS,
}: BulkAssignControlsProps) {
  const { t } = useI18n()
  const controls = (
    <>
      <label className={labelClassName}>
        <span>{t('work.annotator')}</span>
        <select
          aria-label={annotatorAriaLabel}
          className="fld !w-auto !py-0.5 !text-[12px]"
          value={assignee}
          disabled={busy}
          onChange={(e) => onAssigneeChange(e.target.value)}
        >
          <option value="">{t('work.unassigned')}</option>
          {members.map((m) => (
            <option key={m.id} value={String(m.id)}>
              {m.username}
            </option>
          ))}
        </select>
      </label>
      <label className={labelClassName}>
        <span>{t('work.reviewer')}</span>
        <select
          aria-label={reviewerAriaLabel}
          className="fld !w-auto !py-0.5 !text-[12px]"
          value={reviewer}
          disabled={busy}
          onChange={(e) => onReviewerChange(e.target.value)}
        >
          <option value="">{t('work.unassigned')}</option>
          {members.map((m) => (
            <option key={m.id} value={String(m.id)} disabled={String(m.id) === assignee}>
              {m.username}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn btn-sm"
        disabled={busy || isSameBulkWorkMember(assignee, reviewer)}
        onClick={onApply}
      >
        {t('work.bulkAssign')}
      </button>
    </>
  )

  if (className) {
    return <div className={className}>{controls}</div>
  }
  return controls
}

export interface BulkWorkResultBannerProps {
  notice: string | null
  skipped: readonly BulkWorkSkippedItem[]
  resolvePageLabel: (pageId: number) => string
  className?: string
}

const BANNER_BASE_CLASS =
  'rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px]'

export function BulkWorkResultBanner({
  notice,
  skipped,
  resolvePageLabel,
  className,
}: BulkWorkResultBannerProps) {
  if (!notice) return null
  return (
    <div
      role="status"
      className={className ? `${className} ${BANNER_BASE_CLASS}` : BANNER_BASE_CLASS}
    >
      <p className="font-semibold text-[color:var(--color-ink)]">{notice}</p>
      {skipped.length > 0 && (
        <ul className="mt-1 list-inside list-disc space-y-0.5 text-[color:var(--color-ink-2)]">
          {skipped.map((item) => (
            <li key={item.page_id}>
              <span className="mono">{resolvePageLabel(item.page_id)}</span>
              {item.reason ? `: ${item.reason}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
