// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { PageItem } from '../lib/types'
import { useDraftActions } from './useDraftActions'
import type { PageBlocks } from './usePageBlocks'

const samplePage: PageItem = {
  id: 7,
  project_id: 1,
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

describe('useDraftActions — confirmAllDrafts', () => {
  it('flushes pending edits, patches every pending draft, refreshes blocks once, and supports undo', async () => {
    const flush = vi.fn().mockResolvedValue(undefined)
    const patchBlock = vi.fn().mockResolvedValue({ annotation_revision: 2 })
    const apply = vi.fn().mockResolvedValue(undefined)
    const pushStep = vi.fn()
    const setDrafts = vi.fn()
    const onError = vi.fn()

    const blocks = {
      ann: {
        blocks: [{ id: 'srv-10', serverId: 10 }],
        pushStep,
        runExternal: vi.fn(),
        getRevision: () => 1,
        forgetBlock: vi.fn(),
      },
      drafts: [
        { serverId: 10, label: 'Text', content: 'Already on canvas', confirmed: false },
        { serverId: 11, label: 'Header', content: 'REGISTRO 1842', confirmed: false },
        { serverId: 12, label: 'Text', content: 'Partita 100', confirmed: false },
      ],
      setDrafts,
      patchDraft: vi.fn(),
      patchBlock,
      draftEdits: { schedule: vi.fn(), flush, dirty: false },
      apply,
    } as unknown as PageBlocks

    const { result } = renderHook(() =>
      useDraftActions({
        page: samplePage,
        ratio: 0.5,
        blocks,
        onTableSaved: vi.fn(),
        onError,
      }),
    )

    await act(async () => {
      await result.current.confirmAllDrafts()
    })

    expect(flush).toHaveBeenCalledTimes(1)
    expect(patchBlock).toHaveBeenCalledTimes(2)
    expect(patchBlock).toHaveBeenNthCalledWith(1, 11, { confirmed: true })
    expect(patchBlock).toHaveBeenNthCalledWith(2, 12, { confirmed: true })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith(samplePage, 0.5)
    expect(pushStep).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()

    // Undo unconfirms both drafts in one batch and refreshes once
    const step = pushStep.mock.calls[0][0] as { undo: () => Promise<void> }
    await act(async () => {
      await step.undo()
    })
    expect(patchBlock).toHaveBeenCalledWith(11, { confirmed: false })
    expect(patchBlock).toHaveBeenCalledWith(12, { confirmed: false })
    expect(apply).toHaveBeenCalledTimes(2)
  })
})
