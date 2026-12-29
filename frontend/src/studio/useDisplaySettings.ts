/** Persistent viewing preferences for the Studio scan, block overlays, and transcription editor. */
import { useCallback, useEffect, useState } from 'react'
import { clamp } from './canvasGeometry'

export const DISPLAY_STORAGE_KEY = 'tabularium.studio.display'
const DISPLAY_SYNC_EVENT = 'tabularium:studio-display-sync'

export const BRIGHTNESS_MIN = 50
export const BRIGHTNESS_MAX = 200
export const CONTRAST_MIN = 50
export const CONTRAST_MAX = 200
export const OVERLAY_OPACITY_MIN = 0
export const OVERLAY_OPACITY_MAX = 100
export const FONT_SIZE_MIN = 11
export const FONT_SIZE_MAX = 20

export type TextDirection = 'auto' | 'ltr' | 'rtl'

export interface DisplaySettings {
  /** Scan brightness percentage (50–200). */
  brightness: number
  /** Scan contrast percentage (50–200). */
  contrast: number
  /** Invert scan colors. */
  invert: boolean
  /** Whether block overlays are visible on the canvas. */
  showOverlays: boolean
  /** Opacity of block overlays (0–100). */
  overlayOpacity: number
  /** Font size in pixels for transcription textareas (11–20). */
  fontSize: number
  /** Base text direction for transcription editors (`auto`, `ltr`, or `rtl`). */
  textDirection: TextDirection
  /** Automatically pan the canvas to center the block selected from the content pane. */
  autoCenterSelection: boolean
}

export const DISPLAY_DEFAULTS: DisplaySettings = {
  brightness: 100,
  contrast: 100,
  invert: false,
  showOverlays: true,
  overlayOpacity: 100,
  fontSize: 12,
  textDirection: 'auto',
  autoCenterSelection: true,
}

function normalizeTextDirection(value: unknown): TextDirection {
  return value === 'auto' || value === 'ltr' || value === 'rtl'
    ? value
    : DISPLAY_DEFAULTS.textDirection
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return clamp(Math.round(num), min, max)
}

export function normalizeDisplaySettings(
  raw: Partial<DisplaySettings> | null | undefined,
): DisplaySettings {
  if (!raw || typeof raw !== 'object') return { ...DISPLAY_DEFAULTS }
  return {
    brightness: clampNumber(
      raw.brightness,
      DISPLAY_DEFAULTS.brightness,
      BRIGHTNESS_MIN,
      BRIGHTNESS_MAX,
    ),
    contrast: clampNumber(raw.contrast, DISPLAY_DEFAULTS.contrast, CONTRAST_MIN, CONTRAST_MAX),
    invert: typeof raw.invert === 'boolean' ? raw.invert : DISPLAY_DEFAULTS.invert,
    showOverlays:
      typeof raw.showOverlays === 'boolean' ? raw.showOverlays : DISPLAY_DEFAULTS.showOverlays,
    overlayOpacity: clampNumber(
      raw.overlayOpacity,
      DISPLAY_DEFAULTS.overlayOpacity,
      OVERLAY_OPACITY_MIN,
      OVERLAY_OPACITY_MAX,
    ),
    fontSize: clampNumber(raw.fontSize, DISPLAY_DEFAULTS.fontSize, FONT_SIZE_MIN, FONT_SIZE_MAX),
    textDirection: normalizeTextDirection(raw.textDirection),
    autoCenterSelection:
      typeof raw.autoCenterSelection === 'boolean'
        ? raw.autoCenterSelection
        : DISPLAY_DEFAULTS.autoCenterSelection,
  }
}

/** A corrupt or absent value falls back to the resting defaults. */
export function loadDisplaySettings(): DisplaySettings {
  try {
    const raw = localStorage.getItem(DISPLAY_STORAGE_KEY)
    if (!raw) return { ...DISPLAY_DEFAULTS }
    return normalizeDisplaySettings(JSON.parse(raw) as Partial<DisplaySettings>)
  } catch {
    return { ...DISPLAY_DEFAULTS }
  }
}

/** Storage can be blocked (private browsing): the choice then holds for the session. */
function rememberDisplaySettings(next: DisplaySettings): void {
  try {
    localStorage.setItem(DISPLAY_STORAGE_KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable */
  }
}

/** Formats scan filter controls into one CSS `filter` string (`'none'` at defaults). */
export function formatScanFilter(
  settings: Pick<DisplaySettings, 'brightness' | 'contrast' | 'invert'>,
): string {
  const parts: string[] = []
  if (settings.brightness !== DISPLAY_DEFAULTS.brightness) {
    parts.push(`brightness(${settings.brightness}%)`)
  }
  if (settings.contrast !== DISPLAY_DEFAULTS.contrast) {
    parts.push(`contrast(${settings.contrast}%)`)
  }
  if (settings.invert) {
    parts.push('invert(100%)')
  }
  return parts.length > 0 ? parts.join(' ') : 'none'
}

export function isScanFilterModified(
  settings: Pick<DisplaySettings, 'brightness' | 'contrast' | 'invert'>,
): boolean {
  return (
    settings.brightness !== DISPLAY_DEFAULTS.brightness ||
    settings.contrast !== DISPLAY_DEFAULTS.contrast ||
    settings.invert !== DISPLAY_DEFAULTS.invert
  )
}

export function isDisplayModified(
  settings: Pick<
    DisplaySettings,
    'brightness' | 'contrast' | 'invert' | 'showOverlays' | 'overlayOpacity'
  > &
    Partial<Pick<DisplaySettings, 'textDirection' | 'autoCenterSelection'>>,
  includeOverlays = true,
): boolean {
  if (isScanFilterModified(settings)) return true
  if (!includeOverlays) return false
  return (
    settings.showOverlays !== DISPLAY_DEFAULTS.showOverlays ||
    settings.overlayOpacity !== DISPLAY_DEFAULTS.overlayOpacity ||
    (settings.textDirection !== undefined &&
      settings.textDirection !== DISPLAY_DEFAULTS.textDirection) ||
    (settings.autoCenterSelection !== undefined &&
      settings.autoCenterSelection !== DISPLAY_DEFAULTS.autoCenterSelection)
  )
}

export function useDisplaySettings() {
  const [settings, setSettings] = useState<DisplaySettings>(loadDisplaySettings)

  useEffect(() => {
    const sync = () => setSettings(loadDisplaySettings())
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === DISPLAY_STORAGE_KEY) sync()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(DISPLAY_SYNC_EVENT, sync)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(DISPLAY_SYNC_EVENT, sync)
    }
  }, [])

  const update = useCallback((patch: Partial<DisplaySettings>) => {
    setSettings((cur) => {
      const next = normalizeDisplaySettings({ ...cur, ...patch })
      rememberDisplaySettings(next)
      window.dispatchEvent(new Event(DISPLAY_SYNC_EVENT))
      return next
    })
  }, [])

  const reset = useCallback(() => {
    const next = { ...DISPLAY_DEFAULTS }
    rememberDisplaySettings(next)
    setSettings(next)
    window.dispatchEvent(new Event(DISPLAY_SYNC_EVENT))
  }, [])

  const resetViewing = useCallback(
    (includeOverlays = true) => {
      update(
        includeOverlays
          ? {
              brightness: DISPLAY_DEFAULTS.brightness,
              contrast: DISPLAY_DEFAULTS.contrast,
              invert: DISPLAY_DEFAULTS.invert,
              showOverlays: DISPLAY_DEFAULTS.showOverlays,
              overlayOpacity: DISPLAY_DEFAULTS.overlayOpacity,
              textDirection: DISPLAY_DEFAULTS.textDirection,
              autoCenterSelection: DISPLAY_DEFAULTS.autoCenterSelection,
            }
          : {
              brightness: DISPLAY_DEFAULTS.brightness,
              contrast: DISPLAY_DEFAULTS.contrast,
              invert: DISPLAY_DEFAULTS.invert,
            },
      )
    },
    [update],
  )

  return {
    settings,
    filter: formatScanFilter(settings),
    update,
    reset,
    resetViewing,
  }
}
