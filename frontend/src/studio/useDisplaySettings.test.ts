// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  CONTRAST_MAX,
  CONTRAST_MIN,
  DISPLAY_DEFAULTS,
  DISPLAY_STORAGE_KEY,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  formatScanFilter,
  isDisplayModified,
  loadDisplaySettings,
  OVERLAY_OPACITY_MAX,
  OVERLAY_OPACITY_MIN,
  useDisplaySettings,
} from './useDisplaySettings'

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('useDisplaySettings', () => {
  it('returns defaults when storage is empty and formats filter as none', () => {
    const { result } = renderHook(() => useDisplaySettings())
    expect(result.current.settings).toEqual(DISPLAY_DEFAULTS)
    expect(result.current.filter).toBe('none')
    expect(isDisplayModified(result.current.settings)).toBe(false)
  })

  it('persists updates to localStorage and clamps out-of-range values', () => {
    const { result } = renderHook(() => useDisplaySettings())

    act(() => {
      result.current.update({
        brightness: 999,
        contrast: 10,
        invert: true,
        showOverlays: false,
        overlayOpacity: -50,
        fontSize: 40,
      })
    })

    expect(result.current.settings).toEqual({
      brightness: BRIGHTNESS_MAX,
      contrast: CONTRAST_MIN,
      invert: true,
      showOverlays: false,
      overlayOpacity: OVERLAY_OPACITY_MIN,
      fontSize: FONT_SIZE_MAX,
      textDirection: 'auto',
      autoCenterSelection: true,
    })

    const stored = JSON.parse(localStorage.getItem(DISPLAY_STORAGE_KEY) || '{}')
    expect(stored).toEqual(result.current.settings)

    act(() => {
      result.current.update({
        brightness: 0,
        contrast: 500,
        overlayOpacity: 250,
        fontSize: 4,
      })
    })
    expect(result.current.settings.brightness).toBe(BRIGHTNESS_MIN)
    expect(result.current.settings.contrast).toBe(CONTRAST_MAX)
    expect(result.current.settings.overlayOpacity).toBe(OVERLAY_OPACITY_MAX)
    expect(result.current.settings.fontSize).toBe(FONT_SIZE_MIN)
  })

  it('falls back safely when localStorage contains corrupt JSON or throws', () => {
    localStorage.setItem(DISPLAY_STORAGE_KEY, '{not-valid-json')
    expect(loadDisplaySettings()).toEqual(DISPLAY_DEFAULTS)

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })

    const { result } = renderHook(() => useDisplaySettings())
    expect(result.current.settings).toEqual(DISPLAY_DEFAULTS)
    act(() => {
      result.current.update({ brightness: 130 })
    })
    expect(result.current.settings.brightness).toBe(130)
  })

  it('formats CSS filter string and resets settings cleanly', () => {
    expect(formatScanFilter({ brightness: 100, contrast: 100, invert: false })).toBe('none')
    expect(formatScanFilter({ brightness: 125, contrast: 140, invert: false })).toBe(
      'brightness(125%) contrast(140%)',
    )
    expect(formatScanFilter({ brightness: 100, contrast: 100, invert: true })).toBe('invert(100%)')

    const { result } = renderHook(() => useDisplaySettings())
    act(() => {
      result.current.update({
        brightness: 125,
        contrast: 140,
        invert: true,
        overlayOpacity: 60,
        fontSize: 16,
      })
    })
    expect(result.current.filter).toBe('brightness(125%) contrast(140%) invert(100%)')
    expect(isDisplayModified(result.current.settings)).toBe(true)

    act(() => {
      result.current.resetViewing(true)
    })
    expect(result.current.settings.brightness).toBe(100)
    expect(result.current.settings.contrast).toBe(100)
    expect(result.current.settings.invert).toBe(false)
    expect(result.current.settings.overlayOpacity).toBe(100)
    expect(result.current.settings.fontSize).toBe(16)

    act(() => {
      result.current.reset()
    })
    expect(result.current.settings).toEqual(DISPLAY_DEFAULTS)
    expect(result.current.filter).toBe('none')
  })

  it('synchronizes across windows via storage events', () => {
    const { result } = renderHook(() => useDisplaySettings())
    expect(result.current.settings.brightness).toBe(100)

    localStorage.setItem(
      DISPLAY_STORAGE_KEY,
      JSON.stringify({ ...DISPLAY_DEFAULTS, brightness: 145, contrast: 120, invert: true }),
    )
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: DISPLAY_STORAGE_KEY }))
    })

    expect(result.current.settings.brightness).toBe(145)
    expect(result.current.settings.contrast).toBe(120)
    expect(result.current.settings.invert).toBe(true)
    expect(result.current.filter).toBe('brightness(145%) contrast(120%) invert(100%)')
  })

  it('persists textDirection, falls back on invalid values, syncs across hooks, and resets in viewing mode', () => {
    localStorage.setItem(
      DISPLAY_STORAGE_KEY,
      JSON.stringify({ ...DISPLAY_DEFAULTS, textDirection: 'invalid-dir' }),
    )
    expect(loadDisplaySettings().textDirection).toBe('auto')
    localStorage.clear()

    const first = renderHook(() => useDisplaySettings())
    const second = renderHook(() => useDisplaySettings())
    expect(first.result.current.settings.textDirection).toBe('auto')
    expect(second.result.current.settings.textDirection).toBe('auto')

    act(() => {
      first.result.current.update({ textDirection: 'rtl' })
    })

    expect(first.result.current.settings.textDirection).toBe('rtl')
    expect(second.result.current.settings.textDirection).toBe('rtl')
    expect(isDisplayModified(first.result.current.settings, true)).toBe(true)
    expect(isDisplayModified(first.result.current.settings, false)).toBe(false)

    const stored = JSON.parse(localStorage.getItem(DISPLAY_STORAGE_KEY) || '{}')
    expect(stored.textDirection).toBe('rtl')

    act(() => {
      first.result.current.resetViewing(true)
    })
    expect(first.result.current.settings.textDirection).toBe('auto')
    expect(second.result.current.settings.textDirection).toBe('auto')
    expect(isDisplayModified(first.result.current.settings, true)).toBe(false)
  })

  it('persists autoCenterSelection, falls back on invalid values, and resets in viewing mode', () => {
    localStorage.setItem(
      DISPLAY_STORAGE_KEY,
      JSON.stringify({ ...DISPLAY_DEFAULTS, autoCenterSelection: 'nope' }),
    )
    expect(loadDisplaySettings().autoCenterSelection).toBe(true)
    localStorage.clear()

    const { result } = renderHook(() => useDisplaySettings())
    expect(result.current.settings.autoCenterSelection).toBe(true)

    act(() => {
      result.current.update({ autoCenterSelection: false })
    })
    expect(result.current.settings.autoCenterSelection).toBe(false)
    expect(isDisplayModified(result.current.settings, true)).toBe(true)
    expect(isDisplayModified(result.current.settings, false)).toBe(false)

    const stored = JSON.parse(localStorage.getItem(DISPLAY_STORAGE_KEY) || '{}')
    expect(stored.autoCenterSelection).toBe(false)

    act(() => {
      result.current.resetViewing(false)
    })
    expect(result.current.settings.autoCenterSelection).toBe(false)

    act(() => {
      result.current.resetViewing(true)
    })
    expect(result.current.settings.autoCenterSelection).toBe(true)
    expect(isDisplayModified(result.current.settings, true)).toBe(false)
  })
})
