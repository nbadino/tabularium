// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { LiveAnnouncer } from '../../app/LiveAnnouncer'
import { DeleteToast, RemoteChange } from './CanvasNotices'

describe('CanvasNotices', () => {
  afterEach(cleanup)

  it('announces DeleteToast via LiveAnnouncer without moving focus and dismisses via button or Escape', () => {
    const onUndo = vi.fn()
    const onDismiss = vi.fn()

    render(
      <LiveAnnouncer>
        <button type="button">active control</button>
        <DeleteToast label="Tabella" onUndo={onUndo} onDismiss={onDismiss} />
      </LiveAnnouncer>,
    )

    const active = screen.getByRole('button', { name: 'active control' })
    active.focus()

    const politeRegion = document.querySelector('[data-live-announcer="polite"]')
    expect(politeRegion).toHaveTextContent('Tabella')
    expect(document.activeElement).toBe(active)

    // Undo button works
    fireEvent.click(screen.getByRole('button', { name: /annulla|undo/i }))
    expect(onUndo).toHaveBeenCalledTimes(1)

    // Explicit dismiss button works
    fireEvent.click(screen.getByRole('button', { name: /chiudi|dismiss|fermer/i }))
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // Escape key dismisses
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalledTimes(2)
  })

  it('ignores Escape when defaultPrevented is already set (e.g. handled by a modal)', () => {
    const onDismiss = vi.fn()

    render(
      <LiveAnnouncer>
        <DeleteToast label="Tabella" onUndo={vi.fn()} onDismiss={onDismiss} />
      </LiveAnnouncer>,
    )

    const ev = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    ev.preventDefault()
    window.dispatchEvent(ev)
    expect(onDismiss).not.toHaveBeenCalled()
  })

  it('renders RemoteChange with role="status"', () => {
    render(<RemoteChange name="Alice" onLoad={vi.fn()} onDismiss={vi.fn()} />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Alice')
  })
})
