// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageItem } from '../lib/types'
import { usePageApproval } from './usePageApproval'
import type { PageBlocks } from './usePageBlocks'

const apiGet = vi.fn()
const apiPost = vi.fn()
const confirmMock = vi.fn()

vi.mock('../lib/api', () => ({
  ApiError: class extends Error {
    status: number
    body: string
    constructor(status: number, body = '') {
      super(body)
      this.status = status
      this.body = body
    }
  },
  apiGet: (...args: unknown[]) => apiGet(...args),
  apiPost: (...args: unknown[]) => apiPost(...args),
}))

vi.mock('../app/confirm', () => ({
  useConfirm: () => confirmMock,
}))

vi.mock('./useOpenPage', () => ({
  fetchNextTask: vi.fn().mockResolvedValue(null),
}))

const page: PageItem = {
  id: 5,
  project_id: 2,
  rel_path: 'folio_001.png',
  abs_path: '/tmp/folio_001.png',
  source_kind: 'image',
  pdf_page: null,
  width: 1000,
  height: 1400,
  issue_date: null,
  issue_no: null,
  page_no: null,
  page_type: 'index',
  status: 'in_progress',
  created_at: '2026-01-01T00:00:00',
}

function makeBlocks(): PageBlocks {
  return {
    ann: {
      blocks: [],
      syncRevision: vi.fn(),
    },
    drafts: [
      { serverId: 11, label: 'Text', content: 'Row 1', confirmed: false },
      { serverId: 12, label: 'Text', content: 'Row 2', confirmed: false },
    ],
    flush: vi.fn().mockResolvedValue(undefined),
    apply: vi.fn().mockResolvedValue(undefined),
    bumpTable: vi.fn(),
  } as unknown as PageBlocks
}

beforeEach(() => {
  apiGet.mockReset()
  apiPost.mockReset()
  confirmMock.mockReset()
})

describe('usePageApproval', () => {
  it('approves directly with confirm_drafts: true when only unconfirmed text drafts remain', async () => {
    apiGet.mockResolvedValueOnce({
      ready: false,
      errors: ['blocco 11: non confermato', 'blocco 12: non confermato'],
    })
    apiPost.mockResolvedValueOnce({ annotation_revision: 4 })

    const blocks = makeBlocks()
    const patchPage = vi.fn()
    const onDraftsAutoConfirmed = vi.fn()
    const onError = vi.fn()

    const { result } = renderHook(() =>
      usePageApproval({
        open: { page, projectId: 2, ratio: 1, patchPage, setNextTask: vi.fn() },
        blocks,
        onDraftsAutoConfirmed,
        onError,
      }),
    )

    let approved = false
    await act(async () => {
      approved = await result.current.approve()
    })

    expect(approved).toBe(true)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(apiPost).toHaveBeenCalledWith('/pages/5/approve', { confirm_drafts: true })
    expect(blocks.apply).toHaveBeenCalledWith(page, 1)
    expect(onDraftsAutoConfirmed).toHaveBeenCalledWith(2)
    expect(patchPage).toHaveBeenCalledWith(5, { status: 'approved' })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(null)
  })

  it('still opens askDrafts confirmation modal when untouched table cells are reported', async () => {
    apiGet.mockResolvedValueOnce({
      ready: false,
      errors: ['blocco 21 (Table): 8/12 celle di testo con prefill non ancora verificate'],
    })
    confirmMock.mockResolvedValueOnce(false)

    const blocks = makeBlocks()
    const patchPage = vi.fn()

    const { result } = renderHook(() =>
      usePageApproval({
        open: { page, projectId: 2, ratio: 1, patchPage, setNextTask: vi.fn() },
        blocks,
        onError: vi.fn(),
      }),
    )

    let approved = true
    await act(async () => {
      approved = await result.current.approve()
    })

    expect(approved).toBe(false)
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(apiPost).not.toHaveBeenCalled()
    expect(patchPage).not.toHaveBeenCalled()
  })
})
