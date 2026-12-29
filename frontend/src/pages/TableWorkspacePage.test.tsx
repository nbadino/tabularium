// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'

const sheetCrash = vi.hoisted(() => ({ active: false }))
vi.mock('../studio/components/UniverSheet', () => ({
  default: ({ onEscapeExit }: { onEscapeExit?: () => void }) => {
    if (sheetCrash.active) throw new Error('UniverSheet runtime crash')
    return (
      <div
        data-testid="univer-sheet"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onEscapeExit?.()
          }
        }}
      />
    )
  },
}))

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>()
  return {
    ...actual,
    apiGet: vi.fn(),
    apiPost: vi.fn(),
    apiPut: vi.fn(),
    apiPatch: vi.fn(),
  }
})

import { apiGet, apiPost, apiPut } from '../lib/api'
import type { BlockOut, PageItem } from '../lib/types'
import TableWorkspacePage from './TableWorkspacePage'

const mockGet = vi.mocked(apiGet)
const mockPost = vi.mocked(apiPost)
const mockPut = vi.mocked(apiPut)

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  Object.defineProperty(window, 'opener', { configurable: true, value: null })
})

const BLOCK: BlockOut = {
  id: 25,
  page_id: 7,
  project_id: 3,
  kind: 'rect',
  label: 'Table',
  points: [
    [0, 0],
    [1, 1],
  ],
  content: '',
  confirmed: false,
  prefill_source: null,
  order_idx: 2,
  annotation_revision: 1,
  updated_at: '',
}

const PAGE: PageItem = {
  id: 7,
  project_id: 3,
  rel_path: 'registry.pdf',
  abs_path: '/tmp/registry.pdf',
  source_kind: 'pdf',
  pdf_page: 2,
  width: 1000,
  height: 1400,
  issue_date: null,
  issue_no: null,
  page_no: null,
  page_type: null,
  status: 'annotated',
  created_at: '',
}

function setupApis() {
  mockGet.mockImplementation(async (url: string) => {
    if (url.includes('/table-headers')) return { items: [] }
    if (url.includes('/consensus')) return { models: [], cells: [] }
    if (url.includes('/table')) {
      return {
        grid: {
          rows: 2,
          cols: 2,
          phantom_cols: [],
          cells: [
            { r: 0, c: 0, rowspan: 1, colspan: 1, text: 'Nave', verified: false },
            { r: 0, c: 1, rowspan: 1, colspan: 1, text: 'Tons', verified: false },
          ],
        },
      }
    }
    return {}
  })
  mockPost.mockResolvedValue({ checks: [], passed: 0, failed: 0 })
}

describe('TableWorkspacePage', () => {
  it('shows clean filename and page without #blockId, active verify controls, separated cell merge buttons, and zero-checks notice', async () => {
    setupApis()
    render(
      <MemoryRouter initialEntries={['/tabella/25']}>
        <Routes>
          <Route
            path="/tabella/:blockId"
            element={<TableWorkspacePage block={BLOCK} page={PAGE} />}
          />
          <Route path="/projects/:projectId/studio" element={<div data-testid="studio-dest" />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'Tabella · registry.pdf · p. 2',
    )
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent('#25')

    expect(
      await screen.findByRole('button', { name: 'Segna tutte verificate' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Segna verificata/ })).toBeInTheDocument()
    // Sums are found by themselves: there is nothing to configure, so nothing to open.
    expect(await screen.findByText(/Nessun controllo/)).toHaveAttribute(
      'title',
      expect.stringContaining('Totale'),
    )

    fireEvent.click(screen.getByText('Struttura'))
    expect(screen.getByRole('button', { name: 'Unisci celle' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Separa la cella unita' })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Colonna' })).toBeNull()
    expect(screen.getByText('Colonna')).toBeInTheDocument()
    for (const label of [
      'Pulisci spazi',
      'Riempi giù',
      'Unisci a destra',
      'MAIUSCOLE',
      'minuscole',
      '→ Frazioni',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
    }

    fireEvent.click(screen.getByRole('button', { name: /Torna allo Studio/ }))
    await waitFor(() => expect(screen.getByTestId('studio-dest')).toBeInTheDocument())
  })

  it('allows keyboard traversal to all six quick column actions without mutating until activated', async () => {
    setupApis()
    render(
      <MemoryRouter initialEntries={['/tabella/25']}>
        <Routes>
          <Route
            path="/tabella/:blockId"
            element={<TableWorkspacePage block={BLOCK} page={PAGE} />}
          />
        </Routes>
      </MemoryRouter>,
    )

    const saveBtn = await screen.findByRole('button', { name: 'Salvato' })
    expect(saveBtn).toBeDisabled()

    const structureSummary = screen.getByText('Struttura').closest('summary')!
    fireEvent.keyDown(structureSummary, { key: 'ArrowDown' })
    expect(structureSummary.closest('details')!.open).toBe(true)

    const fractionsBtn = screen.getByRole('button', { name: '→ Frazioni' })
    const lowerBtn = screen.getByRole('button', { name: 'minuscole' })
    const upperBtn = screen.getByRole('button', { name: 'MAIUSCOLE' })
    // End jumps to the last menu item (→ Frazioni) without mutating the grid.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' })
    expect(fractionsBtn).toHaveFocus()
    expect(saveBtn).toBeDisabled()

    // ArrowUp moves to minuscole, then ArrowUp to MAIUSCOLE without mutating.
    fireEvent.keyDown(fractionsBtn, { key: 'ArrowUp' })
    expect(lowerBtn).toHaveFocus()
    fireEvent.keyDown(lowerBtn, { key: 'ArrowUp' })
    expect(upperBtn).toHaveFocus()
    expect(saveBtn).toBeDisabled()

    // Explicitly activating MAIUSCOLE runs the column op and marks the table dirty.
    fireEvent.click(upperBtn)
    await waitFor(() => expect(saveBtn).not.toBeDisabled())
  })

  it('shows "Chiudi finestra" and closes window when opened from Studio popup', async () => {
    setupApis()
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { closed: false, focus: vi.fn() },
    })
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {})
    try {
      render(
        <MemoryRouter initialEntries={['/tabella/25']}>
          <Routes>
            <Route
              path="/tabella/:blockId"
              element={<TableWorkspacePage block={BLOCK} page={PAGE} />}
            />
          </Routes>
        </MemoryRouter>,
      )
      fireEvent.click(screen.getByRole('button', { name: /Chiudi finestra/ }))
      await waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1))
    } finally {
      closeSpy.mockRestore()
    }
  })

  it('cancels the popup close fallback timer on unmount so it does not fire after teardown', async () => {
    setupApis()
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { closed: false, focus: vi.fn() },
    })
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {})
    const clearSpy = vi.spyOn(window, 'clearTimeout')
    const closedGetter = vi.fn(() => false)
    const origClosedDesc = Object.getOwnPropertyDescriptor(window, 'closed')
    Object.defineProperty(window, 'closed', { configurable: true, get: closedGetter })
    try {
      const { unmount } = render(
        <MemoryRouter initialEntries={['/tabella/25']}>
          <Routes>
            <Route
              path="/tabella/:blockId"
              element={<TableWorkspacePage block={BLOCK} page={PAGE} />}
            />
            <Route path="/progetti/:projectId/studio" element={<div data-testid="studio-dest" />} />
          </Routes>
        </MemoryRouter>,
      )
      fireEvent.click(screen.getByRole('button', { name: /Chiudi finestra/ }))
      await waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1))
      unmount()
      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(clearSpy).toHaveBeenCalled()
      expect(closedGetter).not.toHaveBeenCalled()
    } finally {
      closeSpy.mockRestore()
      clearSpy.mockRestore()
      if (origClosedDesc) Object.defineProperty(window, 'closed', origClosedDesc)
    }
  })

  it('resolves clean filename via /projects/{id}/pages when page prop is omitted without calling /pages/{id}', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/projects/3/pages') return { items: [PAGE] }
      if (url.includes('/table-headers')) return { items: [] }
      if (url.includes('/consensus')) return { models: [], cells: [] }
      if (url.includes('/table')) {
        return { grid: { rows: 1, cols: 1, phantom_cols: [], cells: [] } }
      }
      return {}
    })
    mockPost.mockResolvedValue({ checks: [], passed: 0, failed: 0 })

    render(
      <MemoryRouter initialEntries={['/tabella/25?page=7&project=3']}>
        <Routes>
          <Route path="/tabella/:blockId" element={<TableWorkspacePage block={BLOCK} />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Tabella · registry.pdf · p. 2',
      ),
    )
    expect(mockGet).toHaveBeenCalledWith('/projects/3/pages')
    expect(mockGet).not.toHaveBeenCalledWith('/pages/7')
  })

  it('isolates a UniverSheet crash while keeping TablePageImage and top bar visible, and remounts on Retry editor', async () => {
    setupApis()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    sheetCrash.active = true
    try {
      render(
        <MemoryRouter initialEntries={['/tabella/25']}>
          <Routes>
            <Route
              path="/tabella/:blockId"
              element={<TableWorkspacePage block={BLOCK} page={PAGE} />}
            />
          </Routes>
        </MemoryRouter>,
      )

      // Top bar and TablePageImage crop stay visible.
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Tabella · registry.pdf · p. 2',
      )
      expect(
        await screen.findByRole('heading', {
          name: 'Impossibile visualizzare l’editor della tabella',
        }),
      ).toBeInTheDocument()
      expect(document.querySelector('img[src*="/blocks/25/crop"]')).not.toBeNull()

      // Clicking Retry editor remounts UniverSheet cleanly.
      sheetCrash.active = false
      fireEvent.click(screen.getByRole('button', { name: 'Riprova editor' }))
      expect(await screen.findByTestId('univer-sheet')).toBeInTheDocument()
      expect(
        screen.queryByRole('heading', { name: 'Impossibile visualizzare l’editor della tabella' }),
      ).not.toBeInTheDocument()
    } finally {
      sheetCrash.active = false
      errSpy.mockRestore()
    }
  })

  it('moves focus from UniverSheet to the workspace toolbar on Escape in standalone mode', async () => {
    setupApis()
    render(
      <MemoryRouter initialEntries={['/tabella/25']}>
        <Routes>
          <Route
            path="/tabella/:blockId"
            element={<TableWorkspacePage block={BLOCK} page={PAGE} />}
          />
        </Routes>
      </MemoryRouter>,
    )
    const sheet = await screen.findByTestId('univer-sheet')
    sheet.focus()
    expect(sheet).toHaveFocus()

    fireEvent.keyDown(sheet, { key: 'Escape' })
    const toolbar = screen.getByRole('toolbar')
    expect(toolbar.contains(document.activeElement)).toBe(true)
  })

  it('shows ErrorNotice with Retry on close-flush failure and navigates once retry succeeds', async () => {
    setupApis()
    mockPut
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce({ otsl: '', annotation_revision: 2 })

    render(
      <MemoryRouter initialEntries={['/tabella/25']}>
        <Routes>
          <Route
            path="/tabella/:blockId"
            element={<TableWorkspacePage block={BLOCK} page={PAGE} />}
          />
          <Route path="/projects/:projectId/studio" element={<div data-testid="studio-dest" />} />
        </Routes>
      </MemoryRouter>,
    )

    await screen.findByTestId('univer-sheet')
    // Mutate the grid so flush triggers a save on close.
    fireEvent.click(screen.getByText('Struttura'))
    fireEvent.click(screen.getByRole('button', { name: 'MAIUSCOLE' }))

    // Attempt to leave: save fails, page stays open and shows ErrorNotice with Retry.
    fireEvent.click(screen.getByRole('button', { name: /Torna allo Studio/ }))
    const retryButtons = await screen.findAllByRole('button', { name: /Riprova|Retry|Réessayer/i })
    expect(retryButtons.length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByTestId('studio-dest')).not.toBeInTheDocument()

    // Click the page-level ErrorNotice Retry button (first alert in DOM, above the panel).
    fireEvent.click(retryButtons[0])
    await waitFor(() => expect(screen.getByTestId('studio-dest')).toBeInTheDocument())
    expect(mockPut).toHaveBeenCalledTimes(2)
  })
})
