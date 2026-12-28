import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import {
  type BulkWorkTarget,
  buildExpectedVersions,
  countBulkReassignments,
  isSameBulkWorkMember,
  nextBulkWorkSelection,
  parseBulkWorkMemberId,
  submitBulkWork,
} from './bulkWork'
import type { BulkWorkReport } from './types'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('bulkWork helpers', () => {
  it('validates same-member pairs and parses member IDs', () => {
    expect(isSameBulkWorkMember('', '')).toBe(false)
    expect(isSameBulkWorkMember('2', '')).toBe(false)
    expect(isSameBulkWorkMember('', '2')).toBe(false)
    expect(isSameBulkWorkMember('2', '3')).toBe(false)
    expect(isSameBulkWorkMember('2', '2')).toBe(true)

    expect(parseBulkWorkMemberId('')).toBeNull()
    expect(parseBulkWorkMemberId('7')).toBe(7)
  })

  it('counts only non-annotation targets whose annotator or reviewer changes', () => {
    const targets: BulkWorkTarget[] = [
      { pageId: 1, state: 'annotation', assigneeId: 2, reviewerId: 3, version: 1 },
      { pageId: 2, state: 'pending', assigneeId: 2, reviewerId: 3, version: 2 },
      { pageId: 3, state: 'changes_requested', assigneeId: 4, reviewerId: 3, version: 3 },
      { pageId: 4, state: 'approved', assigneeId: 2, reviewerId: 5, version: 4 },
    ]

    // Matches target 2 exactly; target 1 is in annotation; targets 3 and 4 differ.
    expect(countBulkReassignments(targets, 2, 3)).toBe(2)
    // Unassigning both changes all 3 non-annotation targets.
    expect(countBulkReassignments(targets, null, null)).toBe(3)
  })

  it('builds expected_versions map keyed by pageId', () => {
    const targets: BulkWorkTarget[] = [
      { pageId: 11, state: 'pending', assigneeId: 2, reviewerId: 3, version: 2 },
      { pageId: 12, state: 'annotation', assigneeId: null, reviewerId: null, version: 0 },
    ]
    expect(buildExpectedVersions(targets)).toEqual({ 11: 2, 12: 0 })
  })

  it('posts the expected payload to /projects/:id/pages/bulk-work', async () => {
    const report: BulkWorkReport = {
      updated: 2,
      updated_ids: [11, 12],
      unchanged: 0,
      skipped_count: 0,
      skipped: [],
      items: [],
    }
    const postSpy = vi.spyOn(api, 'apiPost').mockResolvedValue(report)

    const targets: BulkWorkTarget[] = [
      { pageId: 11, state: 'pending', assigneeId: 2, reviewerId: 3, version: 2 },
      { pageId: 12, state: 'annotation', assigneeId: null, reviewerId: null, version: 0 },
    ]

    const result = await submitBulkWork({
      projectId: 5,
      targets,
      assigneeId: 4,
      reviewerId: 2,
      confirmReassign: true,
    })

    expect(result).toBe(report)
    expect(postSpy).toHaveBeenCalledWith('/projects/5/pages/bulk-work', {
      page_ids: [11, 12],
      assignee_id: 4,
      reviewer_id: 2,
      expected_versions: { 11: 2, 12: 0 },
      confirm_reassign: true,
    })
  })

  it('computes next selection state for full success vs partial skips', () => {
    const allOk: BulkWorkReport = {
      updated: 2,
      updated_ids: [1, 2],
      unchanged: 0,
      skipped_count: 0,
      skipped: [],
      items: [],
    }
    expect(nextBulkWorkSelection(allOk)).toEqual({
      selected: new Set<number>(),
      clearAnchor: true,
    })

    const partial: BulkWorkReport = {
      updated: 1,
      updated_ids: [1],
      unchanged: 0,
      skipped_count: 1,
      skipped: [{ page_id: 2, code: 'version_conflict', reason: 'Updated by someone else' }],
      items: [],
    }
    expect(nextBulkWorkSelection(partial)).toEqual({
      selected: new Set([2]),
      clearAnchor: false,
    })
  })
})
