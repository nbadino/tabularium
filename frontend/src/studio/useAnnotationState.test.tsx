// @vitest-environment jsdom
/**
 * Test of the P1 risk reported by the review: the race between autosave (700 ms debounce) and
 * page change. The protection is explicit: `dirty`/`getDirty` to decide, `flush()` to wait for
 * the save before navigating, and an emergency save on unmount.
 */

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BlockOut, PageItem } from '../lib/types'
import { useAnnotationState } from './useAnnotationState'
import {
  SHORTCUTS_STORAGE_KEY,
  StudioShortcutsProvider,
  useStudioShortcuts,
} from './useStudioShortcuts'

const apiPut = vi.fn()
const apiGet = vi.fn()
vi.mock('../lib/api', () => ({
  ApiError: class extends Error {},
  apiPut: (...args: unknown[]) => apiPut(...args),
  apiGet: (...args: unknown[]) => apiGet(...args),
}))

vi.mock('./useHistory', async (importOriginal) => {
  // useHistory is already tested: here it only needs to expose the reactive API.
  return await importOriginal()
})

function page(id: number): PageItem {
  return {
    id,
    project_id: 1,
    rel_path: `p${id}.png`,
    abs_path: `/tmp/p${id}.png`,
    source_kind: 'image',
    pdf_page: null,
    width: 1000,
    height: 1400,
    issue_date: null,
    issue_no: null,
    page_no: null,
    page_type: 'index',
    status: 'new',
    created_at: '2026-01-01T00:00:00',
  }
}

function blockOut(id: number): BlockOut {
  return {
    id,
    page_id: 1,
    label: 'Text',
    kind: 'rect',
    points: [
      [0, 0],
      [10, 10],
    ],
    content: '',
    order_idx: 1,
    confirmed: false,
    prefill_source: null,
    updated_at: '',
  } as unknown as BlockOut
}

beforeEach(() => {
  localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
  apiPut.mockReset()
  apiPut.mockResolvedValue({ items: [blockOut(101)] })
})

afterEach(() => {
  cleanup()
  localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
})

describe('useAnnotationState — flush and page change', () => {
  it('an edit makes the state dirty, flush cleans it and saves to the right page', async () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))

    expect(result.current.dirty).toBe(false)
    expect(result.current.getDirty()).toBe(false)

    act(() => {
      result.current.addBlock({
        kind: 'rect',
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 100 },
        ],
        label: 'Text',
      })
    })
    expect(result.current.dirty).toBe(true)
    expect(result.current.getDirty()).toBe(true)

    await act(async () => {
      await result.current.flush()
    })
    expect(apiPut).toHaveBeenCalledTimes(1)
    expect(apiPut).toHaveBeenCalledWith('/pages/1/annotations', expect.anything())
    expect(result.current.dirty).toBe(false)
    expect(result.current.getDirty()).toBe(false)
  })

  it('flush on a clean state does not call the server', async () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    await act(async () => {
      await result.current.flush()
    })
    expect(apiPut).not.toHaveBeenCalled()
  })

  it('changing page after a flush neither loses the edits nor attributes them to the new page', async () => {
    const initial = page(1)
    const { result, rerender } = renderHook(
      ({ p }: { p: PageItem }) => useAnnotationState(p, 1, []),
      { initialProps: { p: initial } },
    )

    act(() => {
      result.current.addBlock({
        kind: 'rect',
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 100 },
        ],
        label: 'Text',
      })
    })

    // It is the UI's sequence: explicit flush, then page change.
    await act(async () => {
      await result.current.flush()
    })
    rerender({ p: page(2) })

    // The only PUT goes to page 1: no late save on page 2.
    expect(apiPut).toHaveBeenCalledTimes(1)
    expect(apiPut).toHaveBeenCalledWith('/pages/1/annotations', expect.anything())
  })

  it('unmounting with dirty work saves as an emergency', async () => {
    const { result, unmount } = renderHook(() => useAnnotationState(page(3), 1, []))
    act(() => {
      result.current.addBlock({
        kind: 'rect',
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 100 },
        ],
        label: 'Text',
      })
    })
    unmount()
    // Fire-and-forget: the PUT leaves, even if nobody is waiting for it any more.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(apiPut).toHaveBeenCalledWith('/pages/3/annotations', expect.anything())
  })
})

it('a failed flush keeps the local work and signals that navigation is not possible', async () => {
  apiPut.mockRejectedValue(new Error('offline'))
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() =>
    result.current.addBlock({
      kind: 'rect',
      label: 'Text',
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 20 },
      ],
    }),
  )
  await act(async () => {
    await expect(result.current.flush()).rejects.toThrow()
  })
  expect(result.current.getDirty()).toBe(true)
  expect(result.current.blocks).toHaveLength(1)
})

it('an edit during a slow response stays dirty and is saved by the next flush', async () => {
  let finish!: (value: unknown) => void
  apiPut.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() =>
    result.current.addBlock({
      kind: 'rect',
      label: 'Text',
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 20 },
      ],
    }),
  )
  const id = result.current.blocks[0].id
  let first!: Promise<void>
  act(() => {
    first = result.current.saveNow()
  })
  act(() => result.current.setBlockContent(id, 'Aurora corrected'))
  await act(async () => {
    finish({ items: [blockOut(101)], annotation_revision: 1, assigned_ids: [101] })
    await first
  })
  expect(result.current.getDirty()).toBe(true)
  await act(async () => {
    await result.current.flush()
  })
  expect(apiPut.mock.calls[1][1].items[0]).toMatchObject({ id: 101, content: 'Aurora corrected' })
  expect(result.current.getDirty()).toBe(false)
})

it('the advertised shortcuts Polygon and Pan work', () => {
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' })))
  expect(result.current.tool).toBe('polygon')
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' })))
  expect(result.current.tool).toBe('pan')
})

describe('useAnnotationState — shortcut preferences and modifier guards', () => {
  it('never switches tools on Ctrl/Cmd/Alt combinations in single-key mode', () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    const initial = result.current.tool
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', altKey: true }))
    })
    expect(result.current.tool).toBe(initial)

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' })))
    expect(result.current.tool).toBe('rect')
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true })))
    expect(result.current.tool).toBe('rect')
  })

  it('ignores tool shortcuts while a SELECT element is focused and suppresses shortcuts when a dialog is open', () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    const initial = result.current.tool

    const select = document.createElement('select')
    document.body.appendChild(select)
    select.focus()
    act(() => {
      select.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v' }))
    })
    expect(result.current.tool).toBe(initial)
    select.remove()

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    act(() =>
      result.current.addBlock({
        kind: 'rect',
        label: 'Text',
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 10 },
        ],
      }),
    )
    expect(result.current.blocks).toHaveLength(1)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true }))
    })
    expect(result.current.tool).toBe(initial)
    expect(result.current.blocks).toHaveLength(1)
    dialog.remove()
  })

  it('disables bare v/r/p/h shortcuts when shortcut mode is disabled while keeping Ctrl+Z undo', () => {
    const { result } = renderHook(
      () => ({ ann: useAnnotationState(page(1), 1, []), shortcuts: useStudioShortcuts() }),
      { wrapper: ({ children }) => <StudioShortcutsProvider>{children}</StudioShortcutsProvider> },
    )
    const initial = result.current.ann.tool
    act(() => result.current.shortcuts.setMode('disabled'))
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v' }))
    })
    expect(result.current.ann.tool).toBe(initial)

    act(() =>
      result.current.ann.addBlock({
        kind: 'rect',
        label: 'Text',
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 10 },
        ],
      }),
    )
    expect(result.current.ann.blocks).toHaveLength(1)
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true })))
    expect(result.current.ann.blocks).toHaveLength(0)
  })

  it('requires Alt modifier in modifier mode and supports macOS Option event.code', () => {
    const { result } = renderHook(
      () => ({ ann: useAnnotationState(page(1), 1, []), shortcuts: useStudioShortcuts() }),
      { wrapper: ({ children }) => <StudioShortcutsProvider>{children}</StudioShortcutsProvider> },
    )
    const initial = result.current.ann.tool
    act(() => result.current.shortcuts.setMode('modifier'))

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v' }))
    })
    expect(result.current.ann.tool).toBe(initial)

    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '®', code: 'KeyR', altKey: true })),
    )
    expect(result.current.ann.tool).toBe('rect')
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'π', code: 'KeyP', altKey: true })),
    )
    expect(result.current.ann.tool).toBe('polygon')
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '˙', code: 'KeyH', altKey: true })),
    )
    expect(result.current.ann.tool).toBe('pan')
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '√', code: 'KeyV', altKey: true })),
    )
    expect(result.current.ann.tool).toBe('select')
  })
})

it("a model's reading enters in a single undo step: it rewrites, removes and adds", () => {
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() =>
    result.current.addBlock({
      kind: 'rect',
      label: 'Text',
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 20 },
      ],
    }),
  )
  act(() =>
    result.current.addBlock({
      kind: 'rect',
      label: 'Text',
      points: [
        { x: 0, y: 30 },
        { x: 20, y: 50 },
      ],
    }),
  )
  const [first, second] = result.current.blocks.map((b) => b.id)
  act(() =>
    result.current.applyReading({
      patch: [{ id: first, label: 'Title', content: 'Arrivi' }],
      remove: [second],
      add: [
        {
          label: 'Note',
          content: 'Fonte',
          points: [
            { x: 0, y: 60 },
            { x: 20, y: 70 },
          ],
        },
      ],
    }),
  )
  expect(result.current.blocks.map((b) => [b.label, b.content])).toEqual([
    ['Title', 'Arrivi'],
    ['Note', 'Fonte'],
  ])
  expect(result.current.selectedId).toBe(result.current.blocks[1].id)
  act(() => result.current.undo())
  expect(result.current.blocks.map((b) => b.id)).toEqual([first, second])
})

it('addBlock, moveBlock and reorderReset keep orderIdx contiguous from 1', () => {
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() => {
    result.current.addBlock({
      kind: 'rect',
      label: 'Text',
      points: [
        { x: 0, y: 10 },
        { x: 20, y: 20 },
      ],
    })
    result.current.addBlock({
      kind: 'rect',
      label: 'Title',
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 8 },
      ],
    })
  })
  expect(result.current.blocks.map((b) => b.orderIdx)).toEqual([1, 2])
  const firstId = result.current.blocks[0].id
  act(() => result.current.moveBlock(firstId, 1))
  expect(
    [...result.current.blocks]
      .sort((a, b) => (a.orderIdx ?? 0) - (b.orderIdx ?? 0))
      .map((b) => [b.label, b.orderIdx]),
  ).toEqual([
    ['Title', 1],
    ['Text', 2],
  ])
  act(() => result.current.reorderReset())
  expect(
    [...result.current.blocks]
      .sort((a, b) => (a.orderIdx ?? 0) - (b.orderIdx ?? 0))
      .map((b) => [b.label, b.orderIdx]),
  ).toEqual([
    ['Title', 1],
    ['Text', 2],
  ])
})

describe('undo and redo after the autosave', () => {
  // The server's side of the contract: it inserts what has no id, refuses an id it no
  // longer has, and deletes what is missing.
  function server() {
    let next = 100
    let rows = new Set<number>()
    const grids = new Map<number, unknown>()
    const blockOf = (path: string) => Number(/^\/blocks\/(\d+)\/table/.exec(path)?.[1])
    apiGet.mockImplementation(async (path: string) => ({ grid: grids.get(blockOf(path)) ?? null }))
    apiPut.mockImplementation(async (path: string, body: { items: Array<{ id?: number }> }) => {
      if (path.startsWith('/blocks/')) {
        grids.set(blockOf(path), body)
        return { grid: body, annotation_revision: 2 }
      }
      for (const item of body.items)
        if (item.id != null && !rows.has(item.id)) throw new Error(`409: ${item.id}`)
      const assigned = body.items.map((item) => item.id ?? ++next)
      rows = new Set(assigned)
      for (const id of grids.keys()) if (!rows.has(id)) grids.delete(id)
      return { items: assigned.map(blockOut), assigned_ids: assigned, annotation_revision: 1 }
    })
    return { count: () => rows.size, grids }
  }
  const rect = {
    kind: 'rect' as const,
    label: 'Text',
    points: [
      { x: 0, y: 0 },
      { x: 20, y: 20 },
    ],
  }

  it('a deleted block comes back as a new one, not as a conflict', async () => {
    const rows = server()
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    act(() => result.current.addBlock(rect))
    await act(() => result.current.flush())
    act(() => result.current.deleteBlock(result.current.blocks[0].id))
    await act(() => result.current.flush())
    expect(rows.count()).toBe(0)
    act(() => result.current.undo())
    await act(() => result.current.flush())
    expect(result.current.save.state).toBe('saved')
    expect(rows.count()).toBe(1)
  })

  it('a deleted table comes back with its grid', async () => {
    const { grids } = server()
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    act(() => result.current.addBlock({ ...rect, label: 'Table' }))
    await act(() => result.current.flush())
    const grid = { rows: 1, cols: 1, cells: [{ r: 0, c: 0, text: '193', verified: true }] }
    grids.set(result.current.blocks[0].serverId!, grid)
    act(() => result.current.deleteBlock(result.current.blocks[0].id))
    await act(() => result.current.flush())
    expect(grids.size).toBe(0)
    act(() => result.current.undo())
    await act(() => result.current.flush())
    expect(grids.get(result.current.blocks[0].serverId!)).toEqual(grid)
    expect(result.current.getRevision()).toBe(2)
    expect(result.current.getDirty()).toBe(false)
  })

  it('a grid that could not be written back is tried again', async () => {
    const { grids } = server()
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    act(() => result.current.addBlock({ ...rect, label: 'Table' }))
    await act(() => result.current.flush())
    grids.set(result.current.blocks[0].serverId!, { rows: 1, cols: 1, cells: [] })
    act(() => result.current.deleteBlock(result.current.blocks[0].id))
    await act(() => result.current.flush())
    act(() => result.current.undo())
    const write = apiPut.getMockImplementation()!
    let down = true
    apiPut.mockImplementation((path: string, body: unknown) =>
      down && path.startsWith('/blocks/')
        ? Promise.reject(new Error('offline'))
        : write(path, body),
    )
    await act(() => result.current.flush().catch(() => {}))
    expect(result.current.getDirty()).toBe(true)
    down = false
    await act(() => result.current.flush())
    expect(result.current.getDirty()).toBe(false)
    expect(grids.size).toBe(1)
  })

  it('saving an undo keeps the redo', async () => {
    const rows = server()
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    act(() => result.current.addBlock(rect))
    await act(() => result.current.flush())
    act(() => result.current.undo())
    await act(() => result.current.flush())
    expect(rows.count()).toBe(0)
    expect(result.current.canRedo).toBe(true)
    act(() => result.current.redo())
    await act(() => result.current.flush())
    expect(result.current.save.state).toBe('saved')
    expect(rows.count()).toBe(1)
  })
})

describe('split tool, multi-select, and merge', () => {
  it('switches to split tool on S and toggles axis on X only while split is active', () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    expect(result.current.splitAxis).toBe('horizontal')
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' })))
    expect(result.current.splitAxis).toBe('horizontal')

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's' })))
    expect(result.current.tool).toBe('split')

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' })))
    expect(result.current.splitAxis).toBe('vertical')

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' })))
    expect(result.current.splitAxis).toBe('horizontal')
  })

  it('splits a rectangle block into two consecutive blocks, splits text proportionally, and undoes/redoes atomically', () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    act(() => {
      result.current.addBlock({
        kind: 'rect',
        label: 'Title',
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 20 },
        ],
      })
      result.current.addBlock({
        kind: 'rect',
        label: 'Text',
        points: [
          { x: 0, y: 30 },
          { x: 100, y: 130 },
        ],
      })
      result.current.addBlock({
        kind: 'rect',
        label: 'Text',
        points: [
          { x: 0, y: 140 },
          { x: 100, y: 180 },
        ],
      })
    })
    const middleId = result.current.blocks[1].id
    act(() => result.current.setBlockContent(middleId, 'Line 1\nLine 2\nLine 3\nLine 4'))

    let splitRes: { firstId: string; secondId: string } | null = null
    act(() => {
      splitRes = result.current.splitBlock(middleId, 'horizontal', 80)
    })
    expect(splitRes).not.toBeNull()
    expect(result.current.blocks).toHaveLength(4)

    const sorted = [...result.current.blocks].sort((a, b) => (a.orderIdx ?? 0) - (b.orderIdx ?? 0))
    expect(sorted.map((b) => b.orderIdx)).toEqual([1, 2, 3, 4])
    expect(sorted[1].label).toBe('Text')
    expect(sorted[2].label).toBe('Text')
    expect(sorted[1].points).toEqual([
      { x: 0, y: 30 },
      { x: 100, y: 80 },
    ])
    expect(sorted[2].points).toEqual([
      { x: 0, y: 80 },
      { x: 100, y: 130 },
    ])
    expect(sorted[1].content).toBe('Line 1\nLine 2')
    expect(sorted[2].content).toBe('Line 3\nLine 4')

    // Single undo restores the original 3 blocks and full text
    act(() => result.current.undo())
    expect(result.current.blocks).toHaveLength(3)
    expect(result.current.blocks.find((b) => b.id === middleId)?.content).toBe(
      'Line 1\nLine 2\nLine 3\nLine 4',
    )
    expect(result.current.blocks.map((b) => b.orderIdx)).toEqual([1, 2, 3])

    // Redo re-applies the split atomically
    act(() => result.current.redo())
    expect(result.current.blocks).toHaveLength(4)
  })

  it('splits a polygon block into two closed polygons and rejects Table splits', () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    act(() => {
      result.current.addBlock({
        kind: 'polygon',
        label: 'Text',
        points: [
          { x: 50, y: 0 },
          { x: 100, y: 50 },
          { x: 50, y: 100 },
          { x: 0, y: 50 },
        ],
      })
      result.current.addBlock({
        kind: 'rect',
        label: 'Table',
        points: [
          { x: 0, y: 120 },
          { x: 100, y: 220 },
        ],
      })
    })
    const [polyId, tableId] = result.current.blocks.map((b) => b.id)

    act(() => {
      expect(result.current.splitBlock(tableId, 'horizontal', 170)).toBeNull()
    })
    expect(result.current.blocks).toHaveLength(2)

    act(() => {
      expect(result.current.splitBlock(polyId, 'horizontal', 50)).not.toBeNull()
    })
    expect(result.current.blocks).toHaveLength(3)
    const polys = result.current.blocks.filter((b) => b.label === 'Text')
    expect(polys).toHaveLength(2)
    expect(polys.every((p) => p.kind === 'polygon' && p.points.length >= 3)).toBe(true)
  })

  it('supports multi-select (toggle and range), merges in reading order, tracks deleted_ids, and blocks Table merges', async () => {
    let nextServerId = 200
    let serverRows = new Set<number>()
    const putBodies: Array<{
      deleted_ids: number[]
      items: Array<{ id?: number; content: string; order_idx: number | null }>
    }> = []
    apiPut.mockImplementation(
      async (
        _path: string,
        body: {
          deleted_ids: number[]
          items: Array<{ id?: number; content: string; order_idx: number | null }>
        },
      ) => {
        putBodies.push(body)
        for (const item of body.items) {
          if (item.id != null && !serverRows.has(item.id)) throw new Error(`409: ${item.id}`)
        }
        const assigned = body.items.map((item) => item.id ?? ++nextServerId)
        serverRows = new Set(assigned)
        return {
          items: assigned.map(blockOut),
          assigned_ids: assigned,
          annotation_revision: putBodies.length,
        }
      },
    )

    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    act(() => {
      result.current.addBlock({
        kind: 'rect',
        label: 'Heading',
        points: [
          { x: 10, y: 10 },
          { x: 80, y: 30 },
        ],
      })
      result.current.addBlock({
        kind: 'rect',
        label: 'Text',
        points: [
          { x: 10, y: 40 },
          { x: 120, y: 70 },
        ],
      })
      result.current.addBlock({
        kind: 'rect',
        label: 'Text',
        points: [
          { x: 10, y: 80 },
          { x: 90, y: 100 },
        ],
      })
      result.current.addBlock({
        kind: 'rect',
        label: 'Table',
        points: [
          { x: 10, y: 110 },
          { x: 120, y: 200 },
        ],
      })
    })
    const [b1, b2, b3, bTable] = result.current.blocks.map((b) => b.id)
    act(() => {
      result.current.setBlockContent(b1, 'First')
      result.current.setBlockContent(b2, '')
      result.current.setBlockContent(b3, 'Third')
    })
    await act(() => result.current.flush())

    // Multi-select b3 then toggle b1 (out of reading order)
    act(() => {
      result.current.selectBlock(b3)
      result.current.selectBlock(b1, { toggle: true })
    })
    expect(result.current.selectedIds).toEqual([b3, b1])
    expect(result.current.canMerge).toBe(true)

    // Including a Table disables merge and mergeBlocks returns null
    act(() => {
      result.current.selectBlock(bTable, { toggle: true })
    })
    expect(result.current.selectionHasTable).toBe(true)
    expect(result.current.canMerge).toBe(false)
    act(() => {
      expect(result.current.mergeBlocks()).toBeNull()
    })

    // Range selection across [b1, b2, b3] via orderedIds
    act(() => {
      result.current.selectBlock(b1)
      result.current.selectBlock(b3, { range: true, orderedIds: [b1, b2, b3, bTable] })
    })
    expect(result.current.selectedIds).toEqual([b1, b2, b3])
    expect(result.current.canMerge).toBe(true)

    const absorbedServerIds = [
      result.current.blocks.find((b) => b.id === b2)!.serverId!,
      result.current.blocks.find((b) => b.id === b3)!.serverId!,
    ]

    act(() => {
      expect(result.current.mergeBlocks()).toBe(b1)
    })
    expect(result.current.blocks).toHaveLength(2)
    const merged = result.current.blocks.find((b) => b.id === b1)!
    expect(merged.label).toBe('Heading')
    expect(merged.orderIdx).toBe(1)
    expect(merged.content).toBe('First\nThird')
    expect(merged.points).toEqual([
      { x: 10, y: 10 },
      { x: 120, y: 100 },
    ])
    expect(result.current.selectedIds).toEqual([b1])

    // Flush persists absorbed server IDs in deleted_ids
    await act(() => result.current.flush())
    const mergePut = putBodies[putBodies.length - 1]
    expect(mergePut.deleted_ids).toEqual(expect.arrayContaining(absorbedServerIds))
    expect(serverRows.size).toBe(2)

    // Undo AFTER autosave restores all 4 blocks and saves cleanly without conflict
    act(() => result.current.undo())
    expect(result.current.blocks).toHaveLength(4)
    expect(result.current.blocks.find((b) => b.id === b1)?.content).toBe('First')
    expect(result.current.blocks.find((b) => b.id === b3)?.content).toBe('Third')
    await act(() => result.current.flush())
    expect(result.current.save.state).toBe('saved')
    expect(serverRows.size).toBe(4)
  })
})
