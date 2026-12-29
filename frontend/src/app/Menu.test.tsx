// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Link, MemoryRouter } from 'react-router'
import { Menu } from './ui'

afterEach(() => {
  cleanup()
})

describe('Menu', () => {
  it('exposes aria-expanded, navigates .menu-item links and buttons with arrows/Home/End, and returns focus on Escape', () => {
    const onRun = vi.fn()
    render(
      <MemoryRouter>
        <Menu label="Actions" ariaLabel="Project actions">
          <div className="px-2 py-1 text-[11px]">Section header</div>
          <Link to="/one" className="menu-item">
            First link
          </Link>
          <button type="button" className="menu-item" disabled>
            Disabled action
          </button>
          <button type="button" className="menu-item" onClick={onRun}>
            Second action
          </button>
          <Link to="/three" className="menu-item">
            Third link
          </Link>
        </Menu>
      </MemoryRouter>,
    )

    const summary = screen.getByLabelText('Project actions')
    const details = summary.closest('details')!
    expect(summary).toHaveAttribute('aria-expanded', 'false')

    // ArrowDown opens and focuses the first interactive .menu-item without activating it.
    fireEvent.keyDown(summary, { key: 'ArrowDown' })
    expect(details.open).toBe(true)
    expect(summary).toHaveAttribute('aria-expanded', 'true')
    const first = screen.getByRole('link', { name: 'First link' })
    const second = screen.getByRole('button', { name: 'Second action' })
    const third = screen.getByRole('link', { name: 'Third link' })
    expect(first).toHaveFocus()
    expect(onRun).not.toHaveBeenCalled()

    // ArrowDown skips the disabled button and moves to Second action.
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(second).toHaveFocus()
    expect(onRun).not.toHaveBeenCalled()

    // End moves to the last item; Home moves back to the first.
    fireEvent.keyDown(second, { key: 'End' })
    expect(third).toHaveFocus()
    fireEvent.keyDown(third, { key: 'Home' })
    expect(first).toHaveFocus()

    // ArrowUp stays at first (clamped), ArrowDown -> second, Escape closes and returns focus to summary.
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(second).toHaveFocus()
    fireEvent.keyDown(second, { key: 'Escape' })
    expect(details.open).toBe(false)
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    expect(summary).toHaveFocus()
    expect(onRun).not.toHaveBeenCalled()

    // Reopen with ArrowUp focuses last item, then clicking Second action triggers it and closes.
    fireEvent.keyDown(summary, { key: 'ArrowUp' })
    expect(details.open).toBe(true)
    expect(screen.getByRole('link', { name: 'Third link' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Second action' }))
    expect(onRun).toHaveBeenCalledTimes(1)
    expect(details.open).toBe(false)
  })

  it('portals the open popup to document.body at z-[60], runs item clicks without premature outside dismissal, and closes on outside click', () => {
    const onRename = vi.fn()
    render(
      <div>
        <div className="overflow-hidden">
          <Menu label="⋯" ariaLabel="Collection actions">
            <button type="button" className="menu-item" onClick={onRename}>
              Rename
            </button>
          </Menu>
        </div>
        <button type="button">Outside</button>
      </div>,
    )
    const summary = screen.getByLabelText('Collection actions')
    const details = summary.closest('details')!

    fireEvent.keyDown(summary, { key: 'ArrowDown' })
    expect(details.open).toBe(true)
    expect(summary).toHaveAttribute('aria-expanded', 'true')

    const renameBtn = screen.getByRole('button', { name: 'Rename' })
    const panel = renameBtn.parentElement!
    expect(panel.parentElement).toBe(document.body)
    expect(panel.className).toContain('fixed')
    expect(panel.className).toContain('z-[60]')

    // Full pointer sequence inside the portaled panel must invoke the item handler and close.
    fireEvent.pointerDown(renameBtn, { button: 0 })
    fireEvent.pointerUp(renameBtn, { button: 0 })
    fireEvent.click(renameBtn, { button: 0 })
    expect(onRename).toHaveBeenCalledTimes(1)
    expect(details.open).toBe(false)

    // Reopen and click outside to dismiss.
    fireEvent.keyDown(summary, { key: 'ArrowDown' })
    expect(details.open).toBe(true)
    const outside = screen.getByRole('button', { name: 'Outside' })
    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.pointerUp(outside, { button: 0 })
    fireEvent.click(outside, { button: 0 })
    expect(details.open).toBe(false)
    expect(summary).toHaveAttribute('aria-expanded', 'false')
  })

  it('honors align, clamps horizontally inside viewport margins, flips upward near the bottom, and repositions on scroll and resize', () => {
    const originalWidth = window.innerWidth
    const originalHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1024 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 768 })

    let triggerRect = {
      left: 20,
      right: 52,
      top: 720,
      bottom: 748,
      width: 32,
      height: 28,
      x: 20,
      y: 720,
      toJSON: () => ({}),
    }

    try {
      const { rerender } = render(
        <Menu label="⋯" ariaLabel="Row actions" align="right">
          <button type="button" className="menu-item">
            Rename
          </button>
        </Menu>,
      )
      const summary = screen.getByLabelText('Row actions')
      vi.spyOn(summary, 'getBoundingClientRect').mockImplementation(() => triggerRect as DOMRect)

      fireEvent.keyDown(summary, { key: 'ArrowDown' })
      const panel = screen.getByRole('button', { name: 'Rename' }).parentElement!

      // Near left edge with align="right": desiredLeft (52 - 176 = -124) clamps to margin 8px.
      expect(panel.style.left).toBe('8px')
      // Near bottom edge (spaceBelow = 12 < 184, spaceAbove = 712): flips upward using bottom.
      expect(panel.style.bottom).toBe('52px')
      expect(panel.style.top).toBe('')

      // Simulate scroll moving trigger near the top and right edge.
      triggerRect = {
        ...triggerRect,
        left: 960,
        right: 992,
        top: 60,
        bottom: 88,
      }
      fireEvent.scroll(window)
      // align="right": 992 - 176 = 816px (inside maxLeft = 1024 - 176 - 8 = 840).
      expect(panel.style.left).toBe('816px')
      expect(panel.style.top).toBe('92px')
      expect(panel.style.bottom).toBe('')

      // Switch to align="left" near right edge and resize narrower to test right clamping.
      rerender(
        <Menu label="⋯" ariaLabel="Row actions" align="left">
          <button type="button" className="menu-item">
            Rename
          </button>
        </Menu>,
      )
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: 800,
      })
      fireEvent(window, new Event('resize'))
      // maxLeft = 800 - 176 - 8 = 616px.
      expect(panel.style.left).toBe('616px')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: originalWidth,
      })
      Object.defineProperty(window, 'innerHeight', {
        configurable: true,
        writable: true,
        value: originalHeight,
      })
    }
  })

  it('Escape while open stops propagation to parent listeners and returns focus to summary even from non-focusable menu content', () => {
    const onParentEscape = vi.fn()
    render(
      <div
        onKeyDown={(e) => {
          if (e.key === 'Escape') onParentEscape()
        }}
      >
        <Menu label="More" ariaLabel="More actions">
          <div>Static label</div>
          <button type="button" className="menu-item">
            Item
          </button>
        </Menu>
      </div>,
    )
    const summary = screen.getByLabelText('More actions')
    const details = summary.closest('details')!
    details.open = true
    summary.blur()
    expect(document.activeElement).toBe(document.body)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(details.open).toBe(false)
    expect(summary).toHaveFocus()
    expect(onParentEscape).not.toHaveBeenCalled()
  })
})
