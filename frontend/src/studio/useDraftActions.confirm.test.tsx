// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { ConfirmProvider } from '../app/confirm'
import { apiDelete } from '../lib/api'
import { useDraftActions } from './useDraftActions'
import type { PageBlocks } from './usePageBlocks'

vi.mock('../lib/api', () => ({
  apiDelete: vi.fn(async () => ({ annotation_revision: 4 })),
  apiPut: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.mocked(apiDelete).mockClear()
})

function Harness({ blocks }: { blocks: PageBlocks }) {
  const actions = useDraftActions({
    page: null,
    ratio: 1,
    blocks,
    onTableSaved: vi.fn(),
    onError: vi.fn(),
  })
  return (
    <button type="button" onClick={() => void actions.reject(42)}>
      Trigger reject
    </button>
  )
}

function makeBlocks(): PageBlocks {
  const forgetBlock = vi.fn()
  const setDrafts = vi.fn()
  const flush = vi.fn(async () => {})
  return {
    ann: {
      getRevision: () => 3,
      runExternal: async <T,>(fn: () => Promise<T>) => fn(),
      forgetBlock,
      pushStep: vi.fn(),
    },
    draftEdits: { flush, schedule: vi.fn() },
    drafts: [{ serverId: 42, content: 'Draft text' }],
    setDrafts,
    patchDraft: vi.fn(),
    patchBlock: vi.fn(),
    apply: vi.fn(),
  } as unknown as PageBlocks
}

describe('useDraftActions — reject confirmation', () => {
  it('does not delete the block when confirmation is cancelled', async () => {
    const blocks = makeBlocks()
    render(
      <ConfirmProvider>
        <Harness blocks={blocks} />
      </ConfirmProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Trigger reject' }))
    expect(await screen.findByText('Scartare questa bozza?')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Annulla' }))
    await waitFor(() =>
      expect(screen.queryByText('Scartare questa bozza?')).not.toBeInTheDocument(),
    )
    expect(apiDelete).not.toHaveBeenCalled()
    expect(blocks.draftEdits.flush).not.toHaveBeenCalled()
    expect(blocks.ann.forgetBlock).not.toHaveBeenCalled()
    expect(blocks.setDrafts).not.toHaveBeenCalled()
  })

  it('deletes the block and removes the draft when confirmation is accepted', async () => {
    const blocks = makeBlocks()
    render(
      <ConfirmProvider>
        <Harness blocks={blocks} />
      </ConfirmProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Trigger reject' }))
    expect(await screen.findByText('Scartare questa bozza?')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Scarta bozza' }))
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith('/blocks/42?expected_revision=3'))
    expect(blocks.draftEdits.flush).toHaveBeenCalledTimes(1)
    expect(blocks.ann.forgetBlock).toHaveBeenCalledWith(42)
    expect(blocks.setDrafts).toHaveBeenCalledTimes(1)
  })
})
