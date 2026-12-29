// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import {
  hasNestedDialog,
  hasOpenDialog,
  isEditableTarget,
  shouldIgnoreShortcut,
} from './shortcutGuard'

afterEach(() => {
  document.body.innerHTML = ''
})

describe('shortcutGuard', () => {
  it('detects open [role="dialog"] elements', () => {
    expect(hasOpenDialog()).toBe(false)
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    expect(hasOpenDialog()).toBe(true)
  })

  it('detects INPUT, TEXTAREA, SELECT, and contentEditable targets', () => {
    for (const tag of ['input', 'textarea', 'select'] as const) {
      const el = document.createElement(tag)
      expect(isEditableTarget(el)).toBe(true)
    }
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    document.body.appendChild(editable)
    expect(isEditableTarget(editable)).toBe(true)

    const div = document.createElement('div')
    expect(isEditableTarget(div)).toBe(false)
  })

  it('blocks shortcuts when a dialog is open, when focused in SELECT, or when modifiers are held', () => {
    const plainEvent = new KeyboardEvent('keydown', { key: 'r' })
    expect(shouldIgnoreShortcut(plainEvent)).toBe(false)

    // Modifier keys blocked for single-key shortcuts
    expect(shouldIgnoreShortcut(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }))).toBe(
      true,
    )
    expect(shouldIgnoreShortcut(new KeyboardEvent('keydown', { key: 'p', metaKey: true }))).toBe(
      true,
    )
    expect(shouldIgnoreShortcut(new KeyboardEvent('keydown', { key: 'v', altKey: true }))).toBe(
      true,
    )
    expect(
      shouldIgnoreShortcut(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true }), {
        allowModifiers: true,
      }),
    ).toBe(false)

    // Focused SELECT blocks global shortcuts even when dispatched on window
    const select = document.createElement('select')
    document.body.appendChild(select)
    select.focus()
    expect(shouldIgnoreShortcut(plainEvent)).toBe(true)
    expect(
      shouldIgnoreShortcut(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }), {
        allowModifiers: true,
        allowEditable: true,
      }),
    ).toBe(false)
    select.blur()

    // Open dialog blocks all shortcuts including allowModifiers + allowEditable
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    expect(shouldIgnoreShortcut(plainEvent)).toBe(true)
    expect(
      shouldIgnoreShortcut(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }), {
        allowModifiers: true,
        allowEditable: true,
      }),
    ).toBe(true)
  })

  it('hasNestedDialog ignores the container own enclosing dialog but detects any other dialog', () => {
    const standalone = document.createElement('div')
    document.body.appendChild(standalone)
    expect(hasNestedDialog(standalone)).toBe(false)
    expect(hasNestedDialog(null)).toBe(false)

    // Standalone container with a confirmation dialog open
    const confirmDialog = document.createElement('div')
    confirmDialog.setAttribute('role', 'dialog')
    document.body.appendChild(confirmDialog)
    expect(hasNestedDialog(standalone)).toBe(true)
    expect(hasNestedDialog(null)).toBe(true)
    confirmDialog.remove()

    // Container mounted inside its own host modal dialog
    const hostDialog = document.createElement('div')
    hostDialog.setAttribute('role', 'dialog')
    const innerWorkspace = document.createElement('div')
    hostDialog.appendChild(innerWorkspace)
    document.body.appendChild(hostDialog)
    expect(hasNestedDialog(innerWorkspace)).toBe(false)
    expect(hasNestedDialog(hostDialog)).toBe(false)

    // Opening a child dialog above the host modal returns true
    const childDialog = document.createElement('div')
    childDialog.setAttribute('role', 'dialog')
    document.body.appendChild(childDialog)
    expect(hasNestedDialog(innerWorkspace)).toBe(true)
  })
})
