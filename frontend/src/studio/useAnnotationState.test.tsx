// @vitest-environment jsdom
/**
 * Test del rischio P1 segnalato dalla review: la gara fra autosave (debounce
 * 700 ms) e cambio pagina. La protezione è esplicita: `dirty`/`getDirty` per
 * decidere, `flush()` per attendere il salvataggio prima di navigare, e un
 * salvataggio d'emergenza allo smontaggio.
 */
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { cleanup, renderHook, act } from '@testing-library/react'
import type { BlockOut, PageItem } from '../lib/types'
import { useAnnotationState } from './useAnnotationState'

const apiPut = vi.fn()
const apiGet = vi.fn()
vi.mock('../lib/api', () => ({
  ApiError: class extends Error {},
  apiPut: (...args: unknown[]) => apiPut(...args),
  apiGet: (...args: unknown[]) => apiGet(...args),
}))

vi.mock('./useHistory', async (importOriginal) => {
  // useHistory è già collaudato: qui serve solo che esponga l'API reattiva.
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
    points: [[0, 0], [10, 10]],
    content: '',
    order_idx: 1,
    confirmed: false,
    prefill_source: null,
    updated_at: '',
  } as unknown as BlockOut
}

beforeEach(() => {
  apiPut.mockReset()
  apiPut.mockResolvedValue({ items: [blockOut(101)] })
})

afterEach(() => cleanup())

describe('useAnnotationState — flush e cambio pagina', () => {
  it('una modifica rende lo stato sporco, flush lo pulisce e salva sulla pagina giusta', async () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))

    expect(result.current.dirty).toBe(false)
    expect(result.current.getDirty()).toBe(false)

    act(() => {
      result.current.addBlock({
        kind: 'rect',
        points: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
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

  it('flush su stato pulito non chiama il server', async () => {
    const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
    await act(async () => {
      await result.current.flush()
    })
    expect(apiPut).not.toHaveBeenCalled()
  })

  it('il cambio pagina dopo flush non perde le modifiche né le attribuisce alla pagina nuova', async () => {
    const initial = page(1)
    const { result, rerender } = renderHook(
      ({ p }: { p: PageItem }) => useAnnotationState(p, 1, []),
      { initialProps: { p: initial } },
    )

    act(() => {
      result.current.addBlock({
        kind: 'rect',
        points: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
        label: 'Text',
      })
    })

    // È la sequenza della UI: flush esplicito, poi cambio pagina.
    await act(async () => {
      await result.current.flush()
    })
    rerender({ p: page(2) })

    // L'unico PUT va alla pagina 1: nessun salvataggio tardivo sulla 2.
    expect(apiPut).toHaveBeenCalledTimes(1)
    expect(apiPut).toHaveBeenCalledWith('/pages/1/annotations', expect.anything())
  })

  it('lo smontaggio con lavoro sporco salva in emergenza', async () => {
    const { result, unmount } = renderHook(() => useAnnotationState(page(3), 1, []))
    act(() => {
      result.current.addBlock({
        kind: 'rect',
        points: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
        label: 'Text',
      })
    })
    unmount()
    // Fire-and-forget: il PUT parte, anche se nessuno lo attende più.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(apiPut).toHaveBeenCalledWith('/pages/3/annotations', expect.anything())
  })
})

it('flush fallito conserva il lavoro locale e segnala che non si può navigare', async () => {
  apiPut.mockRejectedValue(new Error('offline'))
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() => result.current.addBlock({ kind: 'rect', label: 'Text', points: [{ x: 0, y: 0 }, { x: 20, y: 20 }] }))
  await act(async () => { await expect(result.current.flush()).rejects.toThrow() })
  expect(result.current.getDirty()).toBe(true)
  expect(result.current.blocks).toHaveLength(1)
})

it('una modifica durante una risposta lenta resta sporca e viene salvata dalla successiva flush', async () => {
  let finish!: (value: unknown) => void
  apiPut.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() => result.current.addBlock({ kind: 'rect', label: 'Text', points: [{ x: 0, y: 0 }, { x: 20, y: 20 }] }))
  const id = result.current.blocks[0].id
  let first!: Promise<void>
  act(() => { first = result.current.saveNow() })
  act(() => result.current.setBlockContent(id, 'Aurora corrected'))
  await act(async () => { finish({ items: [blockOut(101)], annotation_revision: 1, assigned_ids: [101] }); await first })
  expect(result.current.getDirty()).toBe(true)
  await act(async () => { await result.current.flush() })
  expect(apiPut.mock.calls[1][1].items[0]).toMatchObject({ id: 101, content: 'Aurora corrected' })
  expect(result.current.getDirty()).toBe(false)
})

it('le scorciatoie annunciate Poligono e Panoramica funzionano', () => {
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' })))
  expect(result.current.tool).toBe('polygon')
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' })))
  expect(result.current.tool).toBe('pan')
})

it("la lettura di un modello entra in un solo passo di undo: riscrive, toglie e aggiunge", () => {
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() => result.current.addBlock({ kind: 'rect', label: 'Text', points: [{ x: 0, y: 0 }, { x: 20, y: 20 }] }))
  act(() => result.current.addBlock({ kind: 'rect', label: 'Text', points: [{ x: 0, y: 30 }, { x: 20, y: 50 }] }))
  const [first, second] = result.current.blocks.map((b) => b.id)
  act(() => result.current.applyReading({
    patch: [{ id: first, label: 'Title', content: 'Arrivi' }],
    remove: [second],
    add: [{ label: 'Note', content: 'Fonte', points: [{ x: 0, y: 60 }, { x: 20, y: 70 }] }],
  }))
  expect(result.current.blocks.map((b) => [b.label, b.content])).toEqual([['Title', 'Arrivi'], ['Note', 'Fonte']])
  expect(result.current.selectedId).toBe(result.current.blocks[1].id)
  act(() => result.current.undo())
  expect(result.current.blocks.map((b) => b.id)).toEqual([first, second])
})

it('addBlock, moveBlock e reorderReset mantengono orderIdx contiguo da 1', () => {
  const { result } = renderHook(() => useAnnotationState(page(1), 1, []))
  act(() => {
    result.current.addBlock({ kind: 'rect', label: 'Text', points: [{ x: 0, y: 10 }, { x: 20, y: 20 }] })
    result.current.addBlock({ kind: 'rect', label: 'Title', points: [{ x: 0, y: 0 }, { x: 20, y: 8 }] })
  })
  expect(result.current.blocks.map((b) => b.orderIdx)).toEqual([1, 2])
  const firstId = result.current.blocks[0].id
  act(() => result.current.moveBlock(firstId, 1))
  expect([...result.current.blocks].sort((a, b) => (a.orderIdx ?? 0) - (b.orderIdx ?? 0)).map((b) => [b.label, b.orderIdx])).toEqual([['Title', 1], ['Text', 2]])
  act(() => result.current.reorderReset())
  expect([...result.current.blocks].sort((a, b) => (a.orderIdx ?? 0) - (b.orderIdx ?? 0)).map((b) => [b.label, b.orderIdx])).toEqual([['Title', 1], ['Text', 2]])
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
      for (const item of body.items) if (item.id != null && !rows.has(item.id)) throw new Error(`409: ${item.id}`)
      const assigned = body.items.map((item) => item.id ?? ++next)
      rows = new Set(assigned)
      for (const id of grids.keys()) if (!rows.has(id)) grids.delete(id)
      return { items: assigned.map(blockOut), assigned_ids: assigned, annotation_revision: 1 }
    })
    return { count: () => rows.size, grids }
  }
  const rect = { kind: 'rect' as const, label: 'Text', points: [{ x: 0, y: 0 }, { x: 20, y: 20 }] }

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
      down && path.startsWith('/blocks/') ? Promise.reject(new Error('offline')) : write(path, body))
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
