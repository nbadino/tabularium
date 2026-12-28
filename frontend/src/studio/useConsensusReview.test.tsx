// @vitest-environment jsdom
/**
 * Consensus review keyboard shortcuts respect the shared studio shortcut preference
 * (single-key, Alt modifier mode including macOS Option key codes, and disabled mode).
 */

import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageItem } from '../lib/types'
import { TestQueryProvider } from '../test/queryWrapper'
import type { PageConsensus } from './consensus'
import { useConsensusReview } from './useConsensusReview'
import {
  SHORTCUTS_STORAGE_KEY,
  StudioShortcutsProvider,
  useStudioShortcuts,
} from './useStudioShortcuts'

const apiGet = vi.fn()
const apiPost = vi.fn()
vi.mock('../lib/api', () => ({
  apiGet: (...args: unknown[]) => apiGet(...args),
  apiPost: (...args: unknown[]) => apiPost(...args),
}))
vi.mock('../app/confirm', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(true),
}))

const samplePage: PageItem = {
  id: 1,
  project_id: 1,
  rel_path: 'p1.png',
  abs_path: '/tmp/p1.png',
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

const sampleConsensus: PageConsensus = {
  run_id: 7,
  models: [
    {
      key: 'p1',
      profile_id: 1,
      name: 'Model A',
      adapter_id: 'a',
      model_name: 'a',
      state: 'finished',
      error: null,
    },
    {
      key: 'p2',
      profile_id: 2,
      name: 'Model B',
      adapter_id: 'b',
      model_name: 'b',
      state: 'finished',
      error: null,
    },
  ],
  outputs: {
    p1: [
      {
        label: 'Text',
        points: [
          [0, 0],
          [100, 20],
        ],
        content: 'First reading',
      },
      {
        label: 'Text',
        points: [
          [0, 40],
          [100, 60],
        ],
        content: 'Second reading',
      },
    ],
    p2: [
      {
        label: 'Text',
        points: [
          [0, 0],
          [100, 20],
        ],
        content: 'Alt reading',
      },
      {
        label: 'Text',
        points: [
          [0, 40],
          [100, 60],
        ],
        content: 'Other reading',
      },
    ],
  },
  comparison: {
    models: ['p1', 'p2'],
    agreement: 0.5,
    conventions: {},
    clusters: [
      {
        id: 0,
        members: { p1: 0, p2: 0 },
        parts: { p1: [0], p2: [0] },
        split: false,
        label: 'Text',
        labels: { p1: 'Text', p2: 'Text' },
        bbox: [0, 0, 100, 20],
        text: 0.4,
        text_raw: 0.4,
        text_kind: 'text',
        conventions: [],
        layout: 0,
        label_agree: true,
        missing: [],
        score: 0.4,
        table: null,
      },
      {
        id: 1,
        members: { p1: 1, p2: 1 },
        parts: { p1: [1], p2: [1] },
        split: false,
        label: 'Text',
        labels: { p1: 'Text', p2: 'Text' },
        bbox: [0, 40, 100, 60],
        text: 0.5,
        text_raw: 0.5,
        text_kind: 'text',
        conventions: [],
        layout: 0,
        label_agree: true,
        missing: [],
        score: 0.5,
        table: null,
      },
    ],
  },
}

function makeSetup() {
  const applyReading = vi.fn().mockReturnValue(1)
  const setSelectedId = vi.fn()
  const blocks = {
    ann: {
      blocks: [
        {
          id: 'b1',
          serverId: 10,
          kind: 'rect' as const,
          label: 'Text',
          content: 'Mine',
          points: [
            { x: 0, y: 0 },
            { x: 100, y: 20 },
          ],
          orderIdx: 1,
          confirmed: false,
        },
      ],
      applyReading,
      setSelectedId,
    },
    drafts: [],
    setDrafts: vi.fn(),
    patchDraft: vi.fn(),
    patchBlock: vi.fn(),
    draftEdits: { flush: vi.fn(), dirty: false },
    tableVersions: {},
    bumpTable: vi.fn(),
    apply: vi.fn(),
    refresh: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    dirty: false,
  }
  const drafts = {
    setContent: vi.fn(),
    setLabel: vi.fn(),
    setGrid: vi.fn(),
    saveGrid: vi.fn(),
    setConfirmed: vi.fn(),
    reject: vi.fn(),
  }
  const remote = { adopt: vi.fn() }
  const onRemoved = vi.fn()
  const onError = vi.fn()
  const open = {
    page: samplePage,
    projectId: 1 as number | '',
    ratio: 1,
    pageIdRef: { current: 1 },
  }
  return { open, blocks, drafts, remote, onRemoved, onError, applyReading }
}

beforeEach(() => {
  localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
  apiGet.mockReset()
  apiPost.mockReset()
  apiGet.mockImplementation(async (path: string) => {
    if (path.includes('/consensus/decisions')) return { decisions: [] }
    return sampleConsensus
  })
  apiPost.mockResolvedValue({
    decision: {
      id: 1,
      cluster_key: '0',
      kind: 'keep',
      model_key: null,
      comment: '',
      created_at: '2026-01-01T00:00:00',
      username: 'u',
    },
  })
})

afterEach(() => {
  cleanup()
  localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
})

const wrapper = ({ children }: { children: ReactNode }) => (
  <TestQueryProvider>
    <StudioShortcutsProvider>{children}</StudioShortcutsProvider>
  </TestQueryProvider>
)

async function mountReview() {
  const deps = makeSetup()
  const hook = renderHook(
    () => ({
      review: useConsensusReview({
        open: deps.open,
        blocks: deps.blocks as never,
        drafts: deps.drafts as never,
        remote: deps.remote,
        onRemoved: deps.onRemoved,
        onError: deps.onError,
      }),
      shortcuts: useStudioShortcuts(),
    }),
    { wrapper },
  )
  act(() => hook.result.current.review.setOn(true))
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
  act(() => hook.result.current.review.select(0))
  return { ...hook, deps }
}

describe('useConsensusReview keyboard shortcuts', () => {
  it('handles bare n, 1, x, a keys when single-key mode is active', async () => {
    const { result, deps } = await mountReview()

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n' })))
    expect(result.current.review.selected).toBe(1)

    act(() => result.current.review.select(0))
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: '1' })))
    expect(deps.applyReading).toHaveBeenCalledTimes(1)

    act(() => result.current.review.select(0))
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' })))
    expect(deps.applyReading).toHaveBeenCalledTimes(2)

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
      await Promise.resolve()
    })
    expect(apiPost).toHaveBeenCalled()
  })

  it('ignores bare n, 1-6, x, a keys when single-key shortcuts are disabled', async () => {
    const { result, deps } = await mountReview()
    act(() => result.current.shortcuts.setMode('disabled'))

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    })
    expect(result.current.review.selected).toBe(0)
    expect(deps.applyReading).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('requires Alt modifier in modifier mode and supports macOS Option event.code', async () => {
    const { result, deps } = await mountReview()
    act(() => result.current.shortcuts.setMode('modifier'))

    // Bare keys do nothing in modifier mode
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    })
    expect(result.current.review.selected).toBe(0)
    expect(deps.applyReading).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()

    // Alt+N (macOS Option dead-key output with code KeyN)
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '˜', code: 'KeyN', altKey: true })),
    )
    expect(result.current.review.selected).toBe(1)

    // Alt+1 (macOS Option output with code Digit1)
    act(() => result.current.review.select(0))
    act(() =>
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '¡', code: 'Digit1', altKey: true }),
      ),
    )
    expect(deps.applyReading).toHaveBeenCalledTimes(1)

    // Alt+X
    act(() => result.current.review.select(0))
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '≈', code: 'KeyX', altKey: true })),
    )
    expect(deps.applyReading).toHaveBeenCalledTimes(2)

    // Alt+A
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'å', code: 'KeyA', altKey: true }))
      await Promise.resolve()
    })
    expect(apiPost).toHaveBeenCalled()
  })
})
