/** Which panes of the Studio are open and how wide: the choice follows the user between sessions. */
import { useCallback, useEffect, useState } from 'react'
import { clamp } from './canvasGeometry'

const SPLIT_KEY = 'tabularium.studio.split'
const MODE_KEY = 'tabularium.studio.mode'
const SIDEBAR_KEY = 'tabularium.studio.sidebar'
const SPLIT_DEFAULT = { sidebar: 208, content: 420 }
export const SIDEBAR_MIN = 176
export const SIDEBAR_MAX = 420
export const CONTENT_MIN = 320

export type StudioMode = 'all' | 'canvas' | 'transcription'
type Pane = keyof typeof SPLIT_DEFAULT

function loadStudioMode(): StudioMode {
  try {
    const value = localStorage.getItem(MODE_KEY)
    return value === 'canvas' || value === 'transcription' ? value : 'all'
  } catch {
    return 'all'
  }
}

/** A corrupt or absent value falls back to the resting measure. */
function loadSplit(): { sidebar: number; content: number } {
  try {
    const raw = localStorage.getItem(SPLIT_KEY)
    if (!raw) return SPLIT_DEFAULT
    const parsed = JSON.parse(raw) as { sidebar?: number; content?: number }
    return {
      sidebar: clamp(Number(parsed.sidebar) || SPLIT_DEFAULT.sidebar, SIDEBAR_MIN, SIDEBAR_MAX),
      content: clamp(Number(parsed.content) || SPLIT_DEFAULT.content, CONTENT_MIN, 900),
    }
  } catch {
    return SPLIT_DEFAULT
  }
}

/** Storage can be blocked (private browsing): the choice then holds for the session. */
function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* storage unavailable */
  }
}

export function usePanelLayout() {
  const [split, setSplit] = useState(loadSplit)
  const [viewportWidth, setViewportWidth] = useState(window.innerWidth)
  useEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const minCanvasWidth = viewportWidth >= 1024 ? 420 : 320
  const sidebarWidth = Math.min(split.sidebar, Math.max(SIDEBAR_MIN, viewportWidth * 0.22))
  // The content panel never takes the width the scan needs.
  const contentRoom = Math.max(CONTENT_MIN, viewportWidth - sidebarWidth - minCanvasWidth)

  const [mode, setStudioMode] = useState<StudioMode>(loadStudioMode)
  // The page list is a convenience, not the work: closed by default on screens
  // narrower than 1440px, where the scan needs the width. The choice is kept.
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    if (window.innerWidth < 768) return false
    try {
      const saved = localStorage.getItem(SIDEBAR_KEY)
      if (saved != null) return saved === '1'
    } catch {
      /* storage unavailable */
    }
    return window.innerWidth >= 1440
  })

  const setMode = useCallback((next: StudioMode) => {
    setStudioMode(next)
    remember(MODE_KEY, next)
  }, [])
  const setPane = useCallback(
    (pane: Pane, value: number) =>
      setSplit((cur) => {
        const next = { ...cur, [pane]: Math.round(value) }
        remember(SPLIT_KEY, JSON.stringify(next))
        return next
      }),
    [],
  )
  const resetPane = useCallback((pane: Pane) => setPane(pane, SPLIT_DEFAULT[pane]), [setPane])
  const flipSidebar = useCallback(
    () =>
      setSidebarOpen((open) => {
        remember(SIDEBAR_KEY, open ? '0' : '1')
        return !open
      }),
    [],
  )
  const toggleSidebar = useCallback(() => {
    if (mode === 'all') return flipSidebar()
    setMode('all')
    if (!sidebarOpen) flipSidebar()
  }, [mode, sidebarOpen, flipSidebar, setMode])

  return {
    isCompact: viewportWidth < 768,
    mode,
    setMode,
    /** The page list is on screen: open, and not hidden by a single-pane view. */
    sidebarShown: sidebarOpen && mode === 'all',
    sidebarWidth,
    contentWidth: Math.min(split.content, contentRoom),
    contentMax: Math.round(contentRoom),
    setPane,
    resetPane,
    /** From a single-pane view the button brings back every pane, page list included. */
    toggleSidebar,
  }
}
