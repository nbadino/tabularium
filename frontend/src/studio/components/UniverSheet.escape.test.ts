// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachSheetEscapeHandlers } from './UniverSheet'

afterEach(() => {
  document.body.innerHTML = ''
})

describe('attachSheetEscapeHandlers', () => {
  it('Stage 1 (active edit): consumes Escape without blurring or calling onEscapeExit', () => {
    const parentKeyDown = vi.fn()
    const onEscapeExit = vi.fn()
    const hideContextMenu = vi.fn()

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.addEventListener('keydown', parentKeyDown)

    const container = document.createElement('div')
    const cellInput = document.createElement('input')
    container.appendChild(cellInput)
    dialog.appendChild(container)
    document.body.appendChild(dialog)

    const dispose = attachSheetEscapeHandlers(container, {
      isEditing: () => true,
      isContextMenuOpen: () => false,
      hideContextMenu,
      onEscapeExit,
    })

    cellInput.focus()
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    cellInput.dispatchEvent(ev)

    expect(ev.defaultPrevented).toBe(true)
    expect(parentKeyDown).not.toHaveBeenCalled()
    expect(onEscapeExit).not.toHaveBeenCalled()
    expect(hideContextMenu).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(cellInput)

    dispose()
  })

  it('Stage 1 (context menu): hides context menu and keeps focus in sheet', () => {
    const parentKeyDown = vi.fn()
    const onEscapeExit = vi.fn()
    const hideContextMenu = vi.fn()

    const dialog = document.createElement('div')
    dialog.addEventListener('keydown', parentKeyDown)
    const container = document.createElement('div')
    const host = document.createElement('button')
    container.appendChild(host)
    dialog.appendChild(container)
    document.body.appendChild(dialog)

    const dispose = attachSheetEscapeHandlers(container, {
      isEditing: () => false,
      isContextMenuOpen: () => true,
      hideContextMenu,
      onEscapeExit,
    })

    host.focus()
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    host.dispatchEvent(ev)

    expect(hideContextMenu).toHaveBeenCalledTimes(1)
    expect(ev.defaultPrevented).toBe(true)
    expect(parentKeyDown).not.toHaveBeenCalled()
    expect(onEscapeExit).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(host)

    dispose()
  })

  it('Stage 2 (no active edit or menu): blurs host, stops propagation, and moves focus to exit target', () => {
    const parentKeyDown = vi.fn()
    const toolbarButton = document.createElement('button')
    toolbarButton.textContent = 'Toolbar'
    const onEscapeExit = vi.fn(() => toolbarButton.focus())

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.addEventListener('keydown', parentKeyDown)
    dialog.appendChild(toolbarButton)

    const container = document.createElement('div')
    const host = document.createElement('button')
    container.appendChild(host)
    dialog.appendChild(container)
    document.body.appendChild(dialog)

    const dispose = attachSheetEscapeHandlers(container, {
      isEditing: () => false,
      isContextMenuOpen: () => false,
      hideContextMenu: vi.fn(),
      onEscapeExit,
    })

    host.focus()
    const firstEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    host.dispatchEvent(firstEscape)

    expect(firstEscape.defaultPrevented).toBe(true)
    expect(parentKeyDown).not.toHaveBeenCalled()
    expect(onEscapeExit).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(toolbarButton)

    // Pressing Escape again from outside the sheet bubbles to the enclosing dialog.
    const secondEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    toolbarButton.dispatchEvent(secondEscape)
    expect(parentKeyDown).toHaveBeenCalledTimes(1)

    dispose()
  })

  it('Stage 2 fallback: focuses enclosing modal close button when onEscapeExit is omitted', () => {
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const closeBtn = document.createElement('button')
    closeBtn.setAttribute('data-modal-close', 'true')
    dialog.appendChild(closeBtn)

    const container = document.createElement('div')
    const host = document.createElement('button')
    container.appendChild(host)
    dialog.appendChild(container)
    document.body.appendChild(dialog)

    const dispose = attachSheetEscapeHandlers(container, {
      isEditing: () => false,
      isContextMenuOpen: () => false,
      hideContextMenu: vi.fn(),
    })

    host.focus()
    host.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
    expect(document.activeElement).toBe(closeBtn)

    dispose()
  })
})
