// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { ConfirmProvider } from '../../app/confirm'
import { setLocale } from '../../i18n'
import { ApiError } from '../../lib/api'
import type {
  PageRevisionDetailOut,
  PageRevisionListOut,
  PageRevisionRestoreOut,
} from '../../lib/types'
import PageHistoryDrawer from './PageHistoryDrawer'

const apiGetMock = vi.fn()
const apiPostMock = vi.fn()

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return {
    ...actual,
    apiGet: (...args: unknown[]) => apiGetMock(...args),
    apiPost: (...args: unknown[]) => apiPostMock(...args),
  }
})

const LIST_DATA: PageRevisionListOut = {
  page_id: 42,
  current_revision: 14,
  items: [
    {
      id: 105,
      page_id: 42,
      revision: 14,
      actor_id: 1,
      actor_name: 'M. Rossi',
      trigger: 'autosave',
      summary: {
        block_count: 2,
        changed_blocks: 2,
        added_blocks: 0,
        removed_blocks: 0,
        table_count: 1,
      },
      created_at: '2026-12-27 14:32:00',
    },
    {
      id: 104,
      page_id: 42,
      revision: 13,
      actor_id: 1,
      actor_name: 'M. Rossi',
      trigger: 'submit',
      summary: {
        block_count: 2,
        changed_blocks: 0,
        added_blocks: 0,
        removed_blocks: 0,
        table_count: 1,
      },
      created_at: '2026-12-27 14:18:00',
    },
  ],
}

const SNAP_14: PageRevisionDetailOut = {
  ...LIST_DATA.items[0],
  snapshot: {
    blocks: [
      {
        id: 2,
        label: 'Text',
        kind: 'rect',
        points: [
          [0, 0],
          [100, 50],
        ],
        content: 'Fiscal Year 1894, Milan.',
        order_idx: 1,
        prefill_source: null,
        confirmed: true,
      },
      {
        id: 5,
        label: 'Table',
        kind: 'rect',
        points: [
          [0, 60],
          [200, 200],
        ],
        content: '',
        order_idx: 4,
        prefill_source: null,
        confirmed: true,
        grid: {
          rows: 4,
          cols: 3,
          cells: [{ r: 3, c: 2, rowspan: 1, colspan: 1, text: '1,450' }],
          phantom_cols: [],
        },
      },
    ],
  },
}

const SNAP_13: PageRevisionDetailOut = {
  ...LIST_DATA.items[1],
  snapshot: {
    blocks: [
      {
        ...SNAP_14.snapshot.blocks[0],
        content: 'Fiscal Year 1893, Milan.',
      },
      {
        ...SNAP_14.snapshot.blocks[1],
        grid: {
          rows: 4,
          cols: 3,
          cells: [{ r: 3, c: 2, rowspan: 1, colspan: 1, text: '1,420' }],
          phantom_cols: [],
        },
      },
    ],
  },
}

beforeEach(() => {
  setLocale('en')
  apiGetMock.mockReset()
  apiPostMock.mockReset()
  apiGetMock.mockImplementation(async (url: string) => {
    if (url === '/pages/42/revisions') return LIST_DATA
    if (url === '/pages/42/revisions/105') return SNAP_14
    if (url === '/pages/42/revisions/104') return SNAP_13
    throw new Error(`Unexpected GET ${url}`)
  })
})

afterEach(() => {
  cleanup()
})

function renderDrawer(over: Partial<Parameters<typeof PageHistoryDrawer>[0]> = {}) {
  const props = {
    pageId: 42,
    currentRevision: 14,
    canEdit: true,
    beforeRestore: vi.fn().mockResolvedValue(14),
    expectOwnRevision: vi.fn().mockReturnValue(() => {}),
    onRestored: vi.fn().mockResolvedValue(undefined),
    onReloadRemote: vi.fn().mockResolvedValue(undefined),
    onClose: vi.fn(),
    ...over,
  }
  render(
    <ConfirmProvider>
      <PageHistoryDrawer {...props} />
    </ConfirmProvider>,
  )
  return props
}

describe('PageHistoryDrawer', () => {
  it('renders revisions with trigger badges and shows charDiff and table cell diffs', async () => {
    renderDrawer()

    await waitFor(() => {
      expect(screen.getByTestId('revision-row-14')).toBeInTheDocument()
      expect(screen.getByTestId('revision-row-13')).toBeInTheDocument()
    })

    expect(screen.getByText('Autosave')).toBeInTheDocument()
    expect(screen.getByText('Submitted')).toBeInTheDocument()

    // Automatically selects Rev 13 and shows changes from Rev 13 to Current
    await waitFor(() => {
      expect(screen.getByText('Changes from Rev 13 to Current')).toBeInTheDocument()
    })
    const diffList = await screen.findByTestId('revision-diff-list')
    expect(within(diffList).getByText('Inline diff')).toBeInTheDocument()
    expect(within(diffList).getByText('Cell update')).toBeInTheDocument()
    expect(within(diffList).getByText('1,420').tagName).toBe('DEL')
    expect(within(diffList).getByText('1,450').tagName).toBe('INS')
    for (const el of diffList.querySelectorAll('del')) {
      expect(el).toHaveClass('diff-del')
    }
    for (const el of diffList.querySelectorAll('ins')) {
      expect(el).toHaveClass('diff-ins')
      expect(el).not.toHaveClass('no-underline')
    }
  })

  it('asks for confirmation, flushes unsaved edits, restores, and reloads on confirm', async () => {
    const restoreResult: PageRevisionRestoreOut = {
      page_id: 42,
      annotation_revision: 15,
      restored_from_id: 104,
      restored_from_revision: 13,
      revision: { ...LIST_DATA.items[0], id: 106, revision: 15, trigger: 'restore' },
      items: [],
    }
    apiPostMock.mockResolvedValueOnce(restoreResult)
    const props = renderDrawer()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore Rev 13' })).toBeEnabled()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Restore Rev 13' }))

    // Confirmation modal opens
    const dialog = screen.getByRole('dialog', { name: 'Restore revision 13?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore Rev 13' }))

    await waitFor(() => {
      expect(props.beforeRestore).toHaveBeenCalledTimes(1)
      expect(apiPostMock).toHaveBeenCalledWith('/pages/42/revisions/104/restore', {
        expected_revision: 14,
      })
      expect(props.onRestored).toHaveBeenCalledWith(restoreResult)
    })
  })

  it('shows a conflict prompt with Reload remote changes on HTTP 409', async () => {
    apiPostMock.mockRejectedValueOnce(
      new ApiError(
        'POST',
        '/pages/42/revisions/104/restore',
        409,
        JSON.stringify({ code: 'work_revision_changed' }),
      ),
    )
    const props = renderDrawer()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore Rev 13' })).toBeEnabled()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Restore Rev 13' }))
    const dialog = screen.getByRole('dialog', { name: 'Restore revision 13?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore Rev 13' }))

    await waitFor(() => {
      expect(screen.getByText('Page changed remotely')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reload remote changes' }))
    await waitFor(() => {
      expect(props.onReloadRemote).toHaveBeenCalledTimes(1)
    })
  })

  it('disables Restore and shows read-only hint for viewers', async () => {
    renderDrawer({ canEdit: false })

    await waitFor(() => {
      expect(screen.getByTestId('revision-row-13')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Restore Rev 13' })).toBeDisabled()
    expect(screen.getByText(/Read-only/)).toBeInTheDocument()
  })

  it('does not render role="listbox" during loading, error, or empty states', async () => {
    // Loading state (unresolved promise)
    let resolveList!: (value: PageRevisionListOut) => void
    apiGetMock.mockImplementationOnce(
      () =>
        new Promise<PageRevisionListOut>((resolve) => {
          resolveList = resolve
        }),
    )
    renderDrawer()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByRole('status', { name: 'Loading…' })).toBeInTheDocument()

    // Empty state
    resolveList({ page_id: 42, current_revision: 1, items: [] })
    await waitFor(() => {
      expect(screen.getByText(/No saved revisions/i)).toBeInTheDocument()
    })
    expect(screen.queryByRole('listbox')).toBeNull()

    // Error state
    cleanup()
    apiGetMock.mockRejectedValueOnce(new Error('Network error'))
    renderDrawer()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('renders only role="option" children in role="listbox" with roving tabIndex and ArrowUp/ArrowDown/Home/End navigation', async () => {
    renderDrawer()

    const listbox = await screen.findByRole('listbox', { name: 'Page history' })
    expect(Array.from(listbox.children).every((el) => el.getAttribute('role') === 'option')).toBe(
      true,
    )

    const rev14 = screen.getByTestId('revision-row-14')
    const rev13 = screen.getByTestId('revision-row-13')

    // Rev 13 is selected by default
    expect(rev13).toHaveAttribute('aria-selected', 'true')
    expect(rev13).toHaveAttribute('tabindex', '0')
    expect(rev14).toHaveAttribute('aria-selected', 'false')
    expect(rev14).toHaveAttribute('tabindex', '-1')

    // ArrowUp selects Rev 14 and moves focus
    rev13.focus()
    fireEvent.keyDown(rev13, { key: 'ArrowUp' })
    expect(rev14).toHaveFocus()
    expect(rev14).toHaveAttribute('aria-selected', 'true')
    expect(rev14).toHaveAttribute('tabindex', '0')
    expect(rev13).toHaveAttribute('tabindex', '-1')

    // ArrowDown moves back to Rev 13
    fireEvent.keyDown(rev14, { key: 'ArrowDown' })
    expect(rev13).toHaveFocus()
    expect(rev13).toHaveAttribute('aria-selected', 'true')

    // Home selects first (Rev 14), End selects last (Rev 13)
    fireEvent.keyDown(rev13, { key: 'Home' })
    expect(rev14).toHaveFocus()
    expect(rev14).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(rev14, { key: 'End' })
    expect(rev13).toHaveFocus()
    expect(rev13).toHaveAttribute('aria-selected', 'true')
  })

  it('marks background inert, traps Tab, closes stacked useConfirm on Escape first, and restores trigger focus', async () => {
    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <ConfirmProvider>
          <main>
            <button type="button" onClick={() => setOpen(true)}>
              History
            </button>
          </main>
          {open && (
            <PageHistoryDrawer
              pageId={42}
              currentRevision={14}
              canEdit={true}
              beforeRestore={vi.fn().mockResolvedValue(14)}
              expectOwnRevision={vi.fn().mockReturnValue(() => {})}
              onRestored={vi.fn().mockResolvedValue(undefined)}
              onReloadRemote={vi.fn().mockResolvedValue(undefined)}
              onClose={() => setOpen(false)}
            />
          )}
        </ConfirmProvider>
      )
    }

    const { container } = render(<Host />)
    const trigger = screen.getByRole('button', { name: 'History' })
    trigger.focus()
    fireEvent.click(trigger)

    const drawer = screen.getByTestId('page-history-drawer')
    expect(drawer).toHaveAttribute('role', 'dialog')
    expect(drawer).toHaveAttribute('aria-modal', 'true')
    expect(container).toHaveAttribute('inert')
    expect(drawer.contains(document.activeElement)).toBe(true)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore Rev 13' })).toBeEnabled()
    })

    // Tab wraps from last focusable control back to close button inside the drawer.
    const restoreBtn = screen.getByRole('button', { name: 'Restore Rev 13' })
    const closeBtn = within(drawer).getByRole('button', { name: 'Close' })
    restoreBtn.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(closeBtn).toHaveFocus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(restoreBtn).toHaveFocus()

    // Open useConfirm modal over the drawer; first Escape dismisses only the confirmation.
    restoreBtn.focus()
    fireEvent.click(restoreBtn)
    expect(screen.getByRole('dialog', { name: 'Restore revision 13?' })).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Restore revision 13?' })).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('page-history-drawer')).toBeInTheDocument()
    expect(container).toHaveAttribute('inert')
    expect(restoreBtn).toHaveFocus()

    // Second Escape closes the drawer, clears inert, and returns focus to trigger.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('page-history-drawer')).not.toBeInTheDocument()
    expect(container).not.toHaveAttribute('inert')
    expect(trigger).toHaveFocus()
  })

  it('blocks Escape dismissal while a restore request is in flight', async () => {
    let resolveRestore!: (value: PageRevisionRestoreOut) => void
    apiPostMock.mockImplementationOnce(
      () =>
        new Promise<PageRevisionRestoreOut>((resolve) => {
          resolveRestore = resolve
        }),
    )
    const props = renderDrawer()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore Rev 13' })).toBeEnabled()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Restore Rev 13' }))
    const dialog = screen.getByRole('dialog', { name: 'Restore revision 13?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore Rev 13' }))

    await waitFor(() => {
      expect(apiPostMock).toHaveBeenCalledTimes(1)
    })

    // Mid-restore: Escape must not close the drawer.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(props.onClose).not.toHaveBeenCalled()

    resolveRestore({
      page_id: 42,
      annotation_revision: 15,
      restored_from_id: 104,
      restored_from_revision: 13,
      revision: { ...LIST_DATA.items[0], id: 106, revision: 15, trigger: 'restore' },
      items: [],
    })
    await waitFor(() => {
      expect(props.onRestored).toHaveBeenCalledTimes(1)
    })
  })
})
