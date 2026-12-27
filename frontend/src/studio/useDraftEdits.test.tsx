import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useDraftEdits } from './useDraftEdits'

afterEach(cleanup)
it('flush saves the last transcription even before the debounce and waits for the response', async () => {
  let finish!: () => void
  const write = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  )
  const { result } = renderHook(() => useDraftEdits(write, vi.fn()))
  act(() => {
    result.current.schedule(7, 'Aur')
    result.current.schedule(7, 'Aurora')
  })
  let completed = false
  const flush = result.current.flush().then(() => {
    completed = true
  })
  await act(async () => {
    await Promise.resolve()
  })
  expect(write).toHaveBeenCalledWith(7, 'Aurora')
  expect(completed).toBe(false)
  await act(async () => {
    finish()
    await flush
  })
  expect(result.current.dirty).toBe(false)
})
it('a failed write stays dirty and prevents the hand-off', async () => {
  const write = vi.fn().mockRejectedValue(new Error('offline'))
  const { result } = renderHook(() => useDraftEdits(write, vi.fn()))
  act(() => result.current.schedule(7, 'Aurora'))
  await act(async () => {
    await expect(result.current.flush()).rejects.toThrow('offline')
  })
  expect(result.current.dirty).toBe(true)
  write.mockResolvedValue(undefined)
  await act(async () => {
    await result.current.flush()
  })
  expect(result.current.dirty).toBe(false)
})
it('closing the tab asks first while typed text is still waiting for its debounce', () => {
  const { result } = renderHook(() => useDraftEdits(vi.fn().mockResolvedValue(undefined), vi.fn()))
  const leave = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  expect(leave()).toBe(false)
  act(() => result.current.schedule(7, 'Aurora'))
  expect(leave()).toBe(true)
})
