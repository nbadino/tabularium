/**
 * Studio keyboard shortcut preferences (WCAG 2.2 SC 2.1.4 / Technique G217).
 *
 * Users can keep single-key shortcuts enabled (default), require an `Alt` modifier,
 * or turn single-key shortcuts off completely. The preference persists in localStorage
 * with a private-browsing fallback matching `usePanelLayout.ts`.
 */
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react'

export const SHORTCUTS_STORAGE_KEY = 'tabularium.studio.shortcuts'

export type ShortcutMode = 'single' | 'modifier' | 'disabled'

export interface StudioShortcutsContextValue {
  mode: ShortcutMode
  setMode: (next: ShortcutMode) => void
}

export function loadShortcutMode(): ShortcutMode {
  try {
    const value = localStorage.getItem(SHORTCUTS_STORAGE_KEY)
    return value === 'modifier' || value === 'disabled' ? value : 'single'
  } catch {
    return 'single'
  }
}

/** Storage can be blocked (private browsing): the choice then holds for the session. */
function rememberShortcutMode(value: ShortcutMode): void {
  try {
    localStorage.setItem(SHORTCUTS_STORAGE_KEY, value)
  } catch {
    /* storage unavailable */
  }
}

const StudioShortcutsContext = createContext<StudioShortcutsContextValue | null>(null)

export function StudioShortcutsProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ShortcutMode>(loadShortcutMode)
  const setMode = useCallback((next: ShortcutMode) => {
    setModeState(next)
    rememberShortcutMode(next)
  }, [])
  const value = useMemo(() => ({ mode, setMode }), [mode, setMode])
  return <StudioShortcutsContext.Provider value={value}>{children}</StudioShortcutsContext.Provider>
}

/**
 * Shared studio shortcut preference. Inside `AnnotationPage` it reads and updates the
 * shared provider; outside a provider it falls back cleanly to local state backed by
 * `localStorage` (defaulting to `'single'`).
 */
export function useStudioShortcuts(): StudioShortcutsContextValue {
  const ctx = useContext(StudioShortcutsContext)
  const [localMode, setLocalMode] = useState<ShortcutMode>(loadShortcutMode)
  const setMode = useCallback(
    (next: ShortcutMode) => {
      if (ctx) {
        ctx.setMode(next)
      } else {
        setLocalMode(next)
        rememberShortcutMode(next)
      }
    },
    [ctx],
  )
  return {
    mode: ctx ? ctx.mode : localMode,
    setMode,
  }
}

/**
 * Matches a character-key studio shortcut against the active `ShortcutMode`.
 *
 * - `'disabled'`: never matches.
 * - `'single'`: requires no `Ctrl`, `Meta`, or `Alt` modifier.
 * - `'modifier'`: requires `Alt` (and no `Ctrl`/`Meta`), matching `event.code` in addition
 *   to `event.key` so macOS `Option` dead-key output does not break `Alt` shortcuts.
 */
export function matchStudioShortcut(
  e: KeyboardEvent,
  mode: ShortcutMode,
  targetKey: string,
): boolean {
  if (mode === 'disabled') return false
  if (e.ctrlKey || e.metaKey) return false

  if (mode === 'single') {
    if (e.altKey) return false
    if (targetKey === '?') return e.key === '?'
    return e.key.toLowerCase() === targetKey.toLowerCase()
  }

  // mode === 'modifier'
  if (!e.altKey) return false
  if (targetKey === '?') {
    return e.key === '?' || (e.code === 'Slash' && e.shiftKey)
  }
  if (e.shiftKey) return false
  if (/^[a-z]$/i.test(targetKey)) {
    const upper = targetKey.toUpperCase()
    return e.code === `Key${upper}` || e.key.toLowerCase() === targetKey.toLowerCase()
  }
  if (/^[0-9]$/.test(targetKey)) {
    return e.code === `Digit${targetKey}` || e.code === `Numpad${targetKey}` || e.key === targetKey
  }
  return e.key.toLowerCase() === targetKey.toLowerCase()
}

/** Formats one or more character keys according to the active shortcut mode. */
export function formatStudioKeys(
  mode: ShortcutMode,
  keys: string[],
  disabledLabel: string,
): string {
  if (mode === 'disabled') return disabledLabel
  if (mode === 'modifier') return keys.map((k) => `Alt+${k}`).join(' / ')
  return keys.join(' / ')
}
