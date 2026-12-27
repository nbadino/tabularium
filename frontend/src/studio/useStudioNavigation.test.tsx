// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useSearchParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiGet } from '../lib/api'
import { loadImageSize, type PixelSize } from '../lib/coords'
import type { BlockOut, PageItem, Project } from '../lib/types'
import { useOpenPage } from './useOpenPage'
import { useStudioNavigation } from './useStudioNavigation'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(),
}))

vi.mock('../lib/coords', async (original) => ({
  ...(await original<object>()),
  loadImageSize: vi.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const makeProject = (id: number): Project => ({
  id,
  name: `Project ${id}`,
  owner_id: 1,
  root_dir: '/data',
  archive_dir: null,
  settings_json: {},
  pages_count: 3,
  approved_pages: 0,
  to_check_pages: 0,
  cover_page_id: 1,
  last_activity_at: '2026-01-01T00:00:00Z',
  created_at: '2026-01-01T00:00:00Z',
  owner_name: 'admin',
  members_count: 1,
})

const makePage = (id: number, extra: Partial<PageItem> = {}): PageItem => ({
  id,
  project_id: 1,
  rel_path: `scans/p${id}.png`,
  source_kind: 'image',
  pdf_page: null,
  width: 1000,
  height: 2000,
  issue_date: null,
  issue_no: null,
  page_no: String(id),
  page_type: null,
  status: 'new',
  annotation_revision: 1,
  created_at: '2026-01-01T00:00:00Z',
  blocks: 1,
  drafts: 0,
  work: null,
  ...extra,
})

const makeBlock = (id: number): BlockOut =>
  ({
    id,
    label: 'Text',
    kind: 'rect',
    points: [
      [10, 20],
      [100, 80],
    ],
    content: `block ${id}`,
    order_idx: 0,
    confirmed: true,
    prefill_source: null,
  }) as BlockOut

function makeMockBlocks() {
  return {
    ann: {
      blocks: [],
      reset: vi.fn(),
      setActiveLabel: vi.fn(),
      setSelectedId: vi.fn(),
    },
    drafts: [],
    setDrafts: vi.fn(),
    flush: vi.fn(async () => {}),
    apply: vi.fn(
      async (
        _p: PageItem,
        _r: number,
        pending?: Promise<{ items: BlockOut[]; annotation_revision?: number }>,
      ) => {
        if (pending) await pending
      },
    ),
  } as any
}

describe('useStudioNavigation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    window.localStorage.clear()
  })

  it('dispatches project pages, page annotations, and page preview concurrently on deep-linked Studio mount', async () => {
    const projectReq = deferred<Project>()
    const pagesReq = deferred<{ items: PageItem[] }>()
    const labelsReq = deferred<{ labels: Array<{ name: string; color: string }> }>()
    const queueReq = deferred<{ items: Array<{ id: number; reason: string }> }>()
    const sumsReq = deferred<{ pages: Record<string, unknown> }>()
    const annReq = deferred<{ items: BlockOut[]; annotation_revision: number }>()
    const previewReq = deferred<PixelSize>()

    vi.mocked(apiGet).mockImplementation((path: string) => {
      if (path === '/projects/1') return projectReq.promise
      if (path === '/projects/1/pages') return pagesReq.promise
      if (path === '/projects/1/labels') return labelsReq.promise
      if (path === '/projects/1/annotation-queue?limit=1') return queueReq.promise
      if (path === '/projects/1/sum-failures') return sumsReq.promise
      if (path === '/pages/2/annotations') return annReq.promise
      throw new Error(`Unexpected apiGet(${path})`)
    })
    vi.mocked(loadImageSize).mockImplementation((url: string) => {
      if (url === '/api/pages/2/preview') return previewReq.promise
      throw new Error(`Unexpected loadImageSize(${url})`)
    })

    const blocks = makeMockBlocks()
    const onError = vi.fn()
    let latestOpen!: ReturnType<typeof useOpenPage>

    function Probe() {
      latestOpen = useOpenPage()
      useStudioNavigation({
        open: latestOpen,
        blocks,
        onLeavePage: vi.fn(),
        onError,
      })
      return null
    }

    render(
      <MemoryRouter initialEntries={['/progetti/1/studio?page=2']}>
        <Routes>
          <Route path="/progetti/:id/studio" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

    // Before /projects/1/pages resolves, all project + deep-linked page fetches are already in flight.
    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith('/projects/1')
      expect(apiGet).toHaveBeenCalledWith('/projects/1/pages')
      expect(apiGet).toHaveBeenCalledWith('/pages/2/annotations')
      expect(loadImageSize).toHaveBeenCalledWith('/api/pages/2/preview')
    })

    // Resolve all requests and verify prefetched preview & annotations are applied without duplicate calls.
    const page2 = makePage(2)
    await act(async () => {
      projectReq.resolve(makeProject(1))
      pagesReq.resolve({ items: [makePage(1), page2] })
      labelsReq.resolve({ labels: [{ name: 'Text', color: '#111' }] })
      queueReq.resolve({ items: [] })
      sumsReq.resolve({ pages: {} })
      previewReq.resolve({ w: 500, h: 1000 })
      annReq.resolve({ items: [makeBlock(21)], annotation_revision: 3 })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(latestOpen.page?.id).toBe(2)
      expect(latestOpen.previewSize).toEqual({ w: 500, h: 1000 })
      expect(blocks.apply).toHaveBeenCalledTimes(1)
    })

    expect(vi.mocked(apiGet).mock.calls.filter(([p]) => p === '/pages/2/annotations')).toHaveLength(
      1,
    )
    expect(
      vi.mocked(loadImageSize).mock.calls.filter(([u]) => u === '/api/pages/2/preview'),
    ).toHaveLength(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it('discards prefetched data cleanly when the requested page is absent from the resolved page list', async () => {
    const pagesReq = deferred<{ items: PageItem[] }>()
    const annReq = deferred<{ items: BlockOut[]; annotation_revision: number }>()
    const previewReq = deferred<PixelSize>()

    vi.mocked(apiGet).mockImplementation((path: string) => {
      if (path === '/projects/1') return Promise.resolve(makeProject(1))
      if (path === '/projects/1/pages') return pagesReq.promise
      if (path === '/projects/1/labels')
        return Promise.resolve({ labels: [{ name: 'Text', color: '#111' }] })
      if (path === '/projects/1/annotation-queue?limit=1') return Promise.resolve({ items: [] })
      if (path === '/projects/1/sum-failures') return Promise.resolve({ pages: {} })
      if (path === '/pages/999/annotations') return annReq.promise
      throw new Error(`Unexpected apiGet(${path})`)
    })
    vi.mocked(loadImageSize).mockReturnValue(previewReq.promise)

    const blocks = makeMockBlocks()
    const onError = vi.fn()
    let latestOpen!: ReturnType<typeof useOpenPage>

    function Probe() {
      latestOpen = useOpenPage()
      useStudioNavigation({
        open: latestOpen,
        blocks,
        onLeavePage: vi.fn(),
        onError,
      })
      return null
    }

    render(
      <MemoryRouter initialEntries={['/progetti/1/studio?page=999']}>
        <Routes>
          <Route path="/progetti/:id/studio" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/pages/999/annotations'))

    // Resolve pages without page 999, then reject the discarded prefetch promises.
    await act(async () => {
      pagesReq.resolve({ items: [makePage(1), makePage(2)] })
      await Promise.resolve()
    })
    await act(async () => {
      previewReq.reject(new Error('404 image'))
      annReq.reject(new Error('404 annotations'))
      await Promise.resolve()
    })

    await waitFor(() => expect(latestOpen.pages).toHaveLength(2))
    expect(latestOpen.page).toBeNull()
    expect(latestOpen.previewSize).toEqual({ w: 0, h: 0 })
    expect(blocks.apply).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('discards prefetched data cleanly when the target page changes before resolution', async () => {
    const pagesReq = deferred<{ items: PageItem[] }>()
    const ann2Req = deferred<{ items: BlockOut[]; annotation_revision: number }>()
    const preview2Req = deferred<PixelSize>()

    vi.mocked(apiGet).mockImplementation((path: string) => {
      if (path === '/projects/1') return Promise.resolve(makeProject(1))
      if (path === '/projects/1/pages') return pagesReq.promise
      if (path === '/projects/1/labels')
        return Promise.resolve({ labels: [{ name: 'Text', color: '#111' }] })
      if (path === '/projects/1/annotation-queue?limit=1') return Promise.resolve({ items: [] })
      if (path === '/projects/1/sum-failures') return Promise.resolve({ pages: {} })
      if (path === '/pages/2/annotations') return ann2Req.promise
      if (path === '/pages/3/annotations')
        return Promise.resolve({ items: [makeBlock(31)], annotation_revision: 2 })
      throw new Error(`Unexpected apiGet(${path})`)
    })
    vi.mocked(loadImageSize).mockImplementation((url: string) => {
      if (url === '/api/pages/2/preview') return preview2Req.promise
      if (url === '/api/pages/3/preview') return Promise.resolve({ w: 640, h: 1280 })
      throw new Error(`Unexpected loadImageSize(${url})`)
    })

    const blocks = makeMockBlocks()
    const onError = vi.fn()
    let latestOpen!: ReturnType<typeof useOpenPage>
    let setParams!: ReturnType<typeof useSearchParams>[1]

    function Probe() {
      const [, sp] = useSearchParams()
      setParams = sp
      latestOpen = useOpenPage()
      useStudioNavigation({
        open: latestOpen,
        blocks,
        onLeavePage: vi.fn(),
        onError,
      })
      return null
    }

    render(
      <MemoryRouter initialEntries={['/progetti/1/studio?page=2']}>
        <Routes>
          <Route path="/progetti/:id/studio" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/pages/2/annotations'))

    // User switches target page to 3 before /projects/1/pages resolves.
    act(() => {
      setParams({ page: '3' })
    })

    await act(async () => {
      pagesReq.resolve({ items: [makePage(1), makePage(2), makePage(3)] })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(latestOpen.page?.id).toBe(3)
      expect(latestOpen.previewSize).toEqual({ w: 640, h: 1280 })
    })

    // Late resolution of the superseded page 2 prefetch must not overwrite page 3 state.
    await act(async () => {
      preview2Req.resolve({ w: 111, h: 222 })
      ann2Req.resolve({ items: [makeBlock(21)], annotation_revision: 1 })
      await Promise.resolve()
    })

    expect(latestOpen.page?.id).toBe(3)
    expect(latestOpen.previewSize).toEqual({ w: 640, h: 1280 })
    expect(onError).not.toHaveBeenCalled()
  })

  it('preserves default page selection order (isMine then first page) when ?page= is omitted', async () => {
    vi.mocked(apiGet).mockImplementation((path: string) => {
      if (path === '/projects/1') return Promise.resolve(makeProject(1))
      if (path === '/projects/1/pages') {
        return Promise.resolve({
          items: [
            makePage(1),
            makePage(2, { work: { assignee_id: 1, can_submit: true, can_review: false } as any }),
          ],
        })
      }
      if (path === '/projects/1/labels')
        return Promise.resolve({ labels: [{ name: 'Text', color: '#111' }] })
      if (path === '/projects/1/annotation-queue?limit=1') return Promise.resolve({ items: [] })
      if (path === '/projects/1/sum-failures') return Promise.resolve({ pages: {} })
      if (path === '/pages/2/annotations')
        return Promise.resolve({ items: [], annotation_revision: 1 })
      throw new Error(`Unexpected apiGet(${path})`)
    })
    vi.mocked(loadImageSize).mockResolvedValue({ w: 500, h: 1000 })

    const blocks = makeMockBlocks()
    let latestOpen!: ReturnType<typeof useOpenPage>

    function Probe() {
      latestOpen = useOpenPage()
      useStudioNavigation({
        open: latestOpen,
        blocks,
        onLeavePage: vi.fn(),
        onError: vi.fn(),
      })
      return null
    }

    render(
      <MemoryRouter initialEntries={['/progetti/1/studio']}>
        <Routes>
          <Route path="/progetti/:id/studio" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(latestOpen.page?.id).toBe(2))
    expect(apiGet).not.toHaveBeenCalledWith('/pages/1/annotations')
  })
})
