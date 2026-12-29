// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Modal } from '../../app/ui'
import type { TableChecksOut, TableGrid } from '../../lib/types'
import type { GridConsensus } from '../consensus'
import type { ImageFocus } from './TablePageImage'

const mockSelect = vi.fn<(r: number, c: number) => boolean>()
const mockInsertText = vi.fn<(text: string) => boolean>()
let mockEditing = false
let lastImageFocus: ImageFocus | null = null

vi.mock('./UniverSheet', () => ({
  default: ({
    grid,
    onControllerChange,
    onSelectionChange,
  }: {
    grid: TableGrid
    onControllerChange?: (
      ctrl: {
        applyGrid: (g: TableGrid) => boolean
        select: (r: number, c: number) => boolean
        isEditing: () => boolean
        commit: () => Promise<void>
        insertText: (text: string) => boolean
      } | null,
    ) => void
    onSelectionChange?: (sel: {
      startRow: number
      startColumn: number
      endRow: number
      endColumn: number
    }) => void
  }) => {
    const latestRef = useRef({ onControllerChange, onSelectionChange })
    latestRef.current = { onControllerChange, onSelectionChange }
    useEffect(() => {
      latestRef.current.onControllerChange?.({
        applyGrid: () => true,
        select: (r: number, c: number) => {
          mockSelect(r, c)
          return true
        },
        isEditing: () => mockEditing,
        commit: async () => {},
        insertText: (text: string) => {
          mockInsertText(text)
          return true
        },
      })
      return () => latestRef.current.onControllerChange?.(null)
    }, [])

    return (
      <div
        data-testid="mock-univer"
        data-rows={grid.rows}
        data-cols={grid.cols}
        data-misprints={(grid.misprints ?? []).join(',')}
        data-phantom-cols={grid.phantom_cols.join(',')}
      >
        <button
          type="button"
          data-testid="select-r1-c1"
          onClick={() =>
            latestRef.current.onSelectionChange?.({
              startRow: 1,
              startColumn: 1,
              endRow: 1,
              endColumn: 1,
            })
          }
        >
          select B2
        </button>
      </div>
    )
  },
}))

vi.mock('./TablePageImage', () => ({
  default: ({
    mode,
    onModeChange,
    focus,
  }: {
    mode?: 'crop' | 'page'
    onModeChange?: (mode: 'crop' | 'page') => void
    focus?: ImageFocus | null
  }) => {
    lastImageFocus = focus ?? null
    return (
      <div data-testid="mock-page-image" data-mode={mode} data-has-focus={focus ? 'true' : 'false'}>
        {focus && <span data-testid="mock-focus-label">{focus.label}</span>}
        {onModeChange && (
          <button type="button" onClick={() => onModeChange(mode === 'crop' ? 'page' : 'crop')}>
            toggle-mode
          </button>
        )}
      </div>
    )
  },
}))

import { ConfirmProvider } from '../../app/confirm'
import { emptyGrid } from '../../lib/grid'
import { clearVirtualKeyboardCache, DEFAULT_PROJECT_KEYBOARD } from '../../lib/virtualKeyboard'
import { TableWorkspacePanel } from './TableWorkspacePanel'

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

function makeSampleGrid(): TableGrid {
  const grid = emptyGrid(4, 3)
  grid.header_rows = 1
  grid.cells = [
    { r: 0, c: 0, rowspan: 1, colspan: 1, text: 'Region', verified: true },
    { r: 0, c: 1, rowspan: 1, colspan: 1, text: '1921', verified: true },
    { r: 0, c: 2, rowspan: 1, colspan: 1, text: '1922', verified: true },
    { r: 1, c: 0, rowspan: 1, colspan: 1, text: 'Piemonte', verified: false },
    { r: 1, c: 1, rowspan: 1, colspan: 1, text: '10', verified: false },
    { r: 1, c: 2, rowspan: 1, colspan: 1, text: '20', verified: false },
    { r: 2, c: 0, rowspan: 1, colspan: 1, text: 'Liguria', verified: false },
    { r: 2, c: 1, rowspan: 1, colspan: 1, text: '15', verified: false },
    { r: 2, c: 2, rowspan: 1, colspan: 1, text: '25', verified: false },
    { r: 3, c: 0, rowspan: 1, colspan: 1, text: 'Totale', verified: false },
    { r: 3, c: 1, rowspan: 1, colspan: 1, text: '99', verified: false },
    { r: 3, c: 2, rowspan: 1, colspan: 1, text: '88', verified: false },
  ]
  return grid
}

function makeChecks(): TableChecksOut {
  return {
    checks: [
      { kind: 'row', cells: [[1, 1]], total: [1, 2], ok: true, key: 'ok-1', misprint: false },
      // Deliberately out of row-major order to verify sorting: (3, 2) before (3, 1)
      {
        kind: 'col',
        cells: [
          [1, 2],
          [2, 2],
        ],
        total: [3, 2],
        ok: false,
        key: 'fail-c2',
        misprint: false,
      },
      {
        kind: 'col',
        cells: [
          [1, 1],
          [2, 1],
        ],
        total: [3, 1],
        ok: false,
        key: 'fail-c1',
        misprint: false,
      },
    ],
    passed: 1,
    failed: 2,
    misprints: 0,
    suspects: [
      [3, 1],
      [3, 2],
    ],
  }
}

function setupFetchMock(
  options: { grid?: TableGrid; checks?: TableChecksOut; consensus?: GridConsensus | null } = {},
) {
  const grid = options.grid ?? makeSampleGrid()
  const checks = options.checks ?? makeChecks()
  const consensus = options.consensus ?? null
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/tables/checks')) {
      return new Response(JSON.stringify(checks), { status: 200 })
    }
    if (url.includes('/consensus')) {
      return new Response(
        JSON.stringify(consensus ?? { run_id: null, models: [], cells: [], extra_rows: [] }),
        { status: 200 },
      )
    }
    if (url.includes('/table-headers')) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    }
    if (url.includes('/virtual-keyboard')) {
      return new Response(JSON.stringify({ ...DEFAULT_PROJECT_KEYBOARD, is_default: true }), {
        status: 200,
      })
    }
    if (url.includes('/table')) {
      return new Response(JSON.stringify({ grid }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  })
}

beforeEach(() => {
  clearVirtualKeyboardCache()
  mockSelect.mockReset()
  mockInsertText.mockReset()
  mockEditing = false
  lastImageFocus = null
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('TableWorkspacePanel sum stepper, focus band, and Structure track menu', () => {
  it('steps through failing sums in row-major order via clicks and Alt+S / Alt+Shift+S, frames row band in crop mode, and allows one-click misprint toggling', async () => {
    const user = userEvent.setup()
    setupFetchMock()

    render(
      <ConfirmProvider>
        <TableWorkspacePanel
          serverId={10}
          projectId={3}
          pageImageUrl="/page.jpg"
          pageId={5}
          pageImageSize={{ w: 1000, h: 1400 }}
          onSaveTable={vi.fn().mockResolvedValue('')}
        />
      </ConfirmProvider>,
    )

    const stepper = await screen.findByTestId('sum-stepper', {}, { timeout: 2000 })
    expect(stepper).toHaveTextContent('Σ')
    expect(stepper).toHaveTextContent('1/3')
    expect(stepper).toHaveTextContent('Alt S')
    expect(screen.queryByTestId('active-sum-problems')).not.toBeInTheDocument()

    // Clicking Next jumps to first failing check in row-major order: (3, 1) -> B4
    const nextBtn = screen.getByRole('button', {
      name: /somma errata successiva|next failing sum|somme fausse suivante/i,
    })
    const prevBtn = screen.getByRole('button', {
      name: /somma errata precedente|previous failing sum|somme fausse précédente/i,
    })
    await user.click(nextBtn)

    expect(mockSelect).toHaveBeenLastCalledWith(3, 1)
    expect(screen.getByTestId('sum-stepper-index')).toHaveTextContent('1/2')
    expect(screen.getByTestId('active-sum-problems')).toBeInTheDocument()
    expect(screen.getByTestId('mock-page-image')).toHaveAttribute('data-has-focus', 'true')
    expect(lastImageFocus).not.toBeNull()
    expect(lastImageFocus!.x0).toBe(0)
    expect(lastImageFocus!.x1).toBe(1)

    // Alt+S advances to second failing check: (3, 2) -> C4
    fireEvent.keyDown(window, { altKey: true, code: 'KeyS', key: 's' })
    expect(mockSelect).toHaveBeenLastCalledWith(3, 2)
    expect(screen.getByTestId('sum-stepper-index')).toHaveTextContent('2/2')

    // Alt+S wraps back to first failing check: (3, 1)
    fireEvent.keyDown(window, { altKey: true, code: 'KeyS', key: 's' })
    expect(mockSelect).toHaveBeenLastCalledWith(3, 1)
    expect(screen.getByTestId('sum-stepper-index')).toHaveTextContent('1/2')

    // Alt+Shift+S wraps backward to last failing check: (3, 2)
    fireEvent.keyDown(window, { altKey: true, shiftKey: true, code: 'KeyS', key: 'S' })
    expect(mockSelect).toHaveBeenLastCalledWith(3, 2)
    expect(screen.getByTestId('sum-stepper-index')).toHaveTextContent('2/2')

    // Prev button goes back to (3, 1)
    await user.click(prevBtn)
    expect(mockSelect).toHaveBeenLastCalledWith(3, 1)

    // Ignores Alt+S while editing a cell
    mockEditing = true
    mockSelect.mockClear()
    fireEvent.keyDown(window, { altKey: true, code: 'KeyS', key: 's' })
    expect(mockSelect).not.toHaveBeenCalled()
    mockEditing = false

    // Ignores Alt+S when target is an input
    const input = document.createElement('input')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { altKey: true, code: 'KeyS', key: 's' })
    expect(mockSelect).not.toHaveBeenCalled()
    input.remove()

    // Switching to full-page mode clears the crop-only row band focus
    await user.click(screen.getByRole('button', { name: 'toggle-mode' }))
    expect(screen.getByTestId('mock-page-image')).toHaveAttribute('data-mode', 'page')
    expect(screen.getByTestId('mock-page-image')).toHaveAttribute('data-has-focus', 'false')

    // One-click Printing error toggles misprint directly from the activeProblems banner
    const misprintBtn = screen.getByRole('button', {
      name: /refuso della stampa|printing error|erreur d’impression/i,
    })
    await user.click(misprintBtn)
    await waitFor(() =>
      expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-misprints', 'fail-c1'),
    )
  })

  it('keeps consensus Alt+N and Alt+V shortcuts working alongside failing sums', async () => {
    const consensus: GridConsensus = {
      run_id: 1,
      models: [
        { key: 'm1', name: 'Model A' },
        { key: 'm2', name: 'Model B' },
      ],
      cells: [
        { r: 1, c: 1, values: { m1: '10', m2: '11' }, score: 0.5, kind: 'digits', conventions: [] },
        { r: 2, c: 1, values: { m1: '15', m2: '16' }, score: 0.5, kind: 'digits', conventions: [] },
      ],
      extra_rows: [],
    }
    setupFetchMock({ consensus })

    render(
      <ConfirmProvider>
        <TableWorkspacePanel
          serverId={10}
          projectId={3}
          pageImageUrl="/page.jpg"
          pageId={5}
          pageImageSize={{ w: 1000, h: 1400 }}
          onSaveTable={vi.fn().mockResolvedValue('')}
        />
      </ConfirmProvider>,
    )

    await screen.findByTestId('consensus-bar', {}, { timeout: 2000 })
    await screen.findByTestId('sum-stepper', {}, { timeout: 2000 })

    // Alt+N steps to first disputed consensus cell (1, 1)
    fireEvent.keyDown(window, { altKey: true, code: 'KeyN', key: 'n' })
    expect(mockSelect).toHaveBeenLastCalledWith(1, 1)

    // Alt+V confirms (1, 1) and steps to next disputed cell (2, 1)
    fireEvent.keyDown(window, { altKey: true, code: 'KeyV', key: 'v' })
    expect(mockSelect).toHaveBeenLastCalledWith(2, 1)

    // Alt+S steps from (2, 1) (part of failing check 0) to failing check 1 total cell (3, 2)
    fireEvent.keyDown(window, { altKey: true, code: 'KeyS', key: 's' })
    expect(mockSelect).toHaveBeenLastCalledWith(3, 2)
  })

  it('exposes all six row and column track operations in the Structure menu with confirmation for deletes and Undo support', async () => {
    const user = userEvent.setup()
    setupFetchMock()

    render(
      <ConfirmProvider>
        <TableWorkspacePanel
          serverId={10}
          projectId={3}
          pageImageUrl={null}
          pageId={null}
          pageImageSize={null}
          onSaveTable={vi.fn().mockResolvedValue('')}
        />
      </ConfirmProvider>,
    )

    await screen.findByTestId('mock-univer')
    // Move selection to B2 (1, 1)
    await user.click(screen.getByTestId('select-r1-c1'))

    // Open Structure menu
    const structureSummary = screen
      .getByText(/struttura|structure/i)
      .closest('summary') as HTMLElement
    await user.click(structureSummary)

    // All six row/column actions are visible
    const insertRowAbove = screen.getByRole('button', {
      name: /inserisci una riga sopra|insert row above|insérer une ligne au-dessus/i,
    })
    const insertRowBelow = screen.getByRole('button', {
      name: /aggiungi una riga|add a row|ajouter une ligne/i,
    })
    const deleteRow = screen.getByRole('button', {
      name: /togli una riga|remove a row|retirer une ligne/i,
    })
    const insertColLeft = screen.getByRole('button', {
      name: /inserisci una colonna a sinistra|insert column left|insérer une colonne à gauche/i,
    })
    const insertColRight = screen.getByRole('button', {
      name: /aggiungi una colonna|add a column|ajouter une colonne/i,
    })
    const deleteCol = screen.getByRole('button', {
      name: /togli una colonna|remove a column|retirer une colonne/i,
    })

    expect(insertRowAbove).toBeInTheDocument()
    expect(insertRowBelow).toBeInTheDocument()
    expect(deleteRow).toBeInTheDocument()
    expect(insertColLeft).toBeInTheDocument()
    expect(insertColRight).toBeInTheDocument()
    expect(deleteCol).toBeInTheDocument()

    // Insert row above: rows 4 -> 5
    await user.click(insertRowAbove)
    expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-rows', '5')

    // Undo restores rows 5 -> 4
    const undoBtn = screen.getByRole('button', { name: /annulla|undo/i })
    await user.click(undoBtn)
    expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-rows', '4')

    // Insert row below: rows 4 -> 5
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /aggiungi una riga|add a row|ajouter une ligne/i,
      }),
    )
    expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-rows', '5')

    // Insert col left: cols 3 -> 4
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /inserisci una colonna a sinistra|insert column left|insérer une colonne à gauche/i,
      }),
    )
    expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-cols', '4')

    // Insert col right: cols 4 -> 5
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /aggiungi una colonna|add a column|ajouter une colonne/i,
      }),
    )
    expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-cols', '5')

    // Delete row opens confirmation dialog; accepting removes row (5 -> 4)
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /togli una riga|remove a row|retirer une ligne/i,
      }),
    )
    const dialog1 = await screen.findByRole('dialog')
    const confirmBtn1 = dialog1.querySelector('button.btn-danger') as HTMLButtonElement
    await user.click(confirmBtn1)
    await waitFor(() => expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-rows', '4'))

    // Delete col opens confirmation dialog; accepting removes col (5 -> 4)
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /togli una colonna|remove a column|retirer une colonne/i,
      }),
    )
    const dialog2 = await screen.findByRole('dialog')
    const confirmBtn2 = dialog2.querySelector('button.btn-danger') as HTMLButtonElement
    await user.click(confirmBtn2)
    await waitFor(() => expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-cols', '4'))
  })

  it('toggles the selected column in phantom_cols from the Structure menu', async () => {
    const user = userEvent.setup()
    setupFetchMock()

    render(
      <ConfirmProvider>
        <TableWorkspacePanel
          serverId={10}
          projectId={3}
          pageImageUrl={null}
          pageId={null}
          pageImageSize={null}
          onSaveTable={vi.fn().mockResolvedValue('')}
        />
      </ConfirmProvider>,
    )

    const univer = await screen.findByTestId('mock-univer')
    expect(univer).toHaveAttribute('data-phantom-cols', '')

    // Move selection to B2 (row 1, col 1)
    await user.click(screen.getByTestId('select-r1-c1'))

    const structureSummary = screen
      .getByText(/struttura|structure/i)
      .closest('summary') as HTMLElement
    await user.click(structureSummary)

    // Choosing an item closes the menu, so it is reopened before each check.
    const phantomBtn = () =>
      screen.getByRole('button', {
        name: /colonna fantasma|phantom column|colonne fantôme/i,
      })
    expect(phantomBtn()).toHaveAttribute('aria-pressed', 'false')

    await user.click(phantomBtn())
    expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-phantom-cols', '1')
    await user.click(structureSummary)
    expect(phantomBtn()).toHaveAttribute('aria-pressed', 'true')

    await user.click(phantomBtn())
    expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-phantom-cols', '')
    await user.click(structureSummary)
    expect(phantomBtn()).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('TableWorkspacePanel error recovery and nested dialog shortcut guards', () => {
  it('renders ErrorNotice with Retry when table load fails and recovers on click', async () => {
    const user = userEvent.setup()
    const grid = makeSampleGrid()
    let tableAttempts = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/tables/checks')) {
        return new Response(JSON.stringify(makeChecks()), { status: 200 })
      }
      if (url.includes('/consensus')) {
        return new Response(
          JSON.stringify({ run_id: null, models: [], cells: [], extra_rows: [] }),
          { status: 200 },
        )
      }
      if (url.includes('/table-headers')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url.includes('/virtual-keyboard')) {
        return new Response(JSON.stringify({ ...DEFAULT_PROJECT_KEYBOARD, is_default: true }), {
          status: 200,
        })
      }
      if (url.includes('/table')) {
        tableAttempts += 1
        if (tableAttempts === 1) {
          return new Response(JSON.stringify({ detail: 'Database temporarily unavailable' }), {
            status: 503,
            statusText: 'Service Unavailable',
          })
        }
        return new Response(JSON.stringify({ grid }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    render(
      <ConfirmProvider>
        <TableWorkspacePanel
          serverId={10}
          projectId={3}
          pageImageUrl={null}
          pageId={null}
          pageImageSize={null}
          onSaveTable={vi.fn().mockResolvedValue('')}
        />
      </ConfirmProvider>,
    )

    const alert = await screen.findByRole('alert')
    expect(alert).toBeInTheDocument()
    const retryBtn = screen.getByRole('button', { name: /riprova|retry|réessayer/i })
    await user.click(retryBtn)

    await screen.findByTestId('mock-univer')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(tableAttempts).toBe(2)
  })

  it('displays inline ErrorNotice with Retry on save failure and clears on retry without showing Discard during normal editing', async () => {
    const user = userEvent.setup()
    setupFetchMock()
    const onSaveTable = vi
      .fn<(id: number, grid: TableGrid) => Promise<string>>()
      .mockRejectedValueOnce(new Error('Transient save error'))
      .mockResolvedValueOnce('<table></table>')

    render(
      <ConfirmProvider>
        <TableWorkspacePanel
          serverId={10}
          projectId={3}
          pageImageUrl={null}
          pageId={null}
          pageImageSize={null}
          onSaveTable={onSaveTable}
        />
      </ConfirmProvider>,
    )

    await screen.findByTestId('mock-univer')
    // Mutate grid via Structure -> Insert row above, then trigger Save immediately
    const structureSummary = screen
      .getByText(/struttura|structure/i)
      .closest('summary') as HTMLElement
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /inserisci una riga sopra|insert row above|insérer une ligne au-dessus/i,
      }),
    )
    const saveBtn = screen.getByRole('button', { name: /^(salva|save|enregistrer)$/i })
    await user.click(saveBtn)

    const saveErrorWrap = await screen.findByTestId('table-save-error')
    expect(saveErrorWrap).toBeInTheDocument()
    // Discard and close must remain hidden during normal editing
    expect(
      screen.queryByRole('button', {
        name: /scarta e chiudi|discard and close|abandonner et fermer/i,
      }),
    ).not.toBeInTheDocument()

    const retryBtn = screen.getByRole('button', { name: /riprova|retry|réessayer/i })
    await user.click(retryBtn)

    await waitFor(() => expect(screen.queryByTestId('table-save-error')).not.toBeInTheDocument())
    expect(onSaveTable).toHaveBeenCalledTimes(2)
  })

  it('focuses save ErrorNotice and reveals Discard and close on host modal close-flush failure', async () => {
    const user = userEvent.setup()
    setupFetchMock()
    const onSaveTable = vi
      .fn<(id: number, grid: TableGrid) => Promise<string>>()
      .mockRejectedValue(new Error('Offline on close'))

    function ModalHarness() {
      const [open, setOpen] = useState(true)
      const [closeFailureCount, setCloseFailureCount] = useState(0)
      const flushRef = useRef<(() => Promise<void>) | null>(null)
      const close = useCallback(() => {
        void (async () => {
          try {
            await flushRef.current?.()
            setCloseFailureCount(0)
            setOpen(false)
          } catch {
            setCloseFailureCount((c) => c + 1)
          }
        })()
      }, [])
      const discardAndClose = useCallback(() => {
        setCloseFailureCount(0)
        setOpen(false)
      }, [])

      return (
        <ConfirmProvider>
          {open ? (
            <Modal title="Table" onClose={close} closeOnBackdrop={false} closeOnEscape>
              <TableWorkspacePanel
                serverId={10}
                projectId={3}
                pageImageUrl={null}
                pageId={null}
                pageImageSize={null}
                onSaveTable={onSaveTable}
                flushRef={flushRef}
                closeFailureCount={closeFailureCount}
                onDiscardAndClose={discardAndClose}
              />
            </Modal>
          ) : (
            <div data-testid="modal-closed" />
          )}
        </ConfirmProvider>
      )
    }

    render(<ModalHarness />)
    await screen.findByTestId('mock-univer')

    // Make the grid dirty via Structure -> Insert row above
    const structureSummary = screen
      .getByText(/struttura|structure/i)
      .closest('summary') as HTMLElement
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /inserisci una riga sopra|insert row above|insérer une ligne au-dessus/i,
      }),
    )

    // Attempt to close the host modal via its close button
    const modalCloseBtn = document.querySelector('[data-modal-close="true"]') as HTMLButtonElement
    expect(modalCloseBtn).not.toBeNull()
    await user.click(modalCloseBtn)

    // Modal stays open, focus moves to save error notice, and Discard and close appears
    const saveErrorWrap = await screen.findByTestId('table-save-error')
    await waitFor(() => expect(saveErrorWrap).toHaveFocus())
    expect(screen.queryByTestId('modal-closed')).not.toBeInTheDocument()

    const discardBtn = screen.getByRole('button', {
      name: /scarta e chiudi|discard and close|abandonner et fermer/i,
    })
    expect(discardBtn).toBeInTheDocument()
    const saveCallsBeforeDiscard = onSaveTable.mock.calls.length

    await user.click(discardBtn)
    await screen.findByTestId('modal-closed')
    // Discarding clears dirty state so unmount does not trigger another save
    expect(onSaveTable).toHaveBeenCalledTimes(saveCallsBeforeDiscard)
  })

  it('blocks Alt shortcuts while child dialogs or confirmations are open, while allowing them inside a host modal', async () => {
    const user = userEvent.setup()
    const consensus: GridConsensus = {
      run_id: 1,
      models: [
        { key: 'm1', name: 'Model A' },
        { key: 'm2', name: 'Model B' },
      ],
      cells: [
        { r: 1, c: 1, values: { m1: '10', m2: '11' }, score: 0.5, kind: 'digits', conventions: [] },
        { r: 2, c: 1, values: { m1: '15', m2: '16' }, score: 0.5, kind: 'digits', conventions: [] },
      ],
      extra_rows: [],
    }
    const keyboard = {
      groups: [
        {
          id: 'test',
          label: 'Test',
          keys: [{ label: '§', value: '§', shortcut: 'Alt+A' }],
        },
      ],
      is_default: false,
    }
    const grid = makeSampleGrid()
    const checks = makeChecks()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/tables/checks')) {
        return new Response(JSON.stringify(checks), { status: 200 })
      }
      if (url.includes('/consensus')) {
        return new Response(JSON.stringify(consensus), { status: 200 })
      }
      if (url.includes('/table-headers')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url.includes('/virtual-keyboard')) {
        return new Response(JSON.stringify(keyboard), { status: 200 })
      }
      if (url.includes('/table')) {
        return new Response(JSON.stringify({ grid }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    render(
      <ConfirmProvider>
        <div role="dialog" aria-label="Host table modal">
          <TableWorkspacePanel
            serverId={10}
            projectId={3}
            pageImageUrl={null}
            pageId={5}
            pageImageSize={null}
            onSaveTable={vi.fn().mockResolvedValue('')}
          />
        </div>
      </ConfirmProvider>,
    )

    await screen.findByTestId('consensus-bar', {}, { timeout: 2000 })
    await screen.findByTestId('sum-stepper', {}, { timeout: 2000 })

    // Inside host modal (only enclosing dialog open), Alt shortcuts still work
    fireEvent.keyDown(window, { altKey: true, code: 'KeyN', key: 'n' })
    expect(mockSelect).toHaveBeenLastCalledWith(1, 1)
    fireEvent.keyDown(window, { altKey: true, code: 'KeyS', key: 's' })
    expect(mockSelect).toHaveBeenLastCalledWith(3, 2)
    fireEvent.keyDown(window, { altKey: true, code: 'KeyA', key: 'a' })
    expect(mockInsertText).toHaveBeenLastCalledWith('§')

    const fireAllAltShortcuts = () => {
      mockSelect.mockClear()
      mockInsertText.mockClear()
      fireEvent.keyDown(window, { altKey: true, code: 'KeyN', key: 'n' })
      fireEvent.keyDown(window, { altKey: true, code: 'KeyV', key: 'v' })
      fireEvent.keyDown(window, { altKey: true, code: 'Digit1', key: '1' })
      fireEvent.keyDown(window, { altKey: true, code: 'KeyS', key: 's' })
      fireEvent.keyDown(window, { altKey: true, code: 'KeyA', key: 'a' })
      expect(mockSelect).not.toHaveBeenCalled()
      expect(mockInsertText).not.toHaveBeenCalled()
    }

    const closeTopDialog = async () => {
      const dialogs = screen.getAllByRole('dialog')
      const top = dialogs[dialogs.length - 1]
      const closeBtn =
        top.querySelector<HTMLButtonElement>('[data-modal-close="true"]') ??
        top.querySelector<HTMLButtonElement>('button.btn:not(.btn-danger)')
      expect(closeBtn).not.toBeNull()
      await user.click(closeBtn!)
      await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(1))
    }

    // 1. SplitColumnDialog
    const structureSummary = screen
      .getByText(/struttura|structure/i)
      .closest('summary') as HTMLElement
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /separa la colonna|split the column|scinder la colonne/i,
      }),
    )
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    fireAllAltShortcuts()
    await closeTopDialog()

    // 2. KnownHeaderDialog
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /sostituisci con intestazione nota|replace with known header|remplacer par un en-tête connu/i,
      }),
    )
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    fireAllAltShortcuts()
    await closeTopDialog()

    // 3. VirtualKeyboardDialog
    await user.click(
      screen.getByRole('button', {
        name: /tastiera|keyboard|clavier/i,
      }),
    )
    await user.click(
      screen.getByRole('button', {
        name: /personalizza|customize|personnaliser/i,
      }),
    )
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    fireAllAltShortcuts()
    await closeTopDialog()

    // 4. Confirmation modal (Remove row)
    await user.click(structureSummary)
    await user.click(
      screen.getByRole('button', {
        name: /togli una riga|remove a row|retirer une ligne/i,
      }),
    )
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    fireAllAltShortcuts()
    await closeTopDialog()

    // After closing child dialogs, Alt shortcuts work again
    fireEvent.keyDown(window, { altKey: true, code: 'KeyS', key: 's' })
    expect(mockSelect).toHaveBeenCalled()
    fireEvent.keyDown(window, { altKey: true, code: 'KeyA', key: 'a' })
    expect(mockInsertText).toHaveBeenCalledWith('§')
  })
})
