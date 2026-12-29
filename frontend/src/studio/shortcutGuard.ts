/**
 * Shared keyboard shortcut guard for the Studio.
 *
 * Keeps global shortcuts from firing when a modal dialog is open, while the user is typing or
 * interacting with a form control (`INPUT`, `TEXTAREA`, `SELECT`, `contentEditable`), or when a
 * modifier key (`Ctrl`, `Meta`, `Alt`) is held for a single-key shortcut.
 */

export interface ShortcutGuardOptions {
  /** Allow `Ctrl`, `Meta`, or `Alt` modifiers (for combos like `Ctrl+Z` or `Alt+key` mode). */
  allowModifiers?: boolean
  /** Allow firing while an editable control has focus (e.g. `Ctrl+Enter` page approval). */
  allowEditable?: boolean
}

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]'

/** True when any modal dialog (`[role="dialog"]`) is currently mounted in the document. */
export function hasOpenDialog(
  root: Document | Element | null = typeof document !== 'undefined' ? document : null,
): boolean {
  return Boolean(root?.querySelector('[role="dialog"]'))
}

/**
 * True when any `[role="dialog"]` element exists in the document other than `container`'s own
 * enclosing dialog.
 */
export function hasNestedDialog(
  container: Element | null,
  root: Document | Element | null = typeof document !== 'undefined' ? document : null,
): boolean {
  if (!root) return false
  const ownDialog = container?.closest?.('[role="dialog"]') ?? null
  const dialogs = root.querySelectorAll('[role="dialog"]')
  for (let i = 0; i < dialogs.length; i += 1) {
    if (dialogs[i] !== ownDialog) return true
  }
  return false
}

/** True when `target` is (or sits inside) an editable form control or `contentEditable` element. */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  if (el.isContentEditable) return true
  const tag = el.tagName?.toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return Boolean(el.closest?.(EDITABLE_SELECTOR))
}

/** True when a global Studio shortcut must be suppressed for this keyboard event. */
export function shouldIgnoreShortcut(
  event: KeyboardEvent,
  options: ShortcutGuardOptions = {},
): boolean {
  if (hasOpenDialog()) return true
  if (!options.allowEditable) {
    if (isEditableTarget(event.target)) return true
    if (typeof document !== 'undefined' && isEditableTarget(document.activeElement)) return true
  }
  if (!options.allowModifiers && (event.ctrlKey || event.metaKey || event.altKey)) return true
  return false
}
