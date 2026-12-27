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
    expect(third).toHaveFocus()
    fireEvent.click(second)
    expect(onRun).toHaveBeenCalledTimes(1)
    expect(details.open).toBe(false)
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
