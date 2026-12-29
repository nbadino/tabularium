// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageItem } from '../lib/types'
import type { DisplayBlock } from './types'
import { useTableGrids } from './useTableGrids'

const mockApiGet = vi.fn()
const mockApiPost = vi.fn()
const mockApiPut = vi.fn()

vi.mock('../lib/api', () => ({
  apiGet: (...args: unknown[]) => mockApiGet(...args),
  apiPost: (...args: unknown[]) => mockApiPost(...args),
  apiPut: (...args: unknown[]) => mockApiPut(...args),
}))

beforeEach(() => {
  vi.useFakeTimers()
  mockApiGet.mockReset()
  mockApiPost.mockReset()
  mockApiPut.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

const TABLE_BLOCK: DisplayBlock = {
  id: 't1',
  serverId: 42,
  label: 'Table',
  kind: 'rect',
  points: [
    { x: 10, y: 20 },
    { x: 110, y: 80 },
  ],
  content: '',
  orderIdx: 1,
  confirmed: false,
}

function renderTableGrids(blocks: DisplayBlock[], updateBlockPoints = vi.fn()) {
  const flush = vi.fn().mockResolvedValue(undefined)
  const bumpTable = vi.fn()
  const syncRevision = vi.fn()
  const hook = renderHook(() =>
    useTableGrids({
      page: { id: 1 } as PageItem,
      blocks: {
        ann: {
          blocks,
          updateBlockPoints,
          syncRevision,
        },
        flush,
        bumpTable,
      } as unknown as Parameters<typeof useTableGrids>[0]['blocks'],
      remote: { expectOwnRevision: vi.fn() },
      engines: {
        model: { available: false },
        ocr: { available: true },
      } as unknown as Parameters<typeof useTableGrids>[0]['engines'],
      onSaved: vi.fn(),
    }),
  )
  return { ...hook, updateBlockPoints, flush, bumpTable }
}

describe('useTableGrids.moveBox', () => {
  it('skips redetect busy and readAgain when committed points equal the current block points', async () => {
    const { result, updateBlockPoints } = renderTableGrids([TABLE_BLOCK])

    act(() => {
      result.current.moveBox(
        't1',
        [
          { x: 10, y: 20 },
          { x: 110, y: 80 },
        ],
        { coalesceKey: 'geom:t1:move' },
      )
    })

    expect(updateBlockPoints).not.toHaveBeenCalled()
    expect(result.current.redetect).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(mockApiGet).not.toHaveBeenCalled()
    expect(mockApiPost).not.toHaveBeenCalled()
  })

  it('forwards coalesceKey opts, marks redetect busy, and schedules readAgain when Table points change', async () => {
    mockApiGet.mockResolvedValue({ grid: { rows: 1, cols: 1, cells: [] } })
    mockApiPost.mockResolvedValue({
      grid: { rows: 2, cols: 2, cells: [] },
      ocr: { engine: 'ocr' },
    })
    mockApiPut.mockResolvedValue({ annotation_revision: 3 })

    const { result, updateBlockPoints } = renderTableGrids([TABLE_BLOCK])
    const moved = [
      { x: 20, y: 20 },
      { x: 120, y: 80 },
    ]

    act(() => {
      result.current.moveBox('t1', moved, { coalesceKey: 'geom:t1:move' })
    })

    expect(updateBlockPoints).toHaveBeenCalledWith('t1', moved, { coalesceKey: 'geom:t1:move' })
    expect(result.current.redetect).toEqual({ serverId: 42, state: 'busy' })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(mockApiPost).toHaveBeenCalledWith('/blocks/42/table/detect', { fill: 'ocr' })
  })
})
