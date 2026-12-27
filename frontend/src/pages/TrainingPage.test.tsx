// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { ConfirmProvider } from '../app/confirm'
import { setLocale } from '../i18n'
import { ApiError } from '../lib/api'
import type { AutoTrainingJob, TrainingStatus } from '../lib/types'
import { TestQueryProvider } from '../test/queryWrapper'
import TrainingPage from './TrainingPage'

const mockGet = vi.fn()
const mockPost = vi.fn()

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>()
  return {
    ...actual,
    apiGet: (path: string) => mockGet(path),
    apiPost: (path: string, body?: unknown) => mockPost(path, body),
  }
})

const ACTIVE_JOB: AutoTrainingJob = {
  id: 'auto_server_1',
  project_id: 1,
  adapter_id: 'monkeyocrv2-parsing',
  profile: 'monkeyocrv2',
  state: 'renting',
  phase: 'rent',
  message: 'Searching for GPU',
  error: null,
  log: '',
  offer: { id: 55, gpu_name: 'RTX 4090', dph_total: 0.68 },
  instance_id: 29019412,
  host: null,
  port: null,
  run_id: null,
  instance_destroyed: false,
  created_at: '2026-12-26T15:00:00Z',
  updated_at: '2026-12-26T15:01:00Z',
}

const RECOVERABLE_RUN = {
  run_id: 'run_stranded_1',
  state: 'failed',
  recoverable: true,
  adapter_id: 'monkeyocrv2-parsing',
  started_at: '2026-12-26T12:00:00Z',
  ended_at: '2026-12-26T12:45:00Z',
  exit_code: 1,
  error: 'manifest read timed out',
  summary: { steps: 210, total_steps: 210, train_loss: 0.3412, eval_loss: 0.389 },
}

const MONKEY_RECIPE = {
  adapter_id: 'monkeyocrv2-parsing',
  display_name: 'MonkeyOCRv2-Parsing',
  trainable: true,
  script_ready: true,
  maturity: 'verified',
  toolchain: 'ms-swift',
  families: ['table'],
  data_view: 'crops',
  train_types: ['lora', 'full'],
  flags: { freeze_vit: true },
  defaults: {},
  official_notes: [],
}

function baseGet(path: string): unknown | undefined {
  if (path === '/projects') return { items: [{ id: 1, name: 'Ship Register' }] }
  if (path === '/system/gpu') return { gpus: [] }
  if (path === '/system/model-adapters')
    return { items: [{ id: 'monkeyocrv2-parsing', display_name: 'MonkeyOCRv2-Parsing' }] }
  if (path === '/models')
    return { items: [{ adapter_id: 'monkeyocrv2-parsing', display_name: 'MonkeyOCRv2-Parsing' }] }
  if (path === '/system/train-recipes') return { items: [MONKEY_RECIPE] }
  if (path === '/system/secrets/vast_api_key') return { configured: true }
  if (path === '/projects/1/workflow')
    return { total_pages: 5, approved_pages: 5, counts: { approved: 5 } }
  if (path === '/projects/1/datasets') {
    return {
      built: true,
      report: {
        built_at: '2026-12-26T10:00:00Z',
        pages: { with_blocks: 5, train: 4, val: 1 },
        counts: { text: { train: 4, val: 1 } },
      },
    }
  }
  return undefined
}

function renderPage(initialEntry = '/progetti/1/fine-tuning/training') {
  return render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <ConfirmProvider>
          <TrainingPage />
        </ConfirmProvider>
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

beforeEach(() => {
  setLocale('en')
  window.localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.clearAllMocks()
  window.localStorage.clear()
  setLocale('it')
})

describe('TrainingPage cloud training lifecycle safety', () => {
  it('hydrates active auto_job from /training/status in a clean browser with empty localStorage', async () => {
    mockGet.mockImplementation(async (path: string) => {
      const base = baseGet(path)
      if (base !== undefined) return base
      if (path === '/projects/1/training/runs') return { items: [] }
      if (path.startsWith('/projects/1/training/status')) {
        return {
          active: false,
          run: null,
          auto_job: ACTIVE_JOB,
          log_tail: '',
          metrics: [],
          gpu: [],
        } satisfies TrainingStatus
      }
      if (path === `/projects/1/training/auto/${ACTIVE_JOB.id}`) return ACTIVE_JOB
      return {}
    })

    renderPage()

    expect(
      await screen.findByText('Active Vast.ai rental · Synced across sessions'),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/ID 29019412 · RTX 4090 · \$0\.680\/h · Finding a GPU/),
    ).toBeInTheDocument()
    expect(window.localStorage.getItem('tabularium.auto.1')).toBe(ACTIVE_JOB.id)
  })

  it('requires spend confirmation before Rent and train and aborts on cancel', async () => {
    mockGet.mockImplementation(async (path: string) => {
      const base = baseGet(path)
      if (base !== undefined) return base
      if (path === '/projects/1/training/runs') return { items: [] }
      if (path.startsWith('/projects/1/training/status')) {
        return { active: false, run: null, auto_job: null, log_tail: '', metrics: [], gpu: [] }
      }
      return {}
    })
    mockPost.mockImplementation(async (path: string) => {
      if (path === '/projects/1/training/preflight')
        return { ready: true, dataset: { stale: null } }
      if (path === '/projects/1/training/auto') return ACTIVE_JOB
      return {}
    })

    renderPage('/progetti/1/fine-tuning/training?view=new')

    const startBtn = await screen.findByRole('button', { name: 'Rent and train' })
    await waitFor(() => expect(startBtn).not.toBeDisabled())
    fireEvent.click(startBtn)

    const dialog = await screen.findByRole('dialog', { name: 'Confirm Vast.ai GPU rental' })
    expect(within(dialog).getByText(/\$1\.00\/h/)).toBeInTheDocument()
    expect(within(dialog).getByText(/100 GB/)).toBeInTheDocument()

    // Cancel aborts before calling /training/auto
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mockPost).not.toHaveBeenCalledWith('/projects/1/training/auto', expect.anything())
  })

  it('requires confirmation to cancel an active auto job and disables Cancel while pending', async () => {
    let cancelled = false
    let resolveCancel!: (job: AutoTrainingJob) => void
    const cancelPromise = new Promise<AutoTrainingJob>((resolve) => {
      resolveCancel = resolve
    })

    mockGet.mockImplementation(async (path: string) => {
      const base = baseGet(path)
      if (base !== undefined) return base
      if (path === '/projects/1/training/runs') return { items: [] }
      if (path.startsWith('/projects/1/training/status')) {
        return {
          active: false,
          run: null,
          auto_job: cancelled ? null : ACTIVE_JOB,
          log_tail: '',
          metrics: [],
          gpu: [],
        }
      }
      if (path === `/projects/1/training/auto/${ACTIVE_JOB.id}`)
        return cancelled ? { ...ACTIVE_JOB, state: 'cancelled' } : ACTIVE_JOB
      return {}
    })
    mockPost.mockImplementation(async (path: string) => {
      if (path === `/projects/1/training/auto/${ACTIVE_JOB.id}/cancel`) return cancelPromise
      return {}
    })

    renderPage()

    const cancelBtn = await screen.findByRole('button', { name: 'Cancel' })
    fireEvent.click(cancelBtn)

    const dialog = await screen.findByRole('dialog', { name: 'Cancel training and destroy GPU' })
    expect(within(dialog).getByText(/29019412/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel training and destroy GPU' }))

    // Button becomes disabled and shows busy text while request is in flight
    const busyBtn = await screen.findByRole('button', { name: 'Cancelling…' })
    expect(busyBtn).toBeDisabled()

    cancelled = true
    await act(async () => {
      resolveCancel({
        ...ACTIVE_JOB,
        state: 'cancelled',
        instance_destroyed: true,
        updated_at: '2026-12-26T15:02:00Z',
      })
    })

    await waitFor(() =>
      expect(
        screen.queryByText('Active Vast.ai rental · Synced across sessions'),
      ).not.toBeInTheDocument(),
    )
    expect(window.localStorage.getItem('tabularium.auto.1')).toBeNull()
  })

  it('shows Reconnecting · Retry on transient 502 error and recovers automatically without clearing the job', async () => {
    let autoPollCalls = 0
    let currentJob: AutoTrainingJob = ACTIVE_JOB
    mockGet.mockImplementation(async (path: string) => {
      const base = baseGet(path)
      if (base !== undefined) return base
      if (path === '/projects/1/training/runs') return { items: [] }
      if (path.startsWith('/projects/1/training/status')) {
        return {
          active: false,
          run: null,
          auto_job: currentJob,
          log_tail: '',
          metrics: [],
          gpu: [],
        }
      }
      if (path === `/projects/1/training/auto/${ACTIVE_JOB.id}`) {
        autoPollCalls += 1
        if (autoPollCalls === 1) {
          throw new ApiError('GET', path, 502, 'Bad Gateway')
        }
        currentJob = {
          ...ACTIVE_JOB,
          phase: 'ssh',
          state: 'waiting_ssh',
          updated_at: '2026-12-26T15:02:00Z',
        }
        return currentJob
      }
      return {}
    })

    vi.useFakeTimers({ shouldAdvanceTime: true })
    renderPage()

    expect(
      await screen.findByText('Active Vast.ai rental · Synced across sessions'),
    ).toBeInTheDocument()

    // Trigger initial poll at 1500ms -> fails with 502
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600)
    })

    expect(await screen.findByRole('button', { name: 'Reconnecting · Retry' })).toBeInTheDocument()
    // Job and localStorage are preserved on transient 502
    expect(screen.getByText('Active Vast.ai rental · Synced across sessions')).toBeInTheDocument()
    expect(window.localStorage.getItem('tabularium.auto.1')).toBe(ACTIVE_JOB.id)

    // Backoff retries automatically after 4000ms and clears reconnecting notice
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100)
    })

    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Reconnecting · Retry' }),
      ).not.toBeInTheDocument(),
    )
    expect(
      screen.getByText(/ID 29019412 · RTX 4090 · \$0\.680\/h · Starting instance and connecting/),
    ).toBeInTheDocument()
  })

  it('shows Recover checkpoint for recoverable failed runs, calls /training/recover, and refreshes status', async () => {
    let recovered = false
    mockGet.mockImplementation(async (path: string) => {
      const base = baseGet(path)
      if (base !== undefined) return base
      if (path === '/projects/1/training/runs') {
        return {
          items: [
            {
              run_id: RECOVERABLE_RUN.run_id,
              state: recovered ? 'finished' : 'failed',
              adapter_id: 'monkeyocrv2-parsing',
              started_at: RECOVERABLE_RUN.started_at,
            },
          ],
        }
      }
      if (path.startsWith('/projects/1/training/status')) {
        return {
          active: false,
          auto_job: null,
          run: recovered
            ? { ...RECOVERABLE_RUN, state: 'finished', recoverable: false, error: null }
            : RECOVERABLE_RUN,
          log_tail: '',
          metrics: [],
          gpu: [],
        }
      }
      return {}
    })
    mockPost.mockImplementation(async (path: string) => {
      if (path === '/projects/1/training/recover') {
        recovered = true
        return { run: { ...RECOVERABLE_RUN, state: 'finished', recoverable: false, error: null } }
      }
      return {}
    })

    renderPage()

    const recoverBtn = await screen.findByRole('button', { name: 'Recover checkpoint' })
    fireEvent.click(recoverBtn)

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/projects/1/training/recover', {
        run_id: RECOVERABLE_RUN.run_id,
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Recover checkpoint' })).not.toBeInTheDocument(),
    )
  })
})
