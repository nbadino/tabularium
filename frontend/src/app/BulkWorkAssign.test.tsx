// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../i18n'
import * as api from '../lib/api'
import type { BulkWorkSkippedItem, BulkWorkTarget } from '../lib/bulkWork'
import type { BulkWorkReport, WorkMember } from '../lib/types'
import { BulkAssignControls, BulkWorkResultBanner, useBulkWorkAssign } from './BulkWorkAssign'

const MEMBERS: WorkMember[] = [
  { id: 2, username: 'l.bianchi' },
  { id: 3, username: 'm.rossi' },
]

const PENDING_TARGET: BulkWorkTarget = {
  pageId: 11,
  state: 'pending',
  assigneeId: 2,
  reviewerId: 3,
  version: 2,
}

const ANNOTATION_TARGET: BulkWorkTarget = {
  pageId: 12,
  state: 'annotation',
  assigneeId: null,
  reviewerId: null,
  version: 0,
}

beforeEach(() => {
  setLocale('en')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setLocale('it')
})

describe('useBulkWorkAssign', () => {
  it('aborts when reassignment confirmation is declined', async () => {
    const postSpy = vi.spyOn(api, 'apiPost')
    const confirm = vi.fn(async () => false)
    const setSelected = vi.fn()
    const onError = vi.fn()

    const { result } = renderHook(() =>
      useBulkWorkAssign({
        projectId: 5,
        targets: [PENDING_TARGET],
        setSelected,
        onError,
        confirm,
      }),
    )

    act(() => {
      result.current.setAssignee('3')
      result.current.setReviewer('2')
    })

    await act(async () => {
      await result.current.apply()
    })

    expect(confirm).toHaveBeenCalledWith({
      title: 'Reassign pages already in review or approved?',
      message: '1 selected page is already in review or approved and will move back to annotation.',
    })
    expect(postSpy).not.toHaveBeenCalled()
    expect(setSelected).not.toHaveBeenCalled()
  })

  it('submits, formats notice, narrows selection on skipped pages, and calls onSuccess', async () => {
    const report: BulkWorkReport = {
      updated: 1,
      updated_ids: [12],
      unchanged: 0,
      skipped_count: 1,
      skipped: [{ page_id: 11, code: 'conflict', reason: 'Version mismatch' }],
      items: [],
    }
    vi.spyOn(api, 'apiPost').mockResolvedValue(report)
    const confirm = vi.fn(async () => true)
    const setSelected = vi.fn()
    const onClearSelectionAnchor = vi.fn()
    const onSuccess = vi.fn()
    const onError = vi.fn()

    const { result } = renderHook(() =>
      useBulkWorkAssign({
        projectId: 5,
        targets: [PENDING_TARGET, ANNOTATION_TARGET],
        setSelected,
        onClearSelectionAnchor,
        onSuccess,
        onError,
        confirm,
      }),
    )

    act(() => {
      result.current.setAssignee('3')
      result.current.setReviewer('2')
    })

    await act(async () => {
      await result.current.apply()
    })

    expect(onSuccess).toHaveBeenCalledWith(report)
    expect(result.current.notice).toBe('Assigned 1 · Unchanged 0 · Skipped 1')
    expect(result.current.skipped).toEqual([{ page_id: 11, reason: 'Version mismatch' }])
    expect(setSelected).toHaveBeenCalledWith(new Set([11]))
    expect(onClearSelectionAnchor).not.toHaveBeenCalled()
    expect(result.current.busy).toBe(false)

    act(() => {
      result.current.resetResult()
    })
    expect(result.current.notice).toBeNull()
    expect(result.current.skipped).toEqual([])
  })

  it('supports external shared busy, notice, and skipped state setters', async () => {
    const report: BulkWorkReport = {
      updated: 1,
      updated_ids: [12],
      unchanged: 0,
      skipped_count: 0,
      skipped: [],
      items: [],
    }
    vi.spyOn(api, 'apiPost').mockResolvedValue(report)

    const setBusy = vi.fn()
    const setNotice = vi.fn()
    const setSkipped = vi.fn()
    const setSelected = vi.fn()
    const onClearSelectionAnchor = vi.fn()
    const onError = vi.fn()
    const externalSkipped: BulkWorkSkippedItem[] = []

    const { result } = renderHook(() =>
      useBulkWorkAssign({
        projectId: 5,
        targets: [ANNOTATION_TARGET],
        setSelected,
        onClearSelectionAnchor,
        onError,
        busy: false,
        setBusy,
        notice: null,
        setNotice,
        skipped: externalSkipped,
        setSkipped,
      }),
    )

    act(() => {
      result.current.setAssignee('2')
      result.current.setReviewer('3')
    })

    await act(async () => {
      await result.current.apply()
    })

    expect(setBusy).toHaveBeenNthCalledWith(1, true)
    expect(setBusy).toHaveBeenLastCalledWith(false)
    expect(setNotice).toHaveBeenNthCalledWith(1, null)
    expect(setNotice).toHaveBeenLastCalledWith('Assigned 1 · Unchanged 0 · Skipped 0')
    expect(setSkipped).toHaveBeenLastCalledWith([])
    expect(setSelected).toHaveBeenCalledWith(new Set())
    expect(onClearSelectionAnchor).toHaveBeenCalledTimes(1)
  })

  it('forwards API errors to onError and resets busy', async () => {
    const err = new Error('network failed')
    vi.spyOn(api, 'apiPost').mockRejectedValue(err)
    const onError = vi.fn()

    const { result } = renderHook(() =>
      useBulkWorkAssign({
        projectId: 5,
        targets: [ANNOTATION_TARGET],
        setSelected: vi.fn(),
        onError,
      }),
    )

    await act(async () => {
      await result.current.apply()
    })

    expect(onError).toHaveBeenNthCalledWith(1, null)
    expect(onError).toHaveBeenLastCalledWith(err)
    expect(result.current.busy).toBe(false)
  })

  it('does nothing when assignee and reviewer are the same member', async () => {
    const postSpy = vi.spyOn(api, 'apiPost')
    const { result } = renderHook(() =>
      useBulkWorkAssign({
        projectId: 5,
        targets: [ANNOTATION_TARGET],
        setSelected: vi.fn(),
        onError: vi.fn(),
      }),
    )

    act(() => {
      result.current.setAssignee('2')
      result.current.setReviewer('2')
    })

    await act(async () => {
      await result.current.apply()
    })

    expect(postSpy).not.toHaveBeenCalled()
  })
})

describe('BulkAssignControls', () => {
  it('renders selects with explicit aria-labels, disables selected annotator in reviewer select, and disables submit on same user', async () => {
    const onAssigneeChange = vi.fn()
    const onReviewerChange = vi.fn()
    const onApply = vi.fn()

    const { rerender } = render(
      <BulkAssignControls
        members={MEMBERS}
        assignee="2"
        reviewer="3"
        onAssigneeChange={onAssigneeChange}
        onReviewerChange={onReviewerChange}
        busy={false}
        onApply={onApply}
        annotatorAriaLabel="Batch actions — Annotator"
        reviewerAriaLabel="Batch actions — Reviewer"
      />,
    )

    const annotatorSelect = screen.getByRole('combobox', { name: 'Batch actions — Annotator' })
    const reviewerSelect = screen.getByRole('combobox', { name: 'Batch actions — Reviewer' })
    const button = screen.getByRole('button', { name: 'Save assignment' })

    expect(annotatorSelect).toHaveTextContent('l.bianchi')
    expect(reviewerSelect).toHaveTextContent('m.rossi')
    expect(button).toBeEnabled()

    fireEvent.click(reviewerSelect)
    const reviewerListbox = await screen.findByRole('listbox', { name: 'Batch actions — Reviewer' })
    const bianchiOption = within(reviewerListbox).getByRole('option', { name: 'l.bianchi' })
    expect(bianchiOption).toBeDisabled()

    fireEvent.click(button)
    expect(onApply).toHaveBeenCalledTimes(1)

    rerender(
      <BulkAssignControls
        members={MEMBERS}
        assignee="2"
        reviewer="2"
        onAssigneeChange={onAssigneeChange}
        onReviewerChange={onReviewerChange}
        busy={false}
        onApply={onApply}
        annotatorAriaLabel="Annotator"
        reviewerAriaLabel="Reviewer"
      />,
    )

    expect(screen.getByRole('button', { name: 'Save assignment' })).toBeDisabled()
  })
})

describe('BulkWorkResultBanner', () => {
  it('renders nothing when notice is null', () => {
    const { container } = render(
      <BulkWorkResultBanner notice={null} skipped={[]} resolvePageLabel={(id) => `#${id}`} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders summary and skipped items, omitting colon when reason is empty', () => {
    render(
      <BulkWorkResultBanner
        className="mb-3"
        notice="Assigned 1 · Unchanged 0 · Skipped 2"
        skipped={[
          { page_id: 11, reason: 'Version mismatch' },
          { page_id: 12, reason: '' },
        ]}
        resolvePageLabel={(id) => (id === 11 ? 'p011.png' : `#${id}`)}
      />,
    )

    const status = screen.getByRole('status')
    expect(status).toHaveClass('mb-3')
    expect(status).toHaveTextContent('Assigned 1 · Unchanged 0 · Skipped 2')

    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toBe('p011.png: Version mismatch')
    expect(items[1].textContent).toBe('#12')
  })
})
