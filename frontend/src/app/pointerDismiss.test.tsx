// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import DisplayControlsPopover from '../studio/components/DisplayControlsPopover'
import TaggedTextEditor from '../studio/components/TaggedTextEditor'
import { DISPLAY_DEFAULTS } from '../studio/useDisplaySettings'
import { CommandPalette } from './CommandPalette'
import {
  Drawer,
  InfoTip,
  Menu,
  Modal,
  Popover,
  Select,
  useBackdropDismiss,
  useOutsidePointerDismiss,
} from './ui'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async () => ({ items: [] })),
}))
vi.mock('./auth', () => ({
  useAuth: () => ({ user: { username: 'a', role: 'editor' }, logout: vi.fn() }),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** Simulate a complete primary pointer press-and-release click on `el`. */
function primaryClick(el: Element) {
  fireEvent.pointerDown(el, { button: 0 })
  fireEvent.mouseDown(el, { button: 0 })
  fireEvent.pointerUp(el, { button: 0 })
  fireEvent.mouseUp(el, { button: 0 })
  fireEvent.click(el, { button: 0 })
}

/**
 * Simulate pressing on `startEl`, dragging onto `endEl`, and releasing there.
 * `clickTarget` models the browser's nearest common ancestor receiving the `click` event.
 */
function dragPointer(startEl: Element, endEl: Element, clickTarget: Element = document.body) {
  fireEvent.pointerDown(startEl, { button: 0 })
  fireEvent.mouseDown(startEl, { button: 0 })
  fireEvent.pointerUp(endEl, { button: 0 })
  fireEvent.mouseUp(endEl, { button: 0 })
  fireEvent.click(clickTarget, { button: 0 })
}

describe('useBackdropDismiss', () => {
  function BackdropHarness({
    onClose,
    enabled = true,
  }: {
    onClose: () => void
    enabled?: boolean
  }) {
    const backdrop = useBackdropDismiss(onClose, enabled)
    return (
      <div data-testid="backdrop" {...backdrop}>
        <div data-testid="panel">
          <button type="button">Inside</button>
        </div>
      </div>
    )
  }

  it('does not close on pointerdown or mousedown and closes only on primary pointer release on backdrop', () => {
    const onClose = vi.fn()
    render(<BackdropHarness onClose={onClose} />)
    const backdrop = screen.getByTestId('backdrop')

    fireEvent.pointerDown(backdrop, { button: 0 })
    fireEvent.mouseDown(backdrop, { button: 0 })
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.pointerUp(backdrop, { button: 0 })
    fireEvent.click(backdrop, { button: 0 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('aborts dismissal when pressing on backdrop and releasing inside the panel', () => {
    const onClose = vi.fn()
    render(<BackdropHarness onClose={onClose} />)
    const backdrop = screen.getByTestId('backdrop')
    const panel = screen.getByTestId('panel')

    // Common ancestor of backdrop and panel is backdrop itself.
    dragPointer(backdrop, panel, backdrop)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('does not close when dragging from inside the panel onto the backdrop', () => {
    const onClose = vi.fn()
    render(<BackdropHarness onClose={onClose} />)
    const backdrop = screen.getByTestId('backdrop')
    const inside = screen.getByRole('button', { name: 'Inside' })

    dragPointer(inside, backdrop, backdrop)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('resets pending state on pointercancel and ignores non-primary buttons or disabled state', () => {
    const onClose = vi.fn()
    const { rerender } = render(<BackdropHarness onClose={onClose} />)
    const backdrop = screen.getByTestId('backdrop')

    // pointercancel cancels pending dismissal
    fireEvent.pointerDown(backdrop, { button: 0 })
    fireEvent.pointerCancel(backdrop)
    fireEvent.click(backdrop, { button: 0 })
    expect(onClose).not.toHaveBeenCalled()

    // Right-click (button 2) never dismisses
    fireEvent.pointerDown(backdrop, { button: 2 })
    fireEvent.pointerUp(backdrop, { button: 2 })
    fireEvent.click(backdrop, { button: 2 })
    expect(onClose).not.toHaveBeenCalled()

    // Disabled hook never dismisses
    rerender(<BackdropHarness onClose={onClose} enabled={false} />)
    primaryClick(backdrop)
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('useOutsidePointerDismiss', () => {
  function PopoverHarness({
    onDismiss,
    active = true,
  }: {
    onDismiss: () => void
    active?: boolean
  }) {
    const anchorRef = useRef<HTMLButtonElement>(null)
    const popoverRef = useRef<HTMLDivElement>(null)
    const [tick, setTick] = useState(0)
    useOutsidePointerDismiss([anchorRef, popoverRef], onDismiss, active)
    return (
      <div>
        <button ref={anchorRef} type="button" onClick={() => setTick((n) => n + 1)}>
          Trigger {tick}
        </button>
        <div ref={popoverRef} data-testid="popover">
          Popover body
        </div>
        <button type="button">Outside</button>
      </div>
    )
  }

  it('dismisses only on outside pointer release, aborts on drag-in, ignores drag-out and pointercancel', () => {
    const onDismiss = vi.fn()
    render(<PopoverHarness onDismiss={onDismiss} />)
    const outside = screen.getByRole('button', { name: 'Outside' })
    const popover = screen.getByTestId('popover')

    // Down outside does not dismiss
    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.mouseDown(outside, { button: 0 })
    expect(onDismiss).not.toHaveBeenCalled()

    // Drag-in to popover aborts dismissal even when click targets document.body
    fireEvent.pointerUp(popover, { button: 0 })
    fireEvent.click(document.body, { button: 0 })
    expect(onDismiss).not.toHaveBeenCalled()

    // Drag-out from popover to outside does not dismiss
    dragPointer(popover, outside, document.body)
    expect(onDismiss).not.toHaveBeenCalled()

    // pointercancel resets pending state
    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.pointerCancel(outside)
    fireEvent.click(outside, { button: 0 })
    expect(onDismiss).not.toHaveBeenCalled()

    // Right-click outside does not dismiss
    fireEvent.pointerDown(outside, { button: 2 })
    fireEvent.pointerUp(outside, { button: 2 })
    fireEvent.click(outside, { button: 2 })
    expect(onDismiss).not.toHaveBeenCalled()

    // Full primary click outside dismisses
    primaryClick(outside)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('keeps document listeners stable across re-renders with inline ref arrays and skips when inactive', () => {
    const addSpy = vi.spyOn(document, 'addEventListener')
    const onDismiss = vi.fn()
    const { rerender } = render(<PopoverHarness onDismiss={onDismiss} active={false} />)
    expect(addSpy.mock.calls.filter(([type]) => type === 'pointerdown')).toHaveLength(0)

    rerender(<PopoverHarness onDismiss={onDismiss} active={true} />)
    expect(addSpy.mock.calls.filter(([type]) => type === 'pointerdown')).toHaveLength(1)

    // Re-rendering with a new inline [anchorRef, popoverRef] array must not re-register listeners
    fireEvent.click(screen.getByRole('button', { name: /Trigger/ }))
    expect(addSpy.mock.calls.filter(([type]) => type === 'pointerdown')).toHaveLength(1)
  })
})

describe('Overlay and popover pointer cancellation (WCAG 2.2 SC 2.5.2)', () => {
  it('Modal stays open on backdrop down, drag-in, and drag-out, and closes on backdrop release', () => {
    const onClose = vi.fn()
    render(
      <Modal title="Dialog" onClose={onClose}>
        <button type="button">Action</button>
      </Modal>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Dialog' })
    const backdrop = dialog.parentElement!

    fireEvent.pointerDown(backdrop, { button: 0 })
    fireEvent.mouseDown(backdrop, { button: 0 })
    expect(onClose).not.toHaveBeenCalled()

    // Abort by dragging into the dialog panel
    fireEvent.pointerUp(dialog, { button: 0 })
    fireEvent.click(backdrop, { button: 0 })
    expect(onClose).not.toHaveBeenCalled()

    // Drag out from inside the dialog onto the backdrop
    dragPointer(screen.getByRole('button', { name: 'Action' }), backdrop, backdrop)
    expect(onClose).not.toHaveBeenCalled()

    // Normal primary click on backdrop closes
    primaryClick(backdrop)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Drawer stays open on backdrop down, drag-in, drag-out, pointercancel, right-click, or closeDisabled, and closes on backdrop release', () => {
    const onClose = vi.fn()
    const { rerender } = render(
      <Drawer title="Trash" onClose={onClose} closeOnBackdrop showBackdrop>
        <button type="button">Action</button>
      </Drawer>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Trash' })
    const portal = dialog.parentElement!
    const backdrop = dialog.previousElementSibling!

    // Down-event does not dismiss
    fireEvent.pointerDown(backdrop, { button: 0 })
    fireEvent.mouseDown(backdrop, { button: 0 })
    expect(onClose).not.toHaveBeenCalled()

    // Abort by dragging from backdrop into the drawer panel
    fireEvent.pointerUp(dialog, { button: 0 })
    fireEvent.mouseUp(dialog, { button: 0 })
    fireEvent.click(portal, { button: 0 })
    expect(onClose).not.toHaveBeenCalled()

    // Drag out from inside the drawer onto the backdrop
    dragPointer(screen.getByRole('button', { name: 'Action' }), backdrop, portal)
    expect(onClose).not.toHaveBeenCalled()

    // pointercancel cancels pending dismissal
    fireEvent.pointerDown(backdrop, { button: 0 })
    fireEvent.pointerCancel(backdrop)
    fireEvent.click(backdrop, { button: 0 })
    expect(onClose).not.toHaveBeenCalled()

    // Non-primary button (right-click) does not dismiss
    fireEvent.pointerDown(backdrop, { button: 2 })
    fireEvent.pointerUp(backdrop, { button: 2 })
    fireEvent.click(backdrop, { button: 2 })
    expect(onClose).not.toHaveBeenCalled()

    // closeDisabled becoming true before release blocks dismissal
    fireEvent.pointerDown(backdrop, { button: 0 })
    rerender(
      <Drawer title="Trash" onClose={onClose} closeOnBackdrop showBackdrop closeDisabled>
        <button type="button">Action</button>
      </Drawer>,
    )
    fireEvent.pointerUp(backdrop, { button: 0 })
    fireEvent.click(backdrop, { button: 0 })
    expect(onClose).not.toHaveBeenCalled()

    // closeDisabled stays guarded on full primary click
    primaryClick(backdrop)
    expect(onClose).not.toHaveBeenCalled()

    // closeOnBackdrop=false with visible backdrop blocks dismissal
    rerender(
      <Drawer title="Trash" onClose={onClose} closeOnBackdrop={false} showBackdrop>
        <button type="button">Action</button>
      </Drawer>,
    )
    primaryClick(backdrop)
    expect(onClose).not.toHaveBeenCalled()

    // Re-enable and verify normal primary click on backdrop closes
    rerender(
      <Drawer title="Trash" onClose={onClose} closeOnBackdrop showBackdrop>
        <button type="button">Action</button>
      </Drawer>,
    )
    primaryClick(backdrop)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('CommandPalette stays open on backdrop down, drag-in, and drag-out, and closes on backdrop release', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <CommandPalette />
      </MemoryRouter>,
    )
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    const dialog = screen.getByRole('dialog')
    const backdrop = dialog.parentElement!

    fireEvent.pointerDown(backdrop, { button: 0 })
    fireEvent.mouseDown(backdrop, { button: 0 })
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Abort by dragging into the dialog panel
    fireEvent.pointerUp(dialog, { button: 0 })
    fireEvent.click(backdrop, { button: 0 })
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Drag out from search input onto the backdrop
    dragPointer(screen.getByRole('combobox'), backdrop, backdrop)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Normal primary click on backdrop closes
    primaryClick(backdrop)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('Menu and Select stay open on outside down, drag-in, and drag-out, and close on outside release', async () => {
    render(
      <div>
        <Menu label="More" ariaLabel="More actions">
          <button type="button" className="menu-item">
            Item A
          </button>
        </Menu>
        <Select
          value="Text"
          ariaLabel="Class"
          options={[
            { value: 'Text', label: 'Text' },
            { value: 'Table', label: 'Table' },
          ]}
          onChange={() => {}}
        />
        <button type="button">Outside</button>
      </div>,
    )
    const outside = screen.getByRole('button', { name: 'Outside' })

    // Menu
    const summary = screen.getByLabelText('More actions')
    const menuDetails = summary.closest('details')!
    menuDetails.open = true

    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.mouseDown(outside, { button: 0 })
    expect(menuDetails.open).toBe(true)

    dragPointer(outside, summary, document.body)
    expect(menuDetails.open).toBe(true)

    dragPointer(screen.getByRole('button', { name: 'Item A' }), outside, document.body)
    expect(menuDetails.open).toBe(true)

    primaryClick(outside)
    expect(menuDetails.open).toBe(false)

    // Select (portaled listbox)
    const combo = screen.getByRole('combobox', { name: 'Class' })
    const selectDetails = combo.closest('details')!
    fireEvent.keyDown(combo, { key: 'ArrowDown' })
    await waitFor(() => expect(combo).toHaveAttribute('aria-expanded', 'true'))
    const listbox = screen.getByRole('listbox', { name: 'Class' })

    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.mouseDown(outside, { button: 0 })
    expect(selectDetails.open).toBe(true)

    dragPointer(outside, listbox, document.body)
    expect(selectDetails.open).toBe(true)

    dragPointer(listbox, outside, document.body)
    expect(selectDetails.open).toBe(true)

    primaryClick(outside)
    expect(selectDetails.open).toBe(false)
  })

  it('InfoTip stays open on outside down, drag-in, and drag-out, and closes on outside release', () => {
    render(
      <div>
        <InfoTip label="Help" tip="Explanation text." />
        <button type="button">Outside</button>
      </div>,
    )
    const outside = screen.getByRole('button', { name: 'Outside' })
    fireEvent.click(screen.getByRole('button', { name: 'Help' }))
    const tooltip = screen.getByRole('tooltip')

    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.mouseDown(outside, { button: 0 })
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    dragPointer(outside, tooltip, document.body)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    dragPointer(tooltip, outside, document.body)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    primaryClick(outside)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('DisplayControlsPopover stays open on outside down, slider drag-out, and drag-in, and closes on outside release', () => {
    render(
      <div>
        <DisplayControlsPopover settings={DISPLAY_DEFAULTS} onChange={vi.fn()} onReset={vi.fn()} />
        <button type="button">Outside</button>
      </div>,
    )
    const outside = screen.getByRole('button', { name: 'Outside' })
    fireEvent.click(screen.getByRole('button', { name: 'Visualizza' }))
    const dialog = screen.getByRole('dialog', { name: 'Visualizzazione' })
    const slider = screen.getByLabelText('Luminosità')

    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.mouseDown(outside, { button: 0 })
    expect(dialog).toBeInTheDocument()

    // Drag slider past popover edge and release outside
    dragPointer(slider, outside, document.body)
    expect(screen.getByRole('dialog', { name: 'Visualizzazione' })).toBeInTheDocument()

    // Press outside, drag back onto popover, release
    dragPointer(outside, dialog, document.body)
    expect(screen.getByRole('dialog', { name: 'Visualizzazione' })).toBeInTheDocument()

    // Full outside click dismisses
    primaryClick(outside)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('TaggedTextEditor stays open on outside down, text drag-out, and drag-in, and closes on outside release', async () => {
    render(
      <div>
        <TaggedTextEditor
          value="Anno Dni 1642"
          tags={[]}
          onChange={() => {}}
          ariaLabel="Transcription"
          onCreateTag={vi.fn().mockResolvedValue({})}
        />
        <button type="button">Outside</button>
      </div>,
    )
    const outside = screen.getByRole('button', { name: 'Outside' })
    const textarea = screen.getByRole('textbox', { name: 'Transcription' }) as HTMLTextAreaElement
    textarea.setSelectionRange(5, 8)
    fireEvent.select(textarea)

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toBeInTheDocument()

    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.mouseDown(outside, { button: 0 })
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Drag selection from textarea to outside
    dragPointer(textarea, outside, document.body)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Press outside, drag back onto popover, release
    dragPointer(outside, dialog, document.body)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Full outside click dismisses
    primaryClick(outside)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('stacked layers', () => {
  it('keeps the popover open when the click that closes a modal above it is released', () => {
    const onPopoverClose = vi.fn()
    function Host() {
      const [modal, setModal] = useState(true)
      const ref = useRef<HTMLDivElement>(null)
      return (
        <div ref={ref}>
          <Popover ariaLabel="Options" onClose={onPopoverClose} outsideClickRef={ref}>
            <button type="button">Option</button>
          </Popover>
          {modal && (
            <Modal title="Above" onClose={() => setModal(false)}>
              <button type="button" onClick={() => setModal(false)}>
                Done
              </button>
            </Modal>
          )}
        </div>
      )
    }
    render(<Host />)

    primaryClick(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog', { name: 'Above' })).toBeNull()
    expect(onPopoverClose).not.toHaveBeenCalled()

    primaryClick(document.body)
    expect(onPopoverClose).toHaveBeenCalledTimes(1)
  })
})
