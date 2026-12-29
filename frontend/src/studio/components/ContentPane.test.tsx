// @vitest-environment jsdom
/**
 * Test of the content panel: **the only zone of the right rail**. A list of editable rows (one
 * per block) with crop + editor side by side, reading order governed by the rows themselves, the
 * model's live output above the list. Tables load the sheet from the server.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'

// Univer draws on a canvas: it cannot mount in jsdom. Here what matters is our wiring (card →
// work view → boundaries → save); that the sheet is really visible is proven by the browser, not
// by this test.
vi.mock('./UniverSheet', () => ({
  default: function MockUniverSheet({
    suspects,
    onSelectionChange,
    disagreements,
    cellChoices,
    onCellChoice,
    onEscapeExit,
    grid,
  }: {
    grid?: { cells: { r: number; c: number; text?: string; verified?: boolean; source?: string }[] }
    suspects?: [number, number][]
    onSelectionChange?: (s: {
      startRow: number
      startColumn: number
      endRow: number
      endColumn: number
    }) => void
    disagreements?: { partly: [number, number][]; disagree: [number, number][] }
    cellChoices?: (
      row: number,
      column: number,
    ) => { label: string; value: string; model?: string }[]
    onCellChoice?: (
      row: number,
      column: number,
      choice: { label: string; value: string; model?: string },
    ) => void
    onEscapeExit?: () => void
  }) {
    const hostRef = useRef<HTMLDivElement>(null)
    const exitRef = useRef(onEscapeExit)
    exitRef.current = onEscapeExit
    useEffect(() => {
      const node = hostRef.current
      if (!node) return
      const onKey = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (
          document.activeElement instanceof HTMLElement &&
          node.contains(document.activeElement)
        ) {
          document.activeElement.blur()
        }
        exitRef.current?.()
      }
      node.addEventListener('keydown', onKey)
      return () => node.removeEventListener('keydown', onKey)
    }, [])
    return (
      <div
        ref={hostRef}
        data-testid="univer-sheet"
        data-suspects={JSON.stringify(suspects ?? [])}
        data-disagreements={JSON.stringify(disagreements ?? null)}
        data-verified={JSON.stringify(
          (grid?.cells ?? []).filter((cell) => cell.verified).map((cell) => [cell.r, cell.c]),
        )}
        data-cell-1-1={grid?.cells.find((cell) => cell.r === 1 && cell.c === 1)?.text ?? ''}
      >
        <ul data-testid="choices-1-1">
          {(cellChoices?.(1, 1) ?? []).map((choice) => (
            <li key={choice.label}>{choice.label}</li>
          ))}
        </ul>
        <button
          type="button"
          data-testid="sheet-focus-target"
          onClick={() =>
            onSelectionChange?.({ startRow: 1, startColumn: 1, endRow: 1, endColumn: 1 })
          }
        >
          seleziona B2
        </button>
        <button
          type="button"
          onClick={() => {
            const choice = cellChoices?.(1, 1)[0]
            if (choice) onCellChoice?.(1, 1, choice)
          }}
        >
          scegli B2
        </button>
        <button
          type="button"
          onClick={() =>
            onSelectionChange?.({ startRow: 2, startColumn: 3, endRow: 2, endColumn: 3 })
          }
        >
          seleziona D3
        </button>
      </div>
    )
  },
}))

import { type Locale, setLocale } from '../../i18n'
import { emptyGrid } from '../../lib/grid'
import type { LabelDef } from '../../lib/types'
import type { DisplayBlock, PrefillDraft } from '../types'
import ContentPane, { defaultSourceName } from './ContentPane'

afterEach(() => cleanup())

function makeBlock(patch: Partial<DisplayBlock>): DisplayBlock {
  return {
    id: 'b1',
    serverId: 11,
    label: 'Text',
    kind: 'rect',
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
    ],
    content: '',
    orderIdx: 1,
    confirmed: false,
    prefill: null,
    ...patch,
  }
}

const noop = {
  onSelect: vi.fn(),
  onContent: vi.fn(),
  onLabel: vi.fn(),
  onConfirmed: vi.fn(),
  onDelete: vi.fn(),
  onSaveTable: vi.fn(),
  onDraftContent: vi.fn(),
  onDraftLabel: vi.fn(),
  onDraftGrid: vi.fn(),
  onSaveDraftGrid: vi.fn(),
  onDraftConfirmed: vi.fn(),
  onDraftReject: vi.fn(),
}

describe('ContentPane', () => {
  it('page without blocks: named empty state', () => {
    render(
      <ContentPane
        blocks={[]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
      />,
    )
    expect(screen.getByText(/Nessun blocco/)).toBeTruthy()
  })

  it('the structural classes declare that they carry no text', () => {
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Picture' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
      />,
    )
    expect(screen.getByText(/classe è strutturale/)).toBeTruthy()
    expect(screen.queryByLabelText(/Bozza/)).toBeNull()
  })

  it('text block: the row shows the editor with the content', () => {
    const onContent = vi.fn()
    render(
      <ContentPane
        blocks={[makeBlock({ content: 'Aagtekerk .. (Vereenigde)' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
        onContent={onContent}
      />,
    )
    const editor = screen.getByLabelText(/Trascrizione del blocco/) as HTMLTextAreaElement
    expect(editor.value).toBe('Aagtekerk .. (Vereenigde)')
  })

  it('Table block: the row is a card, the sheet opens in the work view', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ grid: emptyGrid(2, 2), otsl: '' }),
      }),
    )
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Table' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        pageId={1}
        pageImageUrl="/api/pages/1/preview"
        {...noop}
      />,
    )
    // There is no sheet in the rail: a table does not fit there (520 px of rail).
    expect(screen.queryByTestId('univer-sheet')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Apri la tabella' }))

    // The work view mounts the surface and, beside it, the boundaries.
    await waitFor(() => expect(screen.getByTestId('univer-sheet')).toBeTruthy())
    // The dimensions are structural context, not another status row.
    await userEvent.click(screen.getByText('Struttura'))
    expect(screen.getByText(/\d+ righe × \d+ colonne/)).toBeTruthy()
    expect(screen.getByAltText(/Scansione della pagina/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Salvato' })).toBeTruthy()
  })

  it('work view: the sums that do not add up reach the sheet and it says so', async () => {
    const checks = {
      checks: [
        {
          kind: 'row',
          cells: [
            [1, 1],
            [1, 2],
          ],
          total: [1, 3],
          ok: true,
        },
        {
          kind: 'row',
          cells: [
            [2, 1],
            [2, 2],
          ],
          total: [2, 3],
          ok: false,
        },
      ],
      passed: 1,
      failed: 1,
      suspects: [[2, 3]],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              String(url).includes('/tables/checks') ? checks : { grid: emptyGrid(3, 4) },
            ),
        }),
      ),
    )
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Table' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Apri la tabella' }))
    await waitFor(() =>
      expect(screen.getByTitle(/Somme: 1 su 2 tornano · 1 no/)).toHaveTextContent(/Σ\s*1\/2/),
    )
    expect(screen.getByTestId('univer-sheet')).toHaveAttribute('data-suspects', '[[2,3]]')
    // Once the cell is selected, the row says which sum does not add up.
    await userEvent.click(screen.getByRole('button', { name: 'seleziona D3' }))
    expect(screen.getByText('Summation Error in column (4) ≠ column (2) + (3)')).toBeTruthy()
  })

  // Lloyd's Daily Index, 1 April 1920: Gemini drops the year where Reg is blank.
  it('model comparison: counts by type, goes to the next cell (numbers first) and confirms my reading', async () => {
    const grid = emptyGrid(4, 4)
    const mine: Record<string, string> = {
      '0:0': 'STEAMER—Owner',
      '0:3': 'Year',
      '1:1': 'Genva',
      '2:3': '18',
      '3:3': '06',
    }
    grid.cells = grid.cells.map((cell) => ({
      ...cell,
      text: mine[`${cell.r}:${cell.c}`] ?? cell.text,
      source: 'ocr' as const,
    }))
    const consensus = {
      run_id: 2,
      models: [
        { key: 'p3', name: 'OCRia-1' },
        { key: 'p1', name: 'Gemini' },
      ],
      cells: [
        {
          r: 0,
          c: 0,
          values: { p3: 'STEAMER—Owner', p1: 'STEAMER-Owner' },
          score: 0,
          kind: 'convention',
          conventions: ['dash'],
        },
        {
          r: 1,
          c: 1,
          values: { p3: 'Genova', p1: '' },
          score: 1,
          kind: 'missing',
          conventions: [],
        },
        { r: 2, c: 3, values: { p3: '18', p1: '' }, score: 1, kind: 'digits', conventions: [] },
        { r: 3, c: 3, values: { p3: '06', p1: '' }, score: 1, kind: 'digits', conventions: [] },
      ],
      extra_rows: [],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              String(url).includes('/consensus')
                ? consensus
                : String(url).includes('/tables/checks')
                  ? { checks: [], passed: 0, failed: 0, suspects: [] }
                  : { grid },
            ),
        }),
      ),
    )
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Table' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Apri la tabella' }))
    const bar = await screen.findByTestId('consensus-bar')
    await waitFor(() => expect(bar).toHaveTextContent('3 celle in disaccordo'))
    expect(bar).toHaveTextContent('2 numeri diversi')
    expect(bar).toHaveTextContent('1 letta da un modello solo')
    expect(bar).toHaveTextContent('1 cella diversa solo per convenzione')
    // The convention is not painted; a reading missing is red like a number.
    expect(screen.getByTestId('univer-sheet')).toHaveAttribute(
      'data-disagreements',
      JSON.stringify({
        partly: [],
        disagree: [
          [2, 3],
          [3, 3],
          [1, 1],
        ],
        resolved: [],
      }),
    )
    // The same slip twice in one column: offered as a group.
    expect(screen.getByTestId('confirm-groups')).toHaveTextContent(
      'Colonna D (Year): 2 numeri che leggi come OCRia-1 e che Gemini lascia vuoti.',
    )
    // Selecting a disputed cell displays its disagreement kind, readings, and apply buttons in the docked inspector.
    await userEvent.click(screen.getByRole('button', { name: 'seleziona B2' }))
    const inspector = screen.getByTestId('consensus-inspector')
    expect(inspector).toHaveTextContent('lettura mancante')
    expect(inspector).toHaveTextContent('Gemini:(vuota)')
    expect(screen.getByTestId('choices-1-1').textContent).toBe(
      'Usa OCRia-1: «Genova»Svuota la cella (Gemini non legge niente)',
    )
    expect(screen.getByTestId('consensus-inspector-choices')).toHaveTextContent(
      'Usa OCRia-1: «Genova»',
    )
    expect(screen.getByTestId('consensus-inspector-choices')).toHaveTextContent(
      'Svuota la cella (Gemini non legge niente)',
    )
    // Next goes to the numbers first; confirming marks the cell verified and moves on.
    await userEvent.click(screen.getByRole('button', { name: /Cella successiva/ }))
    await userEvent.click(screen.getByRole('button', { name: /La mia lettura è giusta/ }))
    await waitFor(() =>
      expect(screen.getByTestId('univer-sheet')).toHaveAttribute('data-verified', '[[2,3]]'),
    )
    await waitFor(() => expect(bar).toHaveTextContent('2 celle in disaccordo'))
    await userEvent.click(screen.getByRole('button', { name: /La mia lettura è giusta/ }))
    await waitFor(() =>
      expect(screen.getByTestId('univer-sheet')).toHaveAttribute('data-verified', '[[2,3],[3,3]]'),
    )
    expect(bar).toHaveTextContent('2 corrette')
  })

  it('model comparison: a reading taken and a cell confirmed are recorded for everyone on the page', async () => {
    const grid = emptyGrid(4, 4)
    const mine: Record<string, string> = { '1:1': 'Genva', '2:3': '18' }
    grid.cells = grid.cells.map((cell) => ({
      ...cell,
      text: mine[`${cell.r}:${cell.c}`] ?? cell.text,
      source: 'ocr' as const,
      verified: false,
    }))
    const consensus = {
      run_id: 2,
      models: [
        { key: 'p3', name: 'OCRia-1' },
        { key: 'p1', name: 'Gemini' },
      ],
      cells: [
        {
          r: 1,
          c: 1,
          values: { p3: 'Genova', p1: 'Genva' },
          score: 0.2,
          kind: 'text',
          conventions: [],
        },
        { r: 2, c: 3, values: { p3: '18', p1: '13' }, score: 1, kind: 'digits', conventions: [] },
      ],
      extra_rows: [],
    }
    const fetchMock = vi.fn().mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            String(url).includes('/consensus/decisions')
              ? { decision: null, resolved: [] }
              : String(url).includes('/consensus')
                ? consensus
                : String(url).includes('/tables/checks')
                  ? { checks: [], passed: 0, failed: 0, suspects: [] }
                  : { grid },
          ),
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Table' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        pageId={5}
        {...noop}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Apri la tabella' }))
    await screen.findByTestId('consensus-bar')
    const decisions = () =>
      fetchMock.mock.calls
        .filter(([url]) => String(url).includes('/pages/5/consensus/decisions'))
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)))

    await userEvent.click(screen.getByRole('button', { name: 'scegli B2' }))
    await waitFor(() => expect(decisions()).toHaveLength(1))
    expect(decisions()[0]).toEqual({
      run_id: 2,
      kind: 'use_model',
      block_id: 11,
      model_key: 'p3',
      before: { cells: [{ r: 1, c: 1, text: 'Genva', verified: false, source: 'ocr' }] },
      after: { cells: [{ r: 1, c: 1, text: 'Genova' }] },
    })

    await userEvent.click(screen.getByRole('button', { name: /Cella successiva/ }))
    await userEvent.click(screen.getByRole('button', { name: /La mia lettura è giusta/ }))
    await waitFor(() => expect(decisions()).toHaveLength(2))
    expect(decisions()[1]).toEqual({
      run_id: 2,
      kind: 'confirm_mine',
      block_id: 11,
      before: { cells: [{ r: 2, c: 3, text: '18', verified: false, source: 'ocr' }] },
      after: { cells: [{ r: 2, c: 3, text: '18', verified: true }] },
    })
  })

  it('model comparison: the disputed cells are coloured in the sheet and hovering shows the readings', async () => {
    const grid = emptyGrid(3, 4)
    grid.cells = grid.cells.map((cell) =>
      cell.r === 1 && cell.c === 1
        ? { ...cell, text: 'Genva', source: 'ocr' as const }
        : // Already corrected by hand: resolved, painted violet.
          cell.r === 2 && cell.c === 2
          ? { ...cell, text: '1523', source: 'manual' as const }
          : { ...cell, source: 'ocr' as const },
    )
    const consensus = {
      run_id: 2,
      models: [
        { key: 'p3', name: 'OCRia-1' },
        { key: 'p1', name: 'Argon' },
      ],
      cells: [
        { r: 0, c: 0, values: { p3: 'Nave', p1: 'Nave' }, score: 0, kind: 'same', conventions: [] },
        {
          r: 1,
          c: 1,
          values: { p3: 'Genova', p1: 'Genovo' },
          score: 0.17,
          kind: 'text',
          conventions: [],
        },
        { r: 2, c: 2, values: { p3: '1523', p1: null }, score: 1, kind: 'digits', conventions: [] },
      ],
      extra_rows: [],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              String(url).includes('/consensus')
                ? consensus
                : String(url).includes('/tables/checks')
                  ? { checks: [], passed: 0, failed: 0, suspects: [] }
                  : { grid },
            ),
        }),
      ),
    )
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Table' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Apri la tabella' }))
    await waitFor(() =>
      expect(screen.getByTestId('consensus-bar')).toHaveTextContent('1 cella in disaccordo'),
    )
    expect(screen.getByTestId('consensus-bar')).toHaveTextContent('1 corretta')
    expect(screen.getByTestId('univer-sheet')).toHaveAttribute(
      'data-disagreements',
      JSON.stringify({ partly: [[1, 1]], disagree: [], resolved: [[2, 2]] }),
    )
    // Selecting a disputed cell shows its readings and focusable choices in the docked inspector.
    await userEvent.click(screen.getByRole('button', { name: 'seleziona B2' }))
    const inspector = screen.getByTestId('consensus-inspector')
    expect(inspector).toHaveTextContent('La tua trascrizione: Genva')
    expect(inspector).toHaveTextContent('OCRia-1:Genova')
    expect(inspector).toHaveTextContent('Argon:Genovo')
    expect(screen.getByTestId('choices-1-1')).toHaveTextContent('Usa OCRia-1: «Genova»')
    expect(screen.getByTestId('choices-1-1')).toHaveTextContent('Usa Argon: «Genovo»')
    // Turned off, the sheet is plain again and the docked inspector hides.
    await userEvent.click(screen.getByLabelText('Mostra disaccordi'))
    expect(screen.getByTestId('univer-sheet')).toHaveAttribute('data-disagreements', 'null')
    expect(screen.queryByTestId('consensus-inspector')).toBeNull()
  })

  it('table modal: Escape exits sheet to toolbar, second Escape flushes and closes returning focus, and shows exit hint', async () => {
    const grid = emptyGrid(2, 2)
    grid.cells[0].text = 'Nave'
    const onSaveTable = vi.fn().mockResolvedValue('')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ grid, otsl: '' }),
      }),
    )
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Table' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
        onSaveTable={onSaveTable}
      />,
    )
    const trigger = screen.getByRole('button', { name: 'Apri la tabella' })
    trigger.focus()
    await userEvent.click(trigger)
    await waitFor(() => expect(screen.getByTestId('univer-sheet')).toBeTruthy())

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAccessibleDescription(/Esc: esci dalla griglia/)

    const sheetTarget = screen.getByTestId('sheet-focus-target')
    sheetTarget.focus()
    expect(sheetTarget).toHaveFocus()

    // First Escape moves focus from the sheet to the workspace toolbar without closing the modal.
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    const toolbar = screen.getByRole('toolbar')
    expect(toolbar.contains(document.activeElement)).toBe(true)

    // Second Escape from the toolbar closes the modal and returns focus to the trigger button.
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(trigger).toHaveFocus()
  })

  it('docked consensus inspector: keyboard activation and Alt+1 apply model readings, record decisions, and render Menu for >3 choices', async () => {
    const grid = emptyGrid(3, 3)
    grid.cells = grid.cells.map((cell) =>
      cell.r === 1 && cell.c === 1
        ? { ...cell, text: 'Genva', source: 'ocr' as const, verified: false }
        : cell.r === 2 && cell.c === 2
          ? { ...cell, text: '100', source: 'ocr' as const, verified: false }
          : { ...cell, source: 'ocr' as const },
    )
    const consensus = {
      run_id: 7,
      models: [
        { key: 'm1', name: 'ModelA' },
        { key: 'm2', name: 'ModelB' },
        { key: 'm3', name: 'ModelC' },
        { key: 'm4', name: 'ModelD' },
      ],
      cells: [
        {
          r: 1,
          c: 1,
          values: { m1: 'Genova', m2: 'Genovo', m3: 'Genva', m4: 'Genva' },
          score: 0.4,
          kind: 'text',
          conventions: [],
        },
        {
          r: 2,
          c: 2,
          values: { m1: '101', m2: '102', m3: '103', m4: '104' },
          score: 1,
          kind: 'digits',
          conventions: [],
        },
      ],
      extra_rows: [],
    }
    const fetchMock = vi.fn().mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            String(url).includes('/consensus/decisions')
              ? { decision: null, resolved: [] }
              : String(url).includes('/consensus')
                ? consensus
                : String(url).includes('/tables/checks')
                  ? { checks: [], passed: 0, failed: 0, suspects: [] }
                  : { grid },
          ),
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Table' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        pageId={5}
        {...noop}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Apri la tabella' }))
    await screen.findByTestId('consensus-bar')

    // Select B2 (2 choices -> direct focusable buttons).
    await userEvent.click(screen.getByRole('button', { name: 'seleziona B2' }))
    const applyBtn = screen.getByRole('button', { name: /Usa ModelA: «Genova»/ })
    applyBtn.focus()
    await userEvent.keyboard('{Enter}')

    await waitFor(() =>
      expect(screen.getByTestId('univer-sheet')).toHaveAttribute('data-cell-1-1', 'Genova'),
    )
    expect(screen.getByTestId('univer-sheet')).toHaveAttribute('data-verified', '[[1,1]]')
    const decisions = fetchMock.mock.calls
      .filter(([url]) => String(url).includes('/pages/5/consensus/decisions'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)))
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({
      kind: 'use_model',
      model_key: 'm1',
      after: { cells: [{ r: 1, c: 1, text: 'Genova' }] },
    })

    // Move to C3 via Alt+N (4 choices -> shared Menu component) and apply choice 2 via Alt+2.
    await userEvent.keyboard('{Alt>}n{/Alt}')
    await waitFor(() => expect(screen.getByTestId('consensus-inspector')).toHaveTextContent('C3'))
    const choicesWrap = screen.getByTestId('consensus-inspector-choices')
    expect(choicesWrap.querySelector('details')).not.toBeNull()
    expect(choicesWrap).toHaveTextContent('Applica lettura (4)')

    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '2',
        code: 'Digit2',
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    await waitFor(() => {
      const updated = fetchMock.mock.calls
        .filter(([url]) => String(url).includes('/pages/5/consensus/decisions'))
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)))
      expect(updated).toHaveLength(2)
      expect(updated[1]).toMatchObject({
        kind: 'use_model',
        model_key: 'm2',
        after: { cells: [{ r: 2, c: 2, text: '102' }] },
      })
    })
  })

  it('a sum the print got wrong is confirmed as a misprint and stops counting', async () => {
    const checks = {
      checks: [
        {
          kind: 'row',
          cells: [
            [2, 1],
            [2, 2],
          ],
          total: [2, 3],
          ok: false,
          key: 'row:79,492=17,411+62,031',
          misprint: false,
        },
      ],
      passed: 0,
      failed: 1,
      suspects: [[2, 3]],
    }
    const fetchMock = vi.fn().mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            String(url).includes('/tables/checks') ? checks : { grid: emptyGrid(3, 4) },
          ),
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    render(
      <ContentPane
        blocks={[makeBlock({ label: 'Table' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Apri la tabella' }))
    await waitFor(() =>
      expect(screen.getByTitle(/Somme: 0 su 1 tornano · 1 no/)).toHaveTextContent(/Σ\s*0\/1/),
    )
    await userEvent.click(screen.getByRole('button', { name: 'seleziona D3' }))
    await userEvent.click(screen.getByRole('button', { name: 'Refuso della stampa' }))
    // The confirmation enters the grid: the sums are recomputed with it.
    await waitFor(
      () => {
        const sent = fetchMock.mock.calls
          .filter(([url]) => String(url).includes('/tables/checks'))
          .map(([, init]) => JSON.parse((init as RequestInit).body as string))
        expect(sent[sent.length - 1]?.misprints).toEqual(['row:79,492=17,411+62,031'])
      },
      { timeout: 2000 },
    )
  })

  it('a verified, unselected block sits on one row; selected, it opens again', () => {
    const block = makeBlock({ confirmed: true, content: 'TRADE WITH COUNTRIES.' })
    const { rerender } = render(
      <ContentPane
        blocks={[block]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
      />,
    )
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText('TRADE WITH COUNTRIES.')).toBeTruthy()
    rerender(
      <ContentPane
        blocks={[block]}
        drafts={[]}
        labels={[]}
        selectedId="b1"
        working={null}
        {...noop}
      />,
    )
    expect(screen.getByRole('textbox')).toHaveValue('TRADE WITH COUNTRIES.')
  })

  it('block not saved yet: the crop says so, it does not disappear', () => {
    render(
      <ContentPane
        blocks={[makeBlock({ serverId: null })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
      />,
    )
    expect(screen.getByText(/Salva il blocco per vedere il ritaglio/)).toBeTruthy()
  })

  it('renders a Markdown table even while the stream is incomplete', () => {
    render(
      <ContentPane
        blocks={[]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={{
          engine: 'Unlimited-OCR-2',
          startedAt: Date.now(),
          blocks: 0,
          last: null,
          output: {
            phase: 'end2end',
            text: '| Vessel | Port |\n|---|---|\n| Aagtekerk | Calcutta |',
          },
        }}
        {...noop}
      />,
    )
    expect(screen.getByText('Aagtekerk')).toBeTruthy()
    expect(screen.getByText('Calcutta')).toBeTruthy()
  })

  it('renders HTML cells before the table is closed', () => {
    render(
      <ContentPane
        blocks={[]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={{
          engine: 'Unlimited-OCR-2',
          startedAt: Date.now(),
          blocks: 0,
          last: null,
          output: { phase: 'end2end', text: '<table><tr><td>Vessel</td><td>Calcutta' },
        }}
        {...noop}
      />,
    )
    expect(screen.getByText('Vessel')).toBeTruthy()
    expect(screen.getByText('Calcutta')).toBeTruthy()
  })

  it('renders native OTSL even while the last row is incomplete', () => {
    render(
      <ContentPane
        blocks={[]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={{
          engine: 'MinerU2.5',
          startedAt: Date.now(),
          blocks: 0,
          last: null,
          output: {
            phase: 'table',
            text: '<fcel>VESSEL—Owner<fcel>Flg<fcel>Reg<nl><fcel>A. C. Bedford<fcel>Am<fcel>*R<nl><fcel>Incomplete',
          },
        }}
        {...noop}
      />,
    )
    expect(screen.getByText('VESSEL—Owner')).toBeTruthy()
    expect(screen.getByText('A. C. Bedford')).toBeTruthy()
    expect(screen.getByText('Incomplete')).toBeTruthy()
  })

  it('the reading order is governed from the row: no second list', async () => {
    const user = userEvent.setup()
    const onMove = vi.fn()
    render(
      <ContentPane
        blocks={[
          makeBlock({ id: 'b1', serverId: 11, orderIdx: 0, label: 'Title' }),
          makeBlock({ id: 'b2', serverId: 12, orderIdx: 1, label: 'Text' }),
        ]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        onMove={onMove}
        {...noop}
      />,
    )
    // A single region: the content. Layers and rules are no longer modules.
    expect(screen.getAllByRole('region')).toHaveLength(1)
    expect(screen.queryByRole('region', { name: 'Livelli' })).toBeNull()

    await user.click(screen.getByLabelText('Sposta Testo su nell’ordine di lettura'))
    expect(onMove).toHaveBeenCalledWith('b2', -1)
  })

  it("Alt+arrow on the row reorders, Delete removes: the list stays the canvas's equivalent", async () => {
    const user = userEvent.setup()
    const onMove = vi.fn()
    const onDelete = vi.fn()
    render(
      <ContentPane
        blocks={[makeBlock({ id: 'b1', orderIdx: 0, label: 'Title' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        onMove={onMove}
        {...noop}
        onDelete={onDelete}
      />,
    )
    const handle = screen.getByRole('button', { name: 'Blocco 1: Titolo' })
    handle.focus()
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(onMove).toHaveBeenCalledWith('b1', 1)
    await user.keyboard('{Delete}')
    expect(onDelete).toHaveBeenCalledWith('b1')
  })

  it('the transcription rules toggle inline from the header without a duplicate Options menu entry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({ conventions: [{ id: 'soft_hyphen', label: 'x', checked: false }] }),
      }),
    )
    const user = userEvent.setup()
    render(
      <ContentPane
        blocks={[makeBlock({})]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        projectId={3}
        {...noop}
      />,
    )
    expect(screen.queryByText(/Ricomporre le parole spezzate/)).toBeNull()
    await user.click(screen.getByText('Opzioni'))
    expect(screen.queryByRole('button', { name: 'Regole' })).toBeNull()

    await user.click(
      screen.getByRole('button', { name: 'Mostra o nascondi le regole del progetto' }),
    )
    expect(await screen.findByText(/Ricomporre le parole spezzate/)).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: /Regole di trascrizione/ })).toBeNull()
  })

  it('while the model writes: live state, live text and cursor', () => {
    render(
      <ContentPane
        blocks={[]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={{
          engine: 'MonkeyOCRv2',
          startedAt: Date.now(),
          blocks: 2,
          last: 'Table',
          output: { phase: 'end2end', text: 'Prima riga della pagina' },
        }}
        {...noop}
      />,
    )
    const stream = screen.getByRole('region', { name: 'Output del modello' })
    expect(stream).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByText('Prima riga della pagina')).toBeTruthy()
    expect(screen.getByText(/2 blocchi proposti/)).toBeTruthy()
  })

  it('the Markdown table uses the declared header, not the first row at random', () => {
    render(
      <ContentPane
        blocks={[]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={{
          engine: 'Unlimited-OCR-2',
          startedAt: Date.now(),
          blocks: 0,
          last: null,
          output: { phase: 'table', text: '| Vessel | Tons |\n|---|---|\n| Aagtekerk | 1.240 |' },
        }}
        {...noop}
      />,
    )
    expect(screen.getByRole('columnheader', { name: 'Vessel' })).toBeTruthy()
    // The numeric column is aligned to the right: it is a measuring surface.
    expect(screen.getByText('1.240')).toHaveAttribute('data-num', 'true')
  })

  it('OTSL: no guessed header — the first row is already data', () => {
    render(
      <ContentPane
        blocks={[]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={{
          engine: 'MinerU2.5',
          startedAt: Date.now(),
          blocks: 0,
          last: null,
          output: {
            phase: 'table',
            text: '<fcel>A. C. Bedford<fcel>Am<nl><fcel>Aagtekerk<fcel>Du',
          },
        }}
        {...noop}
      />,
    )
    expect(screen.queryAllByRole('columnheader')).toHaveLength(0)
    expect(screen.getByText('A. C. Bedford')).toBeTruthy()
  })

  it('when the stream is over it stays closed: the raw text opens on request', async () => {
    const user = userEvent.setup()
    render(
      <ContentPane
        blocks={[]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        liveOutput={{ phase: 'completed', text: 'Titolo riconosciuto' }}
        {...noop}
      />,
    )
    const stream = screen.getByRole('region', { name: 'Output del modello' })
    expect(stream).toHaveAttribute('aria-busy', 'false')
    // Closed by default: the parsing is already below, the raw text does not take up the rail.
    expect(screen.queryByText('Titolo riconosciuto')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Apri l’output del modello' }))
    expect(screen.getByText('Titolo riconosciuto')).toBeTruthy()
  })

  it('a prefill draft can change class from the panel', async () => {
    const user = userEvent.setup()
    const onDraftLabel = vi.fn()
    const labels: LabelDef[] = [
      {
        name: 'Page-header',
        color: '#45594f',
        short: 'PGH',
        prompt_kind: 'text',
        prompt: 't',
        origin: 'public',
        builtin: true,
        aliases: [],
        known_models: [],
      },
      {
        name: 'Issue-date',
        color: '#6b4f1d',
        short: 'DAT',
        prompt_kind: 'text',
        prompt: 't',
        origin: 'custom',
        builtin: true,
        aliases: [],
        known_models: [],
      },
    ]
    const drafts: PrefillDraft[] = [
      { serverId: 42, label: 'Page-header', content: '[NOV.21925]', confirmed: false, grid: null },
    ]
    render(
      <ContentPane
        blocks={[]}
        drafts={drafts}
        labels={labels}
        selectedId={null}
        working={null}
        {...noop}
        onDraftLabel={onDraftLabel}
      />,
    )
    // The draft carries the class menu, like a confirmed block.
    await user.click(screen.getByRole('option', { name: 'Data dell’uscita' }))
    expect(onDraftLabel).toHaveBeenCalledWith(42, 'Issue-date')
  })

  it('shows the sticky draft review bar, selects drafts on focus/click, and confirms+advances on Alt+Enter', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onDraftConfirmed = vi.fn()
    const onConfirmAllDrafts = vi.fn()
    const drafts: PrefillDraft[] = [
      {
        serverId: 101,
        label: 'Header',
        content: 'REGISTRO 1842',
        confirmed: false,
        points: [
          [10, 10],
          [200, 40],
        ],
      },
      {
        serverId: 102,
        label: 'Text',
        content: 'Partita 100',
        confirmed: false,
        points: [
          [10, 50],
          [200, 80],
        ],
      },
    ]
    render(
      <ContentPane
        blocks={[]}
        drafts={drafts}
        labels={[]}
        selectedId="draft-101"
        working={null}
        {...noop}
        onSelect={onSelect}
        onDraftConfirmed={onDraftConfirmed}
        onConfirmAllDrafts={onConfirmAllDrafts}
      />,
    )

    // Sticky draft bar shows pending count, hint, and working Confirm all drafts button
    const bar = screen.getByTestId('draft-review-bar')
    expect(bar).toHaveTextContent('2 bozze in attesa')
    expect(bar).toHaveTextContent('Alt+Invio conferma e passa alla successiva')
    await user.click(screen.getByRole('button', { name: 'Conferma tutte le bozze' }))
    expect(onConfirmAllDrafts).toHaveBeenCalledTimes(1)

    // Focusing a pending draft textarea selects that draft row
    const firstTextarea = screen.getByDisplayValue('REGISTRO 1842')
    const secondTextarea = screen.getByDisplayValue('Partita 100')
    await user.click(firstTextarea)
    expect(onSelect).toHaveBeenCalledWith('draft-101')

    // Pressing Alt+Enter confirms the active draft and focuses/selects the next pending draft
    await user.keyboard('{Alt>}{Enter}{/Alt}')
    expect(onDraftConfirmed).toHaveBeenCalledWith(101, true)
    expect(onSelect).toHaveBeenCalledWith('draft-102')
    expect(document.activeElement).toBe(secondTextarea)
  })
})

describe('ContentPane in model comparison', () => {
  it('heads the rows with the summary, puts each verdict in its row and the rest below', () => {
    const draft: PrefillDraft = {
      serverId: 21,
      label: 'Text',
      content: 'Fonte',
      confirmed: false,
      grid: null,
    }
    render(
      <ContentPane
        blocks={[makeBlock({ id: 'b1', content: 'Arrivi', confirmed: true })]}
        drafts={[draft]}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
        consensus={{
          summary: <p>summary</p>,
          row: (rowId) =>
            rowId === 'b1'
              ? { chip: <span>chip-b1</span>, detail: <div>detail-b1</div> }
              : rowId === 'draft-21'
                ? { chip: <span>chip-draft</span>, detail: null }
                : null,
          footer: <p>only in the models</p>,
        }}
      />,
    )
    expect(screen.getByText('summary')).toBeInTheDocument()
    // A verified block with an open detail is not folded away into one line.
    expect(screen.getByText('detail-b1')).toBeInTheDocument()
    expect(screen.getByText('chip-b1')).toBeInTheDocument()
    expect(screen.getByText('chip-draft')).toBeInTheDocument()
    expect(screen.getByText('only in the models')).toBeInTheDocument()
  })
})

describe('ContentPane source badge', () => {
  it('names the model a draft came from, and keeps OCR for the OCR engine', () => {
    const drafts: PrefillDraft[] = [
      {
        serverId: 31,
        label: 'Text',
        content: 'Arrivi',
        confirmed: false,
        grid: null,
        source: 'model:ocria-1:official',
      },
      {
        serverId: 32,
        label: 'Text',
        content: 'Fonte',
        confirmed: false,
        grid: null,
        source: 'ocr:rapidocr',
      },
    ]
    render(
      <ContentPane
        blocks={[]}
        drafts={drafts}
        labels={[]}
        selectedId={null}
        working={null}
        {...noop}
        sourceLabel={(source) =>
          source.startsWith('model:ocria-1') ? 'OCRia-1 (LlamaIndex)' : 'OCR'
        }
      />,
    )
    expect(screen.getByText('OCRia-1 (LlamaIndex)')).toBeInTheDocument()
    expect(screen.getByText('OCR')).toBeInTheDocument()
  })

  it('clicking the closed row of a verified block selects it and opens the inline rules without adding regions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({ conventions: [{ id: 'soft_hyphen', label: 'x', checked: true }] }),
      }),
    )
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <ContentPane
        blocks={[makeBlock({ id: 'b1', confirmed: true, content: 'Prima riga' })]}
        drafts={[]}
        labels={[]}
        selectedId={null}
        working={null}
        projectId={3}
        {...noop}
        onSelect={onSelect}
      />,
    )
    await user.click(screen.getByRole('button', { name: /Testo Prima riga/ }))
    expect(onSelect).toHaveBeenCalledWith('b1')

    await user.click(
      screen.getByRole('button', { name: 'Mostra o nascondi le regole del progetto' }),
    )
    expect(await screen.findByText(/Ricomporre le parole spezzate/)).toBeTruthy()
    expect(screen.getAllByRole('region')).toHaveLength(1)
  })

  it('adjusts transcription textarea font size for confirmed and draft blocks with A-/A+ and clamps bounds', async () => {
    localStorage.clear()
    const user = userEvent.setup()
    const draft: PrefillDraft = {
      serverId: 99,
      label: 'Text',
      content: 'Bozza',
      confirmed: false,
      source: 'rapidocr',
    }
    render(
      <ContentPane
        blocks={[makeBlock({ id: 'b1', content: 'Testo confermato' })]}
        drafts={[draft]}
        labels={[]}
        selectedId="b1"
        working={null}
        {...noop}
      />,
    )

    const confirmedTextarea = screen.getByRole('textbox', {
      name: /Trascrizione del blocco/,
    }) as HTMLTextAreaElement
    const draftTextarea = screen.getByRole('textbox', {
      name: /Bozza .* da verificare/,
    }) as HTMLTextAreaElement
    const inc = screen.getByRole('button', { name: 'Aumenta dimensione testo' })
    const dec = screen.getByRole('button', { name: 'Riduci dimensione testo' })

    expect(screen.getByTestId('font-size-value')).toHaveTextContent('12px')
    expect(confirmedTextarea.style.fontSize).toBe('12px')
    expect(draftTextarea.style.fontSize).toBe('12px')

    await user.click(inc)
    await user.click(inc)
    expect(screen.getByTestId('font-size-value')).toHaveTextContent('14px')
    expect(confirmedTextarea.style.fontSize).toBe('14px')
    expect(draftTextarea.style.fontSize).toBe('14px')

    // Decrease down to minimum (11px) and verify clamping
    await user.click(dec)
    await user.click(dec)
    await user.click(dec)
    expect(screen.getByTestId('font-size-value')).toHaveTextContent('11px')
    expect(dec).toBeDisabled()
    expect(confirmedTextarea.style.fontSize).toBe('11px')
    localStorage.clear()
  })

  it('switches text direction via header Auto/LTR/RTL toggle and propagates dir to blocks, drafts, and collapsed previews', async () => {
    localStorage.clear()
    const user = userEvent.setup()
    const draft: PrefillDraft = {
      serverId: 101,
      label: 'Text',
      content: 'في بيان حسابات',
      confirmed: false,
      source: 'rapidocr',
    }
    const { container } = render(
      <ContentPane
        blocks={[
          makeBlock({ id: 'b1', content: 'سعادة أفندم', confirmed: false }),
          makeBlock({ id: 'b2', content: 'وبعد المراجعة', confirmed: true }),
        ]}
        drafts={[draft]}
        labels={[]}
        selectedId="b1"
        working={null}
        {...noop}
      />,
    )

    const confirmedTextarea = screen.getByRole('textbox', {
      name: /Trascrizione del blocco/,
    }) as HTMLTextAreaElement
    const draftTextarea = screen.getByRole('textbox', {
      name: /Bozza .* da verificare/,
    }) as HTMLTextAreaElement
    const collapsedPreview = screen.getByText('وبعد المراجعة')

    expect(confirmedTextarea).toHaveAttribute('dir', 'auto')
    expect(draftTextarea).toHaveAttribute('dir', 'auto')
    expect(collapsedPreview).toHaveAttribute('dir', 'auto')

    await user.click(screen.getByRole('button', { name: 'RTL' }))

    expect(confirmedTextarea).toHaveAttribute('dir', 'rtl')
    expect(draftTextarea).toHaveAttribute('dir', 'rtl')
    expect(collapsedPreview).toHaveAttribute('dir', 'rtl')
    const backdrop = container.querySelector('div[aria-hidden="true"]')
    expect(backdrop).toHaveAttribute('dir', 'rtl')

    await user.click(screen.getByRole('button', { name: 'LTR' }))
    expect(confirmedTextarea).toHaveAttribute('dir', 'ltr')
    expect(draftTextarea).toHaveAttribute('dir', 'ltr')
    expect(collapsedPreview).toHaveAttribute('dir', 'ltr')
    localStorage.clear()
  })

  it.each<[Locale, string, string]>([
    ['it', 'Riduci dimensione testo', 'Aumenta dimensione testo'],
    ['en', 'Decrease text size', 'Increase text size'],
    ['fr', 'Réduire la taille du texte', 'Augmenter la taille du texte'],
  ])(
    'renders decorative SVG icons with no visible text and localized accessible names for %s locale',
    (locale, expectedDecrease, expectedIncrease) => {
      setLocale(locale)
      try {
        render(
          <ContentPane
            blocks={[makeBlock({ id: 'b1', content: 'Testo' })]}
            drafts={[]}
            labels={[]}
            selectedId="b1"
            working={null}
            {...noop}
          />,
        )

        const dec = screen.getByRole('button', { name: expectedDecrease })
        const inc = screen.getByRole('button', { name: expectedIncrease })

        for (const button of [dec, inc]) {
          const svg = button.querySelector('svg[aria-hidden="true"][focusable="false"]')
          expect(svg).not.toBeNull()
          expect(button.textContent?.trim()).toBe('')
        }
      } finally {
        setLocale('it')
      }
    },
  )

  it.each<[Locale, string, string]>([
    ['it', 'Su', 'Giù'],
    ['en', 'Up', 'Down'],
    ['fr', 'Haut', 'Bas'],
  ])(
    'includes visible reading-order button text in aria-label for %s locale (WCAG 2.5.3)',
    (locale, expectedUp, expectedDown) => {
      setLocale(locale)
      try {
        render(
          <ContentPane
            blocks={[
              makeBlock({ id: 'b1', serverId: 11, orderIdx: 0, label: 'Title' }),
              makeBlock({ id: 'b2', serverId: 12, orderIdx: 1, label: 'Text' }),
              makeBlock({ id: 'b3', serverId: 13, orderIdx: 2, label: 'Text' }),
            ]}
            drafts={[]}
            labels={[]}
            selectedId={null}
            working={null}
            onMove={vi.fn()}
            {...noop}
          />,
        )

        const upButtons = screen
          .getAllByRole('button')
          .filter((btn) => btn.textContent?.trim() === expectedUp)
        const downButtons = screen
          .getAllByRole('button')
          .filter((btn) => btn.textContent?.trim() === expectedDown)

        expect(upButtons.length).toBeGreaterThan(0)
        expect(downButtons.length).toBeGreaterThan(0)

        for (const btn of upButtons) {
          const ariaLabel = btn.getAttribute('aria-label') ?? ''
          expect(ariaLabel.toLocaleLowerCase(locale)).toContain(
            expectedUp.toLocaleLowerCase(locale),
          )
        }
        for (const btn of downButtons) {
          const ariaLabel = btn.getAttribute('aria-label') ?? ''
          expect(ariaLabel.toLocaleLowerCase(locale)).toContain(
            expectedDown.toLocaleLowerCase(locale),
          )
        }
      } finally {
        setLocale('it')
      }
    },
  )
})

it('names a fine-tuned checkpoint by its run, not by its path on the server', () => {
  expect(
    defaultSourceName(
      'model:/srv/projects/4/runs/run_17/checkpoints/checkpoint-315-merged:official',
    ),
  ).toBe('run_17')
  expect(defaultSourceName('model:gemini-4-argon:end2end')).toBe('gemini-4-argon')
  expect(defaultSourceName('rapidocr:0.99')).toBe('OCR')
})
