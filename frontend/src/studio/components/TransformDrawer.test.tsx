// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../../i18n'
import TransformDrawer, { type TransformDrawerProps } from './TransformDrawer'

beforeEach(() => {
  setLocale('en')
})

afterEach(() => {
  cleanup()
})

function baseProps(over: Partial<TransformDrawerProps> = {}): TransformDrawerProps {
  return {
    pageLabel: 'p01.jpg',
    state: null,
    engine: 'deskew',
    onEngine: vi.fn(),
    corners: [],
    onCorners: vi.fn(),
    meshGrid: [],
    onMeshGrid: vi.fn(),
    onResetPoints: vi.fn(),
    busy: null,
    error: null,
    onDismissError: vi.fn(),
    previewRev: 1,
    onGenerate: vi.fn(),
    onAccept: vi.fn(),
    onReject: vi.fn(),
    onRotate: vi.fn(),
    onReset: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
}

describe('TransformDrawer', () => {
  it('moves focus inside, traps Tab, marks background inert, and restores trigger focus on Escape', () => {
    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <main>
            <button type="button" onClick={() => setOpen(true)}>
              Preprocess
            </button>
          </main>
          {open && <TransformDrawer {...baseProps({ onClose: () => setOpen(false) })} />}
        </>
      )
    }

    const { container } = render(<Host />)
    const trigger = screen.getByRole('button', { name: 'Preprocess' })
    trigger.focus()
    fireEvent.click(trigger)

    const drawer = screen.getByRole('dialog', {
      name: 'Page rectification — proposal and comparison',
    })
    expect(drawer).toHaveAttribute('aria-modal', 'true')
    expect(container).toHaveAttribute('inert')

    // Focus moves to the first content control, skipping the header close button.
    const closeBtn = within(drawer).getByRole('button', { name: 'Close' })
    expect(drawer.contains(document.activeElement)).toBe(true)
    expect(closeBtn).not.toHaveFocus()

    // Shift+Tab from the first focusable control (close button) wraps to the last enabled button.
    closeBtn.focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(drawer.contains(document.activeElement)).toBe(true)
    expect(closeBtn).not.toHaveFocus()

    // Escape closes the drawer, clears inert, and returns focus to trigger.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(container).not.toHaveAttribute('inert')
    expect(trigger).toHaveFocus()
  })

  it('preserves busy-state Escape guard and keeps focus inside when all controls are disabled', () => {
    const onClose = vi.fn()
    const { container } = render(
      <>
        <main>
          <button type="button">Background</button>
        </main>
        <TransformDrawer {...baseProps({ busy: 'loading', onClose })} />
      </>,
    )

    const drawer = screen.getByRole('dialog', {
      name: 'Page rectification — proposal and comparison',
    })
    expect(container).toHaveAttribute('inert')
    expect(drawer).toHaveFocus()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(
      screen.getByRole('dialog', { name: 'Page rectification — proposal and comparison' }),
    ).toBeInTheDocument()
  })
})
