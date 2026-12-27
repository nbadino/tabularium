// @vitest-environment jsdom
/**
 * Polling invariants for TanStack React Query migration:
 * - Hidden browser tabs pause all scheduled polls and trigger one catch-up fetch on visibility return.
 * - Mounting ActiveRunsIndicator and ProjectsPage together shares one `/recognition-runs` stream.
 * - Slow responses exceeding the polling interval never overlap in-flight requests.
 * - Unmounting a polling view aborts the in-flight AbortSignal.
 * - Idle panels stop rapid 2s–4s polling when no active task or run exists.
 */

import { focusManager } from '@tanstack/react-query'
import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModalPanel } from '../app/cloud/ModalPanel'
import { ConfirmProvider } from '../app/confirm'
import { LocalSetup } from '../app/models/LocalSetup'
import type { ModelItem } from '../app/models/registry'
import { ActiveRunsIndicator } from '../app/RunControls'
import ProjectsPage from '../pages/ProjectsPage'
import { createTestQueryClient, TestQueryProvider } from '../test/queryWrapper'
import type { RecognitionRun } from './types'

const apiMock = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
}))

vi.mock('./api', () => apiMock)
vi.mock('../app/auth', () => ({
  useCanAdminister: () => false,
  useAuth: () => ({ enabled: false, user: null }),
}))

const activeRun = (over: Partial<RecognitionRun> = {}): RecognitionRun => ({
  id: 5,
  project_id: 1,
  state: 'running',
  engine: 'model',
  mode: 'replace_drafts',
  model_mode: 'native',
  model_name: 'm',
  adapter_id: 'a',
  provider: 'local',
  endpoint: null,
  stop_policy: 'none',
  total_pages: 10,
  completed_pages: 3,
  succeeded_pages: 3,
  failed_pages: 0,
  error: null,
  created_at: '2026-10-17T08:00:00Z',
  started_at: null,
  heartbeat_at: null,
  ended_at: null,
  paused: false,
  ...over,
})

const idleModel: ModelItem = {
  adapter_id: 'indra-lloyds',
  display_name: "Indra · Lloyd's registers",
  tasks: ['table'],
  table_format: 'otsl',
  hf_repo: '',
  approx_size_gb: 0.02,
  license_note: '',
  train_toolchain: 'none',
  serve_backend: 'indra-native',
  maturity: 'experimental',
  supports_native: true,
  supports_two_stage: false,
  supports_end2end: false,
  export_ready: false,
  local_serve_ready: true,
  local: { runnable: true, runtime: 'onnxruntime', reason: null, mlx_repo: null },
  cloud_serve_ready: false,
  vast_serve_ready: false,
  cloud_template: null,
  download_only: false,
  downloadable: false,
  installed: true,
  downloading: false,
  expected_bytes: null,
  path: null,
  size_bytes: 0,
  state: 'ready',
  error: null,
  vram_warning: null,
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  })
  window.dispatchEvent(new Event('visibilitychange'))
}

async function flushTimers(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('React Query polling guards', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setVisibility('visible')
    focusManager.setFocused(undefined)
    apiMock.apiGet.mockReset()
    apiMock.apiPost.mockReset()
  })

  afterEach(() => {
    cleanup()
    setVisibility('visible')
    focusManager.setFocused(undefined)
    vi.useRealTimers()
  })

  it('pauses scheduled polls when document.visibilityState is hidden and triggers one catch-up fetch on visible', async () => {
    apiMock.apiGet.mockResolvedValue({ items: [activeRun()] })
    const client = createTestQueryClient()

    render(
      <TestQueryProvider client={client}>
        <MemoryRouter>
          <ActiveRunsIndicator />
        </MemoryRouter>
      </TestQueryProvider>,
    )

    await flushTimers(100)
    expect(apiMock.apiGet).toHaveBeenCalledTimes(1)

    // Visible: polls every 4s while a run is active.
    await flushTimers(4000)
    expect(apiMock.apiGet).toHaveBeenCalledTimes(2)

    // Hidden: zero scheduled polls across multiple intervals (20s = 5 intervals).
    act(() => setVisibility('hidden'))
    await flushTimers(20_000)
    expect(apiMock.apiGet).toHaveBeenCalledTimes(2)

    // Returning to visible triggers exactly one immediate catch-up fetch.
    await act(async () => {
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(apiMock.apiGet).toHaveBeenCalledTimes(3)
  })

  it('deduplicates GET /recognition-runs when ActiveRunsIndicator and ProjectsPage are mounted together', async () => {
    apiMock.apiGet.mockImplementation(async (path: string) => {
      if (path === '/recognition-runs') return { items: [activeRun()] }
      if (path === '/projects') {
        return {
          items: [{ id: 1, name: 'Archive', pages_count: 10, created_at: '2026-10-17 08:00:00' }],
        }
      }
      return { items: [] }
    })
    const client = createTestQueryClient()

    render(
      <TestQueryProvider client={client}>
        <MemoryRouter>
          <ActiveRunsIndicator />
          <ProjectsPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )

    const runCalls = () =>
      apiMock.apiGet.mock.calls.filter(([path]) => path === '/recognition-runs').length

    await flushTimers(100)
    expect(runCalls()).toBe(1)

    // One 4s tick produces 1 shared `/recognition-runs` request instead of 2.
    await flushTimers(4000)
    expect(runCalls()).toBe(2)

    // Another 4s tick produces 1 more shared request (total 3, not 6).
    await flushTimers(4000)
    expect(runCalls()).toBe(3)
  })

  it('does not trigger overlapping requests when a response exceeds the polling interval and aborts on unmount', async () => {
    let callCount = 0
    let secondSignal: AbortSignal | undefined
    let resolveSecond: ((value: { items: RecognitionRun[] }) => void) | undefined

    apiMock.apiGet.mockImplementation((_path: string, options?: { signal?: AbortSignal }) => {
      callCount += 1
      if (callCount === 1) {
        return Promise.resolve({ items: [activeRun()] })
      }
      secondSignal = options?.signal
      return new Promise<{ items: RecognitionRun[] }>((resolve) => {
        resolveSecond = resolve
      })
    })
    const client = createTestQueryClient()

    const { unmount } = render(
      <TestQueryProvider client={client}>
        <MemoryRouter>
          <ActiveRunsIndicator />
        </MemoryRouter>
      </TestQueryProvider>,
    )

    await flushTimers(100)
    expect(callCount).toBe(1)

    // At 4s, the second fetch starts and remains pending.
    await flushTimers(4000)
    expect(callCount).toBe(2)
    expect(secondSignal?.aborted).toBe(false)

    // Advance 16s (4 more intervals) while the second request is still in flight: no overlapping fetch!
    await flushTimers(16_000)
    expect(callCount).toBe(2)

    // Unmounting aborts the in-flight AbortSignal.
    unmount()
    expect(secondSignal?.aborted).toBe(true)

    // Clean up pending promise.
    resolveSecond?.({ items: [] })
  })

  it('stops rapid polling in idle ActiveRunsIndicator, LocalSetup, and ModalPanel', async () => {
    apiMock.apiGet.mockImplementation(async (path: string) => {
      if (path === '/recognition-runs') return { items: [activeRun({ state: 'finished' })] }
      if (path === '/models/serve/status')
        return { running: false, adapter_id: null, port: null, pid: null, error: null }
      if (path === '/models/huggingface/auth') return { state: 'disconnected' }
      if (path.startsWith('/system/cloud/modal')) {
        return {
          cli: true,
          token: true,
          templates: [],
          template: 'monkeyocrv2',
          endpoint: null,
          task: null,
        }
      }
      return {}
    })
    const client = createTestQueryClient()

    render(
      <TestQueryProvider client={client}>
        <MemoryRouter>
          <ConfirmProvider>
            <ActiveRunsIndicator />
            <LocalSetup model={idleModel} onChanged={vi.fn(async () => {})} />
            <ModalPanel
              adapterId="monkeyocrv2-parsing"
              modelLabel="MonkeyOCRv2"
              onSaved={() => {}}
            />
          </ConfirmProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    )

    await flushTimers(100)
    const initialCounts = {
      runs: apiMock.apiGet.mock.calls.filter(([p]) => p === '/recognition-runs').length,
      serve: apiMock.apiGet.mock.calls.filter(([p]) => p === '/models/serve/status').length,
      hf: apiMock.apiGet.mock.calls.filter(([p]) => p === '/models/huggingface/auth').length,
      modal: apiMock.apiGet.mock.calls.filter(([p]) => String(p).startsWith('/system/cloud/modal'))
        .length,
    }
    expect(initialCounts).toEqual({ runs: 1, serve: 1, hf: 1, modal: 1 })

    // Advance 30 seconds while idle: none of these panels should rapidly re-poll.
    await flushTimers(30_000)
    expect(apiMock.apiGet.mock.calls.filter(([p]) => p === '/recognition-runs').length).toBe(1)
    expect(apiMock.apiGet.mock.calls.filter(([p]) => p === '/models/serve/status').length).toBe(1)
    expect(apiMock.apiGet.mock.calls.filter(([p]) => p === '/models/huggingface/auth').length).toBe(
      1,
    )
    expect(
      apiMock.apiGet.mock.calls.filter(([p]) => String(p).startsWith('/system/cloud/modal')).length,
    ).toBe(1)
  })
})
