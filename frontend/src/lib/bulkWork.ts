import { apiPost } from './api'
import type { BulkWorkReport, PageWork } from './types'

/** Minimal per-page work state needed to run a bulk assignment. */
export interface BulkWorkTarget {
  pageId: number
  state: PageWork['state']
  assigneeId: number | null
  reviewerId: number | null
  version: number
}

export interface BulkWorkSkippedItem {
  page_id: number
  reason: string
}

export interface BulkWorkSubmitParams {
  projectId: number
  targets: readonly BulkWorkTarget[]
  assigneeId: number | null
  reviewerId: number | null
  confirmReassign: boolean
}

export interface BulkWorkSelectionResult {
  selected: Set<number>
  clearAnchor: boolean
}

/** True when both selects point to the same non-empty member ID. */
export function isSameBulkWorkMember(assignee: string, reviewer: string): boolean {
  return Boolean(assignee && assignee === reviewer)
}

/** Parse a select option value into a numeric member ID or null when unassigned. */
export function parseBulkWorkMemberId(value: string): number | null {
  return value ? Number(value) : null
}

/** Count selected pages outside annotation whose annotator or reviewer would change. */
export function countBulkReassignments(
  targets: readonly BulkWorkTarget[],
  assigneeId: number | null,
  reviewerId: number | null,
): number {
  let count = 0
  for (const target of targets) {
    if (target.state === 'annotation') continue
    if (target.assigneeId !== assigneeId || target.reviewerId !== reviewerId) {
      count += 1
    }
  }
  return count
}

/** Build the optimistic-locking expected_versions map keyed by page ID. */
export function buildExpectedVersions(targets: readonly BulkWorkTarget[]): Record<number, number> {
  const expectedVersions: Record<number, number> = {}
  for (const target of targets) {
    expectedVersions[target.pageId] = target.version
  }
  return expectedVersions
}

/** Submit a bulk work assignment request for the selected pages. */
export function submitBulkWork({
  projectId,
  targets,
  assigneeId,
  reviewerId,
  confirmReassign,
}: BulkWorkSubmitParams): Promise<BulkWorkReport> {
  return apiPost<BulkWorkReport>(`/projects/${projectId}/pages/bulk-work`, {
    page_ids: targets.map((target) => target.pageId),
    assignee_id: assigneeId,
    reviewer_id: reviewerId,
    expected_versions: buildExpectedVersions(targets),
    confirm_reassign: confirmReassign,
  })
}

/** Clear selection (and anchor) when all pages succeeded, or narrow to skipped pages. */
export function nextBulkWorkSelection(report: BulkWorkReport): BulkWorkSelectionResult {
  if (report.skipped_count === 0) {
    return { selected: new Set(), clearAnchor: true }
  }
  return {
    selected: new Set(report.skipped.map((item) => item.page_id)),
    clearAnchor: false,
  }
}
