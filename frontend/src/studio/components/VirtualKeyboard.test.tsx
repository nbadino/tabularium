// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { useEffect, useRef, useState } from 'react'

const mockInsertText = vi.fn<(text: string) => boolean>()

vi.mock('./UniverSheet', () => ({
  default: ({
    grid,
    onGridChange,
    onControllerChange,
  }: {
    grid: {
      rows: number
      cols: number
      cells: {
        r: number
        c: number
        rowspan: number
        colspan: number
        text: string
        verified?: boolean
      }[]
      header_rows: number
      phantom_cols: number[]
    }
    onGridChange?: (next: typeof grid) => void
    onControllerChange?: (
      ctrl: {
        applyGrid: (g: typeof grid) => boolean
        select: (r: number, c: number) => boolean
        isEditing: () => boolean
        commit: () => Promise<void>
        insertText: (text: string) => boolean
      } | null,
    ) => void
  }) => {
    const latestRef = useRef({ grid, onGridChange, onControllerChange })
    latestRef.current = { grid, onGridChange, onControllerChange }
    useEffect(() => {
      latestRef.current.onControllerChange?.({
        applyGrid: () => true,
        select: () => true,
        isEditing: () => false,
        commit: async () => {},
        insertText: (text: string) => {
          mockInsertText(text)
          const cur = latestRef.current.grid
          const cells = cur.cells.map((cell) =>
            cell.r === 0 && cell.c === 0
              ? { ...cell, text: `${cell.text}${text}`, verified: false }
              : cell,
          )
          latestRef.current.onGridChange?.({ ...cur, cells })
          return true
        },
      })
      return () => latestRef.current.onControllerChange?.(null)
    }, [])

    const a1 = grid.cells.find((c) => c.r === 0 && c.c === 0)?.text ?? ''
    return <div data-testid="mock-univer" data-a1={a1} />
  },
}))

import { ConfirmProvider } from '../../app/confirm'
import { emptyGrid } from '../../lib/grid'
import { clearVirtualKeyboardCache, DEFAULT_PROJECT_KEYBOARD } from '../../lib/virtualKeyboard'
import type { DisplayBlock, PrefillDraft } from '../types'
import ContentPane from './ContentPane'
import { TableWorkspacePanel } from './TableWorkspacePanel'
import VirtualKeyboardDialog from './VirtualKeyboardDialog'
import VirtualKeyboardStrip from './VirtualKeyboardStrip'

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
    content: 'Porto di Genova',
    orderIdx: 1,
    confirmed: false,
    prefill: null,
    ...patch,
  }
}

function makeDraft(patch: Partial<PrefillDraft>): PrefillDraft {
  return {
    serverId: 22,
    label: 'Text',
    points: [
      [0, 0],
      [10, 10],
    ],
    content: 'Dazio 38',
    confirmed: false,
    source: 'ocr',
    ...patch,
  }
}

const noop = {
  onSelect: vi.fn(),
  onContent: vi.fn(),
  onLabel: vi.fn(),
  onConfirmed: vi.fn(),
  onDelete: vi.fn(),
  onSaveTable: vi.fn().mockResolvedValue(''),
  onDraftContent: vi.fn(),
  onDraftLabel: vi.fn(),
  onDraftGrid: vi.fn(),
  onSaveDraftGrid: vi.fn().mockResolvedValue(''),
  onDraftConfirmed: vi.fn(),
  onDraftReject: vi.fn(),
}

beforeEach(() => {
  clearVirtualKeyboardCache()
  mockInsertText.mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('VirtualKeyboard in ContentPane', () => {
  it('inserts clicked glyph at exact caret position in a confirmed block without losing focus', async () => {
    const user = userEvent.setup()

    function Harness() {
      const [content, setContent] = useState('Porto di Genova')
      return (
        <ContentPane
          blocks={[makeBlock({ content })]}
          drafts={[]}
          labels={[]}
          selectedId="b1"
          working={null}
          {...noop}
          onContent={(_id, next) => setContent(next)}
        />
      )
    }

    render(<Harness />)

    // Open keyboard strip
    const toggle = screen.getByRole('button', {
      name: /mostra o nascondi|toggle virtual|afficher ou masquer/i,
    })
    await user.click(toggle)
    expect(screen.getByTestId('virtual-keyboard-strip')).toBeInTheDocument()

    // Focus textarea and place caret between "Porto " and "di"
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    textarea.focus()
    textarea.setSelectionRange(6, 6)
    expect(document.activeElement).toBe(textarea)

    // Click 'ſ' key — mousedown preventDefault preserves focus
    const longS = screen.getByRole('button', { name: /ſ/ })
    const mouseDownEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    longS.dispatchEvent(mouseDownEvt)
    expect(mouseDownEvt.defaultPrevented).toBe(true)
    await user.click(longS)

    expect(textarea.value).toBe('Porto ſdi Genova')
    expect(document.activeElement).toBe(textarea)
  })

  it('inserts clicked glyph at caret inside a pending OCR draft and supports Alt shortcut', async () => {
    const user = userEvent.setup()

    function DraftHarness() {
      const [draftContent, setDraftContent] = useState('Dazio 38')
      return (
        <ContentPane
          blocks={[]}
          drafts={[makeDraft({ content: draftContent })]}
          labels={[]}
          selectedId={null}
          working={null}
          {...noop}
          onDraftContent={(_id, next) => setDraftContent(next)}
        />
      )
    }

    render(<DraftHarness />)
    await user.click(
      screen.getByRole('button', { name: /mostra o nascondi|toggle virtual|afficher ou masquer/i }),
    )

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    textarea.focus()
    textarea.setSelectionRange(6, 6)

    // Click '£' key
    await user.click(screen.getByRole('button', { name: /£/ }))
    expect(textarea.value).toBe('Dazio £38')

    // Trigger Alt+1 shortcut ('½') at end
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    fireEvent.keyDown(window, { altKey: true, code: 'Digit1', key: '1' })
    expect(textarea.value).toBe('Dazio £38½')
  })

  it('wires ARIA tab/tabpanel relationships, roving tabIndex, Arrow/Home/End navigation, and keeps focus on tab click', async () => {
    const user = userEvent.setup()

    function Harness() {
      const [content, setContent] = useState('Porto')
      return (
        <ContentPane
          blocks={[makeBlock({ content })]}
          drafts={[]}
          labels={[]}
          selectedId="b1"
          working={null}
          {...noop}
          onContent={(_id, next) => setContent(next)}
        />
      )
    }

    render(<Harness />)
    await user.click(
      screen.getByRole('button', { name: /mostra o nascondi|toggle virtual|afficher ou masquer/i }),
    )

    const strip = screen.getByTestId('virtual-keyboard-strip')
    const tablist = strip.querySelector('[role="tablist"]') as HTMLElement
    expect(tablist).toBeInTheDocument()
    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    expect(tabs.length).toBeGreaterThanOrEqual(3)

    // Roving tabIndex and aria-controls / aria-labelledby linkage
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(tabs[0]).toHaveAttribute('tabindex', '0')
    expect(tabs[1]).toHaveAttribute('tabindex', '-1')

    const initialPanel = screen.getByRole('tabpanel')
    expect(tabs[0].getAttribute('aria-controls')).toBe(initialPanel.id)
    expect(initialPanel.getAttribute('aria-labelledby')).toBe(tabs[0].id)

    // Mouse clicking a tab prevents default on mousedown and keeps focus in textarea
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    textarea.focus()
    const mouseDownEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    tabs[1].dispatchEvent(mouseDownEvt)
    expect(mouseDownEvt.defaultPrevented).toBe(true)
    await user.click(tabs[1])
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true')
    expect(document.activeElement).toBe(textarea)

    // Keyboard navigation with ArrowRight, End, Home, ArrowLeft
    tabs[1].focus()
    fireEvent.keyDown(tabs[1], { key: 'ArrowRight' })
    expect(tabs[2]).toHaveFocus()
    expect(tabs[2]).toHaveAttribute('aria-selected', 'true')
    expect(tabs[2]).toHaveAttribute('tabindex', '0')
    expect(tabs[1]).toHaveAttribute('tabindex', '-1')

    fireEvent.keyDown(tabs[2], { key: 'End' })
    const lastTab = tabs[tabs.length - 1]
    expect(lastTab).toHaveFocus()
    expect(lastTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(lastTab, { key: 'Home' })
    expect(tabs[0]).toHaveFocus()
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' })
    expect(lastTab).toHaveFocus()
    expect(lastTab).toHaveAttribute('aria-selected', 'true')
  })

  it('exposes Arabic, Hebrew, and Syriac preset tabs and inserts RTL glyphs without blurring', async () => {
    const user = userEvent.setup()

    function RtlHarness() {
      const [content, setContent] = useState('كتاب')
      return (
        <ContentPane
          blocks={[makeBlock({ content })]}
          drafts={[]}
          labels={[]}
          selectedId="b1"
          working={null}
          {...noop}
          onContent={(_id, next) => setContent(next)}
        />
      )
    }

    render(<RtlHarness />)

    await user.click(
      screen.getByRole('button', { name: /mostra o nascondi|toggle virtual|afficher ou masquer/i }),
    )

    // Verify all three RTL script tabs are present
    const arabicTab = screen.getByRole('tab', { name: /arabo|arabic|arabe/i })
    const hebrewTab = screen.getByRole('tab', { name: /ebraico|hebrew|hébreu/i })
    const syriacTab = screen.getByRole('tab', { name: /siriaco|syriac|syriaque/i })
    expect(arabicTab).toBeInTheDocument()
    expect(hebrewTab).toBeInTheDocument()
    expect(syriacTab).toBeInTheDocument()

    // Focus textarea and place caret at end
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    textarea.focus()
    textarea.setSelectionRange(contentLength('كتاب'), contentLength('كتاب'))
    expect(document.activeElement).toBe(textarea)

    // Switching to Arabic tab preserves focus (mousedown preventDefault)
    const tabDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    arabicTab.dispatchEvent(tabDown)
    expect(tabDown.defaultPrevented).toBe(true)
    await user.click(arabicTab)

    // Click Ottoman letter 'پ' and Arabic fatha combining mark
    const pehKey = screen.getByRole('button', { name: /پ/ })
    const keyDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    pehKey.dispatchEvent(keyDown)
    expect(keyDown.defaultPrevented).toBe(true)
    await user.click(pehKey)
    expect(textarea.value).toBe('كتابپ')
    expect(document.activeElement).toBe(textarea)

    // Switch to Hebrew tab and insert 'א'
    await user.click(hebrewTab)
    await user.click(screen.getByRole('button', { name: /א/ }))
    expect(textarea.value).toBe('كتابپא')
    expect(document.activeElement).toBe(textarea)

    // Switch to Syriac tab and insert 'ܐ'
    await user.click(syriacTab)
    await user.click(screen.getByRole('button', { name: /ܐ/ }))
    expect(textarea.value).toBe('كتابپאܐ')
    expect(document.activeElement).toBe(textarea)
  })

  it('hides shortcut badges with aria-hidden and exposes matching aria-keyshortcuts on glyph buttons', () => {
    render(
      <VirtualKeyboardStrip
        layout={{
          version: 1,
          groups: [
            {
              id: 'project_set',
              name: 'Project set',
              keys: [
                ...DEFAULT_PROJECT_KEYBOARD.groups[0].keys,
                { id: 'k-empty-shortcut', value: '¤', shortcut: '' },
              ],
            },
          ],
        }}
        onInsert={vi.fn()}
      />,
    )

    const expectedShortcuts: Array<[string, string]> = [
      ['ſ', 'Alt+S'],
      ['æ', 'Alt+A'],
      ['£', 'Alt+L'],
      ['½', 'Alt+1'],
    ]

    for (const [glyph, shortcut] of expectedShortcuts) {
      const btn = screen.getByRole('button', { name: new RegExp(glyph) })
      expect(btn).toHaveAttribute('aria-keyshortcuts', shortcut)
      const badge = btn.querySelector('span[aria-hidden="true"]')
      expect(badge).not.toBeNull()
      expect(badge).toHaveTextContent(shortcut)
    }

    const noShortcutBtn = screen.getByRole('button', { name: /œ/ })
    expect(noShortcutBtn).not.toHaveAttribute('aria-keyshortcuts')
    expect(noShortcutBtn.querySelector('span[aria-hidden="true"]')).toBeNull()

    const emptyShortcutBtn = screen.getByRole('button', { name: /¤/ })
    expect(emptyShortcutBtn).not.toHaveAttribute('aria-keyshortcuts')
    expect(emptyShortcutBtn.querySelector('span[aria-hidden="true"]')).toBeNull()
  })
})

function contentLength(s: string): number {
  return s.length
}

describe('VirtualKeyboard in TableWorkspacePanel', () => {
  it('inserts glyph into active cell via UniverController, marks grid dirty, and supports undo', async () => {
    const user = userEvent.setup()
    const grid = emptyGrid(2, 2)
    grid.cells = [
      { r: 0, c: 0, rowspan: 1, colspan: 1, text: '142 ', verified: false },
      { r: 0, c: 1, rowspan: 1, colspan: 1, text: '', verified: false },
      { r: 1, c: 0, rowspan: 1, colspan: 1, text: '', verified: false },
      { r: 1, c: 1, rowspan: 1, colspan: 1, text: '', verified: false },
    ]

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/table/checks')) {
        return new Response(JSON.stringify({ checks: [], passed: 0, failed: 0, suspects: [] }), {
          status: 200,
        })
      }
      if (url.includes('/table')) {
        return new Response(JSON.stringify({ grid }), { status: 200 })
      }
      if (url.includes('/table-headers')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url.includes('/virtual-keyboard')) {
        return new Response(JSON.stringify({ ...DEFAULT_PROJECT_KEYBOARD, is_default: true }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    render(
      <ConfirmProvider>
        <TableWorkspacePanel
          serverId={42}
          projectId={7}
          pageImageUrl={null}
          pageId={null}
          pageImageSize={null}
          onSaveTable={vi.fn().mockResolvedValue('')}
        />
      </ConfirmProvider>,
    )

    await waitFor(() => expect(screen.getByTestId('mock-univer')).toBeInTheDocument())
    expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-a1', '142 ')

    // Open virtual keyboard in Table Workspace toolbar
    await user.click(screen.getByRole('button', { name: /tastiera|keyboard|clavier/i }))
    expect(screen.getByTestId('virtual-keyboard-strip')).toBeInTheDocument()

    // Click '½' key -> calls UniverController.insertText -> updates cell A1
    await user.click(screen.getByRole('button', { name: /½/ }))
    expect(mockInsertText).toHaveBeenCalledWith('½')
    await waitFor(() =>
      expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-a1', '142 ½'),
    )

    // Undo button is now enabled and restores '142 '
    const undoBtn = screen.getByRole('button', { name: /annulla|undo/i })
    expect(undoBtn).not.toBeDisabled()
    await user.click(undoBtn)
    await waitFor(() =>
      expect(screen.getByTestId('mock-univer')).toHaveAttribute('data-a1', '142 '),
    )
  })
})

describe('VirtualKeyboardDialog', () => {
  it('supports adding keys, appending Unicode ranges, rejecting malformed JSON with ErrorNotice, and saving', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()

    render(
      <VirtualKeyboardDialog
        projectId={3}
        layout={DEFAULT_PROJECT_KEYBOARD}
        onSave={onSave}
        onClose={onClose}
      />,
    )

    // Reject malformed JSON with structured ErrorNotice
    const fileInput = screen.getByTestId('vk-import-input') as HTMLInputElement
    const badFile = new File(['{broken json'], 'bad.json', { type: 'application/json' })
    // jsdom File.text() polyfill safety
    Object.defineProperty(badFile, 'text', { value: async () => '{broken json' })
    fireEvent.change(fileInput, { target: { files: [badFile] } })
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())

    // Import valid JSON layout
    const validPayload = JSON.stringify({
      version: 1,
      groups: [
        {
          id: 'g-custom',
          name: 'Shipping 1848',
          keys: [{ id: 'k1', value: '₤', description: 'Lira', shortcut: 'Alt+L' }],
        },
      ],
    })
    const goodFile = new File([validPayload], 'good.json', { type: 'application/json' })
    Object.defineProperty(goodFile, 'text', { value: async () => validPayload })
    fireEvent.change(fileInput, { target: { files: [goodFile] } })
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())

    // Append Unicode range 00C0..00C2 (3 keys)
    const startInput = screen.getByLabelText(/inizio \(hex\)|start \(hex\)|début \(hex\)/i)
    const endInput = screen.getByLabelText(/fine \(hex\)|end \(hex\)|fin \(hex\)/i)
    await user.clear(startInput)
    await user.type(startInput, '00C0')
    await user.clear(endInput)
    await user.type(endInput, '00C2')
    await user.click(screen.getByRole('button', { name: /intervallo|range|plage/i }))

    // Save -> onSave receives 1 imported key + 3 range keys = 4 keys
    await user.click(screen.getByRole('button', { name: /salva|save|enregistrer/i }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    const saved = onSave.mock.calls[0][0]
    expect(saved.groups[0].name).toBe('Shipping 1848')
    expect(saved.groups[0].keys).toHaveLength(4)
    expect(saved.groups[0].keys.map((k: { value: string }) => k.value)).toEqual([
      '₤',
      'À',
      'Á',
      'Â',
    ])
  })

  it('allows appending Arabic, Hebrew, and Syriac built-in presets to a project keyboard group', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockResolvedValue(undefined)

    render(
      <VirtualKeyboardDialog
        projectId={3}
        layout={{ version: 1, groups: [{ id: 'rtl', name: 'RTL Set', keys: [] }] }}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    )

    const selectPreset = async (optionPattern: RegExp) => {
      const trigger = screen.getByRole('combobox', {
        name: /aggiungi preset storico|append historical preset/i,
      })
      await user.click(trigger)
      await user.click(screen.getByRole('option', { name: optionPattern }))
      await user.click(screen.getByRole('button', { name: /aggiungi preset$|append preset$/i }))
    }

    await selectPreset(/arabo|arabic|arabe/i)
    await selectPreset(/ebraico|hebrew|hébreu/i)
    await selectPreset(/siriaco|syriac|syriaque/i)

    await user.click(screen.getByRole('button', { name: /salva|save|enregistrer/i }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))

    const saved = onSave.mock.calls[0][0]
    const values = saved.groups[0].keys.map((item: { value: string }) => item.value)
    expect(values).toContain('پ')
    expect(values).toContain('\u064e')
    expect(values).toContain('א')
    expect(values).toContain('\u05b8')
    expect(values).toContain('ܐ')
    expect(values).toContain('܀')
  })

  it('exposes a labeled new-group input and toggles aria-pressed across group selection buttons', async () => {
    const user = userEvent.setup()

    render(
      <VirtualKeyboardDialog
        projectId={3}
        layout={DEFAULT_PROJECT_KEYBOARD}
        onSave={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
      />,
    )

    const initialGroupBtn = screen.getByRole('button', {
      name: /project set|set del progetto|jeu du projet/i,
    })
    expect(initialGroupBtn).toHaveAttribute('aria-pressed', 'true')

    const newGroupInput = screen.getByLabelText(/new group|nuovo gruppo|nouveau groupe/i)
    await user.type(newGroupInput, 'Shipping marks')
    await user.click(
      screen.getByRole('button', { name: /add group|aggiungi gruppo|ajouter un groupe/i }),
    )

    const newGroupBtn = screen.getByRole('button', { name: 'Shipping marks' })
    expect(newGroupBtn).toHaveAttribute('aria-pressed', 'true')
    expect(initialGroupBtn).toHaveAttribute('aria-pressed', 'false')

    await user.click(initialGroupBtn)
    expect(initialGroupBtn).toHaveAttribute('aria-pressed', 'true')
    expect(newGroupBtn).toHaveAttribute('aria-pressed', 'false')
  })

  it('closes immediately when clean and confirms before discarding dirty changes on Cancel, Escape, and backdrop', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    // Clean close via Cancel skips confirmation
    const { unmount } = render(
      <ConfirmProvider>
        <VirtualKeyboardDialog
          projectId={3}
          layout={DEFAULT_PROJECT_KEYBOARD}
          onSave={vi.fn().mockResolvedValue(undefined)}
          onClose={onClose}
        />
      </ConfirmProvider>,
    )

    await user.click(screen.getByRole('button', { name: /annulla|cancel|annuler/i }))
    expect(onClose).toHaveBeenCalledTimes(1)
    unmount()
    onClose.mockClear()

    // Dirty close guards Cancel, Escape, and backdrop click
    render(
      <ConfirmProvider>
        <VirtualKeyboardDialog
          projectId={3}
          layout={DEFAULT_PROJECT_KEYBOARD}
          onSave={vi.fn().mockResolvedValue(undefined)}
          onClose={onClose}
        />
      </ConfirmProvider>,
    )

    // Make draft dirty by renaming the group
    const renameInput = screen.getByLabelText(/nome del gruppo|group name|nom du groupe/i)
    await user.type(renameInput, ' v2')
    expect(
      screen.getByText(/modifiche non salvate|unsaved changes|modifications non enregistrées/i),
    ).toBeInTheDocument()

    // 1. Cancel opens confirmation; pressing Escape closes only the confirmation modal
    await user.click(screen.getByRole('button', { name: /^annulla$|^cancel$|^annuler$/i }))
    expect(
      screen.getByText(
        /scartare le modifiche|discard keyboard changes|abandonner les modifications/i,
      ),
    ).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() =>
      expect(
        screen.queryByText(
          /scartare le modifiche|discard keyboard changes|abandonner les modifications/i,
        ),
      ).not.toBeInTheDocument(),
    )
    expect(onClose).not.toHaveBeenCalled()
    expect(renameInput).toHaveValue('Project set v2')

    // 2. Escape on dirty keyboard dialog opens confirmation; clicking Keep editing keeps draft
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() =>
      expect(
        screen.getByText(
          /scartare le modifiche|discard keyboard changes|abandonner les modifications/i,
        ),
      ).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', {
        name: /continua a modificare|keep editing|continuer l’édition/i,
      }),
    )
    expect(onClose).not.toHaveBeenCalled()

    // 3. Clicking backdrop opens confirmation; confirming calls onClose
    const backdrop = document.querySelector('.modal-backdrop') as HTMLElement
    fireEvent.pointerDown(backdrop, { target: backdrop })
    fireEvent.click(backdrop)
    await waitFor(() =>
      expect(
        screen.getByText(
          /scartare le modifiche|discard keyboard changes|abandonner les modifications/i,
        ),
      ).toBeInTheDocument(),
    )
    await user.click(
      screen.getByRole('button', { name: /scarta modifiche|discard changes|abandonner$/i }),
    )
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('sets dir=rtl when appending an RTL preset to an empty group or new group, toggles direction, and shows read-only RTL badge', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockResolvedValue(undefined)

    const { unmount } = render(
      <ConfirmProvider>
        <VirtualKeyboardDialog
          projectId={3}
          layout={{ version: 1, groups: [{ id: 'empty-g', name: 'Arabic Paleography', keys: [] }] }}
          onSave={onSave}
          onClose={vi.fn()}
        />
      </ConfirmProvider>,
    )

    // Initially LTR is pressed
    const dirGroup = screen.getByRole('group', {
      name: /direzione del gruppo|group direction|direction du groupe/i,
    })
    const ltrBtn = dirGroup.querySelector('button:first-child') as HTMLButtonElement
    const rtlBtn = dirGroup.querySelector('button:last-child') as HTMLButtonElement
    expect(ltrBtn).toHaveAttribute('aria-pressed', 'true')
    expect(rtlBtn).toHaveAttribute('aria-pressed', 'false')

    // Append Arabic preset into empty group -> automatically sets dir to 'rtl'
    const trigger = screen.getByRole('combobox', {
      name: /aggiungi preset storico|append historical preset|ajouter un jeu historique/i,
    })
    await user.click(trigger)
    await user.click(screen.getByRole('option', { name: /arabo|arabic|arabe/i }))
    await user.click(
      screen.getByRole('button', { name: /aggiungi preset$|append preset$|ajouter le jeu$/i }),
    )

    expect(rtlBtn).toHaveAttribute('aria-pressed', 'true')
    expect(ltrBtn).toHaveAttribute('aria-pressed', 'false')

    // Toggle back to LTR and then RTL, save and verify persisted dir
    await user.click(ltrBtn)
    expect(ltrBtn).toHaveAttribute('aria-pressed', 'true')
    await user.click(rtlBtn)
    expect(rtlBtn).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: /salva|save|enregistrer/i }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave.mock.calls[0][0].groups[0].dir).toBe('rtl')
    unmount()

    // Read-only mode hides direction toggle and renders read-only RTL badge
    render(
      <ConfirmProvider>
        <VirtualKeyboardDialog
          projectId={3}
          canEdit={false}
          layout={{
            version: 1,
            groups: [
              {
                id: 'ro-ar',
                name: 'Syriac Diacritics',
                dir: 'rtl',
                keys: [{ id: 'k1', value: 'ܐ' }],
              },
            ],
          }}
          onSave={vi.fn().mockResolvedValue(undefined)}
          onClose={vi.fn()}
        />
      </ConfirmProvider>,
    )
    expect(
      screen.queryByRole('group', {
        name: /direzione del gruppo|group direction|direction du groupe/i,
      }),
    ).not.toBeInTheDocument()
    // Sidebar card + active group header both display the RTL badge
    expect(screen.getAllByText('RTL').length).toBeGreaterThanOrEqual(2)
  })
})

describe('VirtualKeyboardStrip custom RTL group rendering', () => {
  it('renders dir="rtl" on glyph grid for custom RTL groups in Studio (ContentPane) and Table Workspace', async () => {
    const user = userEvent.setup()
    const rtlLayout = {
      version: 1,
      is_default: false,
      updated_at: '2026-01-01T00:00:00Z',
      groups: [
        {
          id: 'custom-ar',
          name: 'Arabic Paleography',
          dir: 'rtl' as const,
          keys: [
            { id: 'k-alef', value: 'ا', description: 'Alef' },
            { id: 'k-beh', value: 'ب', description: 'Beh' },
          ],
        },
      ],
    }

    // Direct strip check
    const { unmount } = render(<VirtualKeyboardStrip layout={rtlLayout} onInsert={vi.fn()} />)
    const directBtn = screen.getByRole('button', { name: /ا/ })
    expect(directBtn.parentElement).toHaveAttribute('dir', 'rtl')
    unmount()

    // Studio ContentPane + TableWorkspacePanel via mocked API
    const grid = emptyGrid(2, 2)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/virtual-keyboard')) {
        return new Response(JSON.stringify(rtlLayout), { status: 200 })
      }
      if (url.includes('/table/checks')) {
        return new Response(JSON.stringify({ checks: [], passed: 0, failed: 0, suspects: [] }), {
          status: 200,
        })
      }
      if (url.includes('/table-headers')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url.includes('/table')) {
        return new Response(JSON.stringify({ grid }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    // Studio (ContentPane)
    const studioRender = render(
      <ConfirmProvider>
        <ContentPane
          projectId={99}
          blocks={[makeBlock({ content: 'كتاب' })]}
          drafts={[]}
          labels={[]}
          selectedId="b1"
          working={null}
          {...noop}
        />
      </ConfirmProvider>,
    )
    await user.click(
      screen.getByRole('button', {
        name: /mostra o nascondi la tastiera|toggle virtual keyboard|afficher ou masquer le clavier/i,
      }),
    )
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /ا/ }).parentElement).toHaveAttribute('dir', 'rtl'),
    )
    studioRender.unmount()

    // Table Workspace (TableWorkspacePanel)
    render(
      <ConfirmProvider>
        <TableWorkspacePanel
          serverId={42}
          projectId={99}
          pageImageUrl={null}
          pageId={null}
          pageImageSize={null}
          onSaveTable={vi.fn().mockResolvedValue('')}
        />
      </ConfirmProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('mock-univer')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: /tastiera|keyboard|clavier/i }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /ا/ }).parentElement).toHaveAttribute('dir', 'rtl'),
    )
  })
})
