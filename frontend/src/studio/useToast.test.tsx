// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useToast } from './useToast'

describe('useToast', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('auto-dismisses after 6000 ms by default', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useToast<string>())

    act(() => {
      result.current.show('Saved')
    })
    expect(result.current.toast).toBe('Saved')

    act(() => {
      vi.advanceTimersByTime(5999)
    })
    expect(result.current.toast).toBe('Saved')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current.toast).toBeNull()
  })

  it('stays visible indefinitely in persistent mode (timeoutMs: null) until hide() is called', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() =>
      useToast<{ label: string; step: number }>({ timeoutMs: null }),
    )

    act(() => {
      result.current.show({ label: 'Table', step: 3 })
    })
    expect(result.current.toast).toEqual({ label: 'Table', step: 3 })

    act(() => {
      vi.advanceTimersByTime(120_000)
    })
    expect(result.current.toast).toEqual({ label: 'Table', step: 3 })

    act(() => {
      result.current.hide()
    })
    expect(result.current.toast).toBeNull()
  })
})
