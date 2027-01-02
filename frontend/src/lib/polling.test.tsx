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
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModalPanel } from '../app/cloud/ModalPanel'
import { ConfirmProvider } from '../app/confirm'
import IiifImportDialog from '../app/IiifImportDialog'
import { setInference } from '../app/inference'
import { LocalSetup } from '../app/models/LocalSetup'
import type { ModelItem } from '../app/models/registry'
import { ActiveRunsIndicator } from '../app/RunControls'
import { setLocale } from '../i18n'
import EvaluationPage from '../pages/EvaluationPage'
import ProjectsPage from '../pages/ProjectsPage'
import ReviewQueuePage from '../pages/ReviewQueuePage'
import TrainingPage from '../pages/TrainingPage'
import { BASE_CFG } from '../pages/training/presets'
import TrainingConfigForm from '../pages/training/TrainingConfigForm'
import TrainingDashboard from '../pages/training/TrainingDashboard'
import TrainingStatusPanel from '../pages/training/TrainingStatusPanel'
import { usePageConsensus } from '../studio/usePageConsensus'
import { createTestQueryClient, TestQueryProvider } from '../test/queryWrapper'
import type { AutoTrainingJob, PageItem, RecognitionRun, TrainingStatus } from './types'

const apiMock = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
}))

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>()
  return {
    ...actual,
    ...apiMock,
  }
})
vi.mock('../app/auth', () => ({
  useCanAdminister: () => false,
  useAuth: () => ({ enabled: false, user: null, phase: 'ready' }),
}))
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AreaChart: ({ children }: { children: React.ReactNode }) => (
    <svg aria-hidden="true">{children}</svg>
  ),
  Area: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null,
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
  display_name: "Indra — Lloyd's registers",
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
    setLocale('en')
    setVisibility('visible')
    focusManager.setFocused(undefined)
    window.localStorage.clear()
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

  it('pauses ReviewQueuePage 500ms polling when hidden, catches up on visible, and aborts on unmount', async () => {
    let queueCalls = 0
    let pendingSignal: AbortSignal | undefined
    apiMock.apiGet.mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path.startsWith('/projects/5/review-queue')) {
        queueCalls += 1
        if (queueCalls <= 3) {
          return Promise.resolve({ items: [], comparing: 2, unread: 0, done: 0 })
        }
        pendingSignal = options?.signal
        return new Promise(() => {})
      }
      return Promise.resolve({})
    })
    const client = createTestQueryClient()

    const { unmount } = render(
      <TestQueryProvider client={client}>
        <MemoryRouter initialEntries={['/progetti/5/revisione']}>
          <ConfirmProvider>
            <Routes>
              <Route path="/progetti/:id/revisione" element={<ReviewQueuePage />} />
            </Routes>
          </ConfirmProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    )

    await flushTimers(100)
    expect(queueCalls).toBe(1)

    await flushTimers(500)
    expect(queueCalls).toBe(2)

    // Hidden: zero scheduled polls across 2.5s (5 intervals).
    act(() => setVisibility('hidden'))
    await flushTimers(2500)
    expect(queueCalls).toBe(2)

    // Visible: triggers 1 catch-up fetch, then next interval starts a pending fetch.
    await act(async () => {
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(queueCalls).toBe(3)

    await flushTimers(500)
    expect(queueCalls).toBe(4)
    expect(pendingSignal?.aborted).toBe(false)

    unmount()
    expect(pendingSignal?.aborted).toBe(true)
  })

  it('pauses EvaluationPage /evaluate/status polling when hidden, catches up on visible, and aborts startLocalModel on unmount', async () => {
    setInference({
      enabled: true,
      available: false,
      url: 'http://127.0.0.1:8000',
      model: 'lightonocr-3',
      adapterId: 'lightonocr-3',
      provider: 'local',
      error: 'offline',
    })

    let statusCalls = 0
    let testCalls = 0
    let lastTestSignal: AbortSignal | undefined
    let holdTest = false

    apiMock.apiGet.mockImplementation((path: string) => {
      if (path === '/projects') return Promise.resolve({ items: [{ id: 1, name: 'P' }] })
      if (path === '/models') {
        return Promise.resolve({
          items: [{ adapter_id: 'lightonocr-3', local: { runnable: true } }],
        })
      }
      if (path === '/projects/1/evaluate/status') {
        statusCalls += 1
        return Promise.resolve({ state: 'running' })
      }
      if (path === '/projects/1/workflow') {
        return Promise.resolve({ total_pages: 2, approved_pages: 2, counts: { approved: 2 } })
      }
      return Promise.resolve({ items: [] })
    })

    apiMock.apiPost.mockImplementation(
      (path: string, _body?: unknown, options?: { signal?: AbortSignal }) => {
        if (path === '/models/lightonocr-3/serve/start') {
          holdTest = true
          return Promise.resolve({ started: true })
        }
        if (path === '/system/inference/test') {
          testCalls += 1
          lastTestSignal = options?.signal
          if (holdTest) {
            return new Promise(() => {})
          }
          return Promise.resolve({
            ok: false,
            url: 'http://127.0.0.1:8000',
            model: 'lightonocr-3',
            models_available: [],
            latency_ms: null,
            error: 'offline',
          })
        }
        return Promise.resolve({})
      },
    )

    const client = createTestQueryClient()
    const { unmount } = render(
      <TestQueryProvider client={client}>
        <MemoryRouter initialEntries={['/progetti/1/fine-tuning/evaluate']}>
          <EvaluationPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )

    await flushTimers(100)
    expect(statusCalls).toBe(1)

    await flushTimers(2000)
    expect(statusCalls).toBe(2)

    // Hidden: zero /evaluate/status polls across 10s.
    act(() => setVisibility('hidden'))
    await flushTimers(10_000)
    expect(statusCalls).toBe(2)

    // Returning to visible triggers 1 catch-up fetch.
    await act(async () => {
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(statusCalls).toBe(3)

    // Trigger startLocalModel and verify unmount aborts testInferenceConnection and stops polling.
    const startBtn = screen.getByRole('button', { name: /Start/i })
    const testCallsBeforeStart = testCalls
    await act(async () => {
      fireEvent.click(startBtn)
      await vi.advanceTimersByTimeAsync(50)
    })

    expect(testCalls).toBe(testCallsBeforeStart + 1)
    expect(lastTestSignal?.aborted).toBe(false)

    unmount()
    expect(lastTestSignal?.aborted).toBe(true)

    const testCallsAtUnmount = testCalls
    await flushTimers(20_000)
    expect(testCalls).toBe(testCallsAtUnmount)
  })

  it('pauses TrainingPage /training/status and /training/auto polling when hidden and aborts on unmount', async () => {
    const activeAutoJob: AutoTrainingJob = {
      id: 'auto-1',
      project_id: 1,
      adapter_id: 'monkeyocrv2-parsing',
      profile: 'monkeyocrv2',
      state: 'renting',
      phase: 'rent',
      message: 'Searching',
      error: null,
      log: '',
      offer: { id: 1, gpu_name: 'RTX 4090', dph_total: 0.5 },
      instance_id: 123,
      host: null,
      port: null,
      run_id: null,
      instance_destroyed: false,
      created_at: '2026-12-26T15:00:00Z',
      updated_at: '2026-12-26T15:01:00Z',
    }
    let statusCalls = 0
    let autoCalls = 0
    let pendingStatusSignal: AbortSignal | undefined
    let holdStatus = false

    apiMock.apiGet.mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path === '/projects') return Promise.resolve({ items: [{ id: 1, name: 'Archive' }] })
      if (path === '/system/gpu') return Promise.resolve({ gpus: [] })
      if (path === '/projects/1/workflow') {
        return Promise.resolve({ total_pages: 5, approved_pages: 5, counts: { approved: 5 } })
      }
      if (path === '/projects/1/training/runs') return Promise.resolve({ items: [] })
      if (path.startsWith('/projects/1/training/status')) {
        statusCalls += 1
        if (holdStatus) {
          pendingStatusSignal = options?.signal
          return new Promise(() => {})
        }
        return Promise.resolve({
          active: true,
          run: { run_id: 'run-1', state: 'running' },
          auto_job: activeAutoJob,
          log_tail: '',
          metrics: [],
          gpu: [],
        } satisfies Partial<TrainingStatus>)
      }
      if (path === '/projects/1/training/auto/auto-1') {
        autoCalls += 1
        return Promise.resolve(activeAutoJob)
      }
      return Promise.resolve({ items: [] })
    })

    const client = createTestQueryClient()
    const { unmount } = render(
      <TestQueryProvider client={client}>
        <MemoryRouter initialEntries={['/progetti/1/fine-tuning/training']}>
          <ConfirmProvider>
            <TrainingPage />
          </ConfirmProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    )

    await flushTimers(100)
    const initialStatusCalls = statusCalls
    expect(initialStatusCalls).toBeGreaterThanOrEqual(1)
    expect(autoCalls).toBe(1)

    await flushTimers(4000)
    expect(statusCalls).toBeGreaterThan(initialStatusCalls)
    expect(autoCalls).toBe(2)

    const statusBeforeHidden = statusCalls
    const autoBeforeHidden = autoCalls

    // Hidden: zero polls for both status (2.5s) and auto (4s) over 20s.
    act(() => setVisibility('hidden'))
    await flushTimers(20_000)
    expect(statusCalls).toBe(statusBeforeHidden)
    expect(autoCalls).toBe(autoBeforeHidden)

    // Visible: triggers 1 catch-up fetch for each.
    holdStatus = true
    await act(async () => {
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(statusCalls).toBe(statusBeforeHidden + 1)
    expect(autoCalls).toBe(autoBeforeHidden + 1)
    expect(pendingStatusSignal?.aborted).toBe(false)

    unmount()
    expect(pendingStatusSignal?.aborted).toBe(true)
  })

  it('pauses TrainingStatusPanel prepare-checkpoint polling when hidden, catches up on visible, and aborts on unmount', async () => {
    let prepareCalls = 0
    let pendingSignal: AbortSignal | undefined

    apiMock.apiGet.mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path.startsWith('/projects/1/training/prepare-checkpoint')) {
        prepareCalls += 1
        if (prepareCalls <= 3) {
          return Promise.resolve({
            job: { state: 'running', phase: 'merge' },
            plan: null,
            model: null,
          })
        }
        pendingSignal = options?.signal
        return new Promise(() => {})
      }
      return Promise.resolve({})
    })

    const client = createTestQueryClient()
    const { unmount } = render(
      <TestQueryProvider client={client}>
        <MemoryRouter>
          <TrainingStatusPanel
            projectId={1}
            status={
              {
                active: false,
                run: { run_id: 'run-1', state: 'finished', checkpoint: null },
                log_tail: '',
                metrics: [],
                gpu: [],
              } as unknown as TrainingStatus
            }
            gpuList={[]}
            state="finished"
            canCleanup={false}
            cleanupArmed={false}
            onCleanup={() => {}}
            runs={[]}
            selectedRunId="run-1"
            onSelectRun={() => {}}
            onResumeRun={() => {}}
          />
        </MemoryRouter>
      </TestQueryProvider>,
    )

    await flushTimers(100)
    expect(prepareCalls).toBe(1)

    await flushTimers(2000)
    expect(prepareCalls).toBe(2)

    act(() => setVisibility('hidden'))
    await flushTimers(10_000)
    expect(prepareCalls).toBe(2)

    await act(async () => {
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(prepareCalls).toBe(3)

    await flushTimers(2000)
    expect(prepareCalls).toBe(4)
    expect(pendingSignal?.aborted).toBe(false)

    unmount()
    expect(pendingSignal?.aborted).toBe(true)
  })

  it('pauses TrainingConfigForm Vast rental polling when hidden, catches up on visible, and aborts on unmount', async () => {
    let instanceCalls = 0
    let pendingSignal: AbortSignal | undefined

    apiMock.apiGet.mockImplementation((path: string) => {
      if (path === '/system/train-recipes') {
        return Promise.resolve({
          items: [
            {
              adapter_id: 'monkeyocrv2-parsing',
              display_name: 'MonkeyOCRv2-Parsing',
              trainable: true,
              script_ready: true,
              maturity: 'verified',
              toolchain: 'ms-swift',
              families: ['table'],
              data_view: 'crops',
              train_types: ['lora'],
              flags: {},
              defaults: {},
              official_notes: [],
            },
          ],
        })
      }
      if (path === '/system/secrets/vast_api_key') return Promise.resolve({ configured: true })
      return Promise.resolve({})
    })

    apiMock.apiPost.mockImplementation(
      (path: string, _body?: unknown, options?: { signal?: AbortSignal }) => {
        if (path === '/system/cloud/vast/instances') return Promise.resolve({ items: [] })
        if (path === '/system/cloud/vast/rent-training') {
          return Promise.resolve({
            ok: true,
            instance_id: 7742,
            offer: { id: 99, gpu_name: 'RTX 4090', dph_total: 0.68 },
            ssh: { user: 'root', python: 'python', train_repo: '/repo' },
          })
        }
        if (path === '/system/cloud/vast/instance') {
          instanceCalls += 1
          if (instanceCalls <= 3) {
            return Promise.resolve({
              id: 7742,
              status: 'loading',
              ssh_ready: false,
              ssh_host: null,
            })
          }
          pendingSignal = options?.signal
          return new Promise(() => {})
        }
        return Promise.resolve({})
      },
    )

    const client = createTestQueryClient()
    const { unmount } = render(
      <TestQueryProvider client={client}>
        <MemoryRouter>
          <ConfirmProvider>
            <TrainingConfigForm
              hideProject
              projects={[{ id: 1, name: 'Demo', archive_dir: '/a', created_at: '' } as never]}
              projectId={1}
              cfg={{ ...BASE_CFG, adapter_id: 'monkeyocrv2-parsing', executor: 'vast' }}
              busy={false}
              isActive={false}
              datasetReady
              stopArmed={false}
              localGpu={false}
              preflight={null}
              preflightLoading={false}
              onProjectChange={() => {}}
              onConfigChange={() => {}}
              onStart={() => {}}
              onStop={() => {}}
              autoJob={null}
              autoBusy={false}
              autoCancelBusy={false}
              autoError={null}
              onAutoStart={() => {}}
              onAutoCancel={() => {}}
            />
          </ConfirmProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    )

    await flushTimers(100)
    fireEvent.click(screen.getByText(/Use an existing GPU/i))
    fireEvent.click(screen.getByRole('button', { name: 'Rent and prepare' }))
    const dialog = screen.getByRole('dialog')
    const confirmBtn = within(dialog).getByRole('button', { name: 'Rent and prepare' })
    await act(async () => {
      fireEvent.click(confirmBtn)
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(instanceCalls).toBe(1)

    await flushTimers(8000)
    expect(instanceCalls).toBe(2)

    // Hidden: zero polls across 24s (3 intervals).
    act(() => setVisibility('hidden'))
    await flushTimers(24_000)
    expect(instanceCalls).toBe(2)

    // Visible: triggers 1 catch-up fetch.
    await act(async () => {
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(instanceCalls).toBe(3)

    await flushTimers(8000)
    expect(instanceCalls).toBe(4)
    expect(pendingSignal?.aborted).toBe(false)

    unmount()
    expect(pendingSignal?.aborted).toBe(true)
  })

  it('pauses usePageConsensus 3s polling when hidden, catches up on visible, and aborts on unmount', async () => {
    let consensusCalls = 0
    let pendingSignal: AbortSignal | undefined

    apiMock.apiGet.mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path === '/pages/7/consensus') {
        consensusCalls += 1
        if (consensusCalls <= 3) {
          return Promise.resolve({
            run_id: 1,
            comparison: { areas: [] },
            models: [{ model: 'm1', state: 'running' }],
            resolved: [],
          })
        }
        pendingSignal = options?.signal
        return new Promise(() => {})
      }
      if (path.startsWith('/pages/7/consensus/decisions')) {
        return Promise.resolve({ items: [], resolved: [] })
      }
      return Promise.resolve({})
    })

    function Probe() {
      usePageConsensus({
        page: { id: 7 } as PageItem,
        projectId: 1,
        onError: () => {},
      })
      return null
    }

    const client = createTestQueryClient()
    const { unmount } = render(
      <TestQueryProvider client={client}>
        <Probe />
      </TestQueryProvider>,
    )

    await flushTimers(100)
    expect(consensusCalls).toBe(1)

    await flushTimers(3000)
    expect(consensusCalls).toBe(2)

    act(() => setVisibility('hidden'))
    await flushTimers(12_000)
    expect(consensusCalls).toBe(2)

    await act(async () => {
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(consensusCalls).toBe(3)

    await flushTimers(3000)
    expect(consensusCalls).toBe(4)
    expect(pendingSignal?.aborted).toBe(false)

    unmount()
    expect(pendingSignal?.aborted).toBe(true)
  })

  it('pauses IiifImportDialog job polling when hidden, catches up on visible, and aborts on unmount', async () => {
    let jobCalls = 0
    let pendingSignal: AbortSignal | undefined

    apiMock.apiPost.mockImplementation((path: string) => {
      if (path === '/projects/5/iiif/inspect') {
        return Promise.resolve({
          url: 'https://lib.org/m',
          label: 'Register 1912',
          rights: 'CC0',
          attribution: 'Lib',
          pages: 10,
          without_image: 0,
          already_present: 0,
        })
      }
      if (path === '/projects/5/iiif/import') {
        return Promise.resolve({ job_id: 'j1' })
      }
      return Promise.resolve({})
    })

    apiMock.apiGet.mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path === '/projects/5/iiif/jobs/j1') {
        jobCalls += 1
        if (jobCalls <= 3) {
          return Promise.resolve({
            id: 'j1',
            status: 'running',
            label: 'Register 1912',
            current: jobCalls,
            total: 10,
            report: null,
            error: null,
          })
        }
        pendingSignal = options?.signal
        return new Promise(() => {})
      }
      return Promise.resolve({})
    })

    const client = createTestQueryClient()
    const { unmount } = render(
      <TestQueryProvider client={client}>
        <IiifImportDialog projectId={5} onClose={() => {}} onImported={() => {}} pollMs={1000} />
      </TestQueryProvider>,
    )

    fireEvent.change(screen.getByLabelText('IIIF manifest address'), {
      target: { value: 'https://lib.org/m' },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Read the manifest' }))
      await vi.advanceTimersByTimeAsync(50)
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Import 10 pages' }))
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(jobCalls).toBe(1)

    await flushTimers(1000)
    expect(jobCalls).toBe(2)

    act(() => setVisibility('hidden'))
    await flushTimers(5000)
    expect(jobCalls).toBe(2)

    await act(async () => {
      setVisibility('visible')
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(jobCalls).toBe(3)

    await flushTimers(1000)
    expect(jobCalls).toBe(4)
    expect(pendingSignal?.aborted).toBe(false)

    unmount()
    expect(pendingSignal?.aborted).toBe(true)

    await flushTimers(5000)
    expect(jobCalls).toBe(4)
  })

  it('pauses TrainingDashboard 5s timer when idle or hidden and resumes when visible and active', async () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval')
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval')
    const client = createTestQueryClient()

    const baseProps = {
      projectId: 1,
      metricsData: [],
      gpuHistory: [],
      prepareHistory: [],
      runs: [],
      remote: false,
    }

    // Idle state (no active run or auto job): no 5s interval is started.
    const { rerender, unmount } = render(
      <TestQueryProvider client={client}>
        <TrainingDashboard {...baseProps} status={null} autoJob={null} />
      </TestQueryProvider>,
    )

    const idleIntervalCalls = setIntervalSpy.mock.calls.filter(([, ms]) => ms === 5000).length
    expect(idleIntervalCalls).toBe(0)

    // Active run while visible: 5s interval starts.
    const activeStatus = {
      active: true,
      run: {
        run_id: 'run-1',
        state: 'running',
        started_at: new Date().toISOString(),
        summary: { steps: 1, total_steps: 10 },
      },
      metrics: [],
      gpu: [],
    } as unknown as TrainingStatus

    rerender(
      <TestQueryProvider client={client}>
        <TrainingDashboard {...baseProps} status={activeStatus} autoJob={null} />
      </TestQueryProvider>,
    )

    const activeIntervalCalls = setIntervalSpy.mock.calls.filter(([, ms]) => ms === 5000).length
    expect(activeIntervalCalls).toBe(1)

    // Hidden: clears the interval and does not restart while hidden.
    const clearsBeforeHidden = clearIntervalSpy.mock.calls.length
    act(() => setVisibility('hidden'))
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBeforeHidden)

    await flushTimers(20_000)
    expect(setIntervalSpy.mock.calls.filter(([, ms]) => ms === 5000).length).toBe(1)

    // Returning to visible resumes the 5s interval.
    act(() => setVisibility('visible'))
    expect(setIntervalSpy.mock.calls.filter(([, ms]) => ms === 5000).length).toBe(2)

    unmount()
    setIntervalSpy.mockRestore()
    clearIntervalSpy.mockRestore()
  })
})
