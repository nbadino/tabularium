// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { ConfirmProvider } from '../../app/confirm'
import { setLocale } from '../../i18n'
import type { TrainConfigBody } from '../../lib/types'
import { TestQueryProvider } from '../../test/queryWrapper'
import { BASE_CFG } from './presets'
import TrainingConfigForm from './TrainingConfigForm'

const mockGet = vi.fn()
const mockPost = vi.fn()

vi.mock('../../lib/api', () => ({
  apiGet: (path: string) => mockGet(path),
  apiPost: (path: string, body?: unknown) => mockPost(path, body),
}))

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

function Harness({ initialCfg }: { initialCfg?: Partial<TrainConfigBody> }) {
  const [cfg, setCfg] = useState<TrainConfigBody>({
    ...BASE_CFG,
    adapter_id: 'monkeyocrv2-parsing',
    executor: 'vast',
    ...initialCfg,
  })
  return (
    <TestQueryProvider>
      <MemoryRouter>
        <ConfirmProvider>
          <TrainingConfigForm
            hideProject
            projects={[
              {
                id: 1,
                name: 'Demo',
                archive_dir: '/tmp/a',
                created_at: '2026-01-01T00:00:00Z',
              } as never,
            ]}
            projectId={1}
            cfg={cfg}
            busy={false}
            isActive={false}
            datasetReady
            stopArmed={false}
            localGpu={false}
            preflight={null}
            preflightLoading={false}
            onProjectChange={() => {}}
            onConfigChange={(patch) => setCfg((prev) => ({ ...prev, ...patch }))}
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
    </TestQueryProvider>
  )
}

beforeEach(() => {
  setLocale('en')
  mockGet.mockImplementation(async (path: string) => {
    if (path === '/system/train-recipes') return { items: [MONKEY_RECIPE] }
    if (path === '/system/secrets/vast_api_key') return { configured: true }
    return {}
  })
  mockPost.mockImplementation(async (path: string) => {
    if (path === '/system/cloud/vast/instances') return { items: [] }
    return {}
  })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.clearAllMocks()
  setLocale('it')
})

describe('TrainingConfigForm manual Vast.ai rental safety', () => {
  it('opens a confirmation modal with budget and VRAM details and aborts on cancel', async () => {
    render(<Harness />)

    // Expand manual setup details
    fireEvent.click(await screen.findByText(/Use an existing GPU/i))

    const rentBtn = await screen.findByRole('button', { name: 'Rent and prepare' })
    fireEvent.click(rentBtn)

    const dialog = await screen.findByRole('dialog', { name: 'Rent a GPU on Vast.ai' })
    expect(within(dialog).getByText(/\$1\.00\/h/)).toBeInTheDocument()
    expect(within(dialog).getByText(/16 GB VRAM/)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mockPost).not.toHaveBeenCalledWith('/system/cloud/vast/rent-training', expect.anything())
  })

  it('polls with POST, retries transient error without deleting, populates SSH fields, and supports confirmed Destroy', async () => {
    let instancePollCount = 0
    mockPost.mockImplementation(async (path: string, body?: unknown) => {
      if (path === '/system/cloud/vast/instances') return { items: [] }
      if (path === '/system/cloud/vast/rent-training') {
        return {
          ok: true,
          instance_id: 7742,
          offer: { id: 99, gpu_name: 'RTX 4090', dph_total: 0.68 },
          ssh: { user: 'root', python: '$HOME/venv/bin/python', train_repo: '$HOME/repo' },
        }
      }
      if (path === '/system/cloud/vast/instance') {
        instancePollCount += 1
        if (instancePollCount === 1) {
          throw new Error('502 Bad Gateway')
        }
        return {
          id: 7742,
          status: 'running',
          gpu_name: 'RTX 4090',
          dph_total: 0.68,
          ssh_ready: true,
          ssh_host: 'ssh4.vast.ai',
          ssh_port: 22140,
        }
      }
      if (path === '/system/cloud/vast/control') {
        return { ok: true, ...(body as Record<string, unknown>) }
      }
      return {}
    })

    render(<Harness />)
    fireEvent.click(await screen.findByText(/Use an existing GPU/i))

    fireEvent.click(await screen.findByRole('button', { name: 'Rent and prepare' }))
    const dialog = await screen.findByRole('dialog', { name: 'Rent a GPU on Vast.ai' })

    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rent and prepare' }))

    // Immediately shows instance ID, GPU, hourly rate, and transient retry notice
    expect(await screen.findByText(/ID 7742/)).toBeInTheDocument()
    expect(screen.getByText(/RTX 4090/)).toBeInTheDocument()
    expect(screen.getByText(/\$0\.680\/h/)).toBeInTheDocument()
    expect(await screen.findByText(/Temporary error checking instance status/i)).toBeInTheDocument()

    // Never calls GET /system/cloud/vast/instances and never auto-deletes on polling error
    expect(mockGet).not.toHaveBeenCalledWith('/system/cloud/vast/instances')
    expect(mockPost).not.toHaveBeenCalledWith('/system/cloud/vast/control', expect.anything())

    // Advance timer to retry poll -> SSH becomes ready
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8500)
    })

    expect(await screen.findByText(/SSH ready · ssh4\.vast\.ai:22140/)).toBeInTheDocument()
    expect(mockPost).toHaveBeenCalledWith('/system/cloud/vast/instance', {
      credential_ref: 'vault:vast_api_key',
      instance_id: 7742,
    })

    // Destroy instance requires confirmation and sends POST /system/cloud/vast/control action='delete'
    fireEvent.click(screen.getByRole('button', { name: 'Destroy instance' }))
    const delDialog = await screen.findByRole('dialog', { name: 'Destroy Vast.ai instance' })
    expect(within(delDialog).getByText(/7742/)).toBeInTheDocument()
    fireEvent.click(within(delDialog).getByRole('button', { name: 'Destroy instance' }))

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/system/cloud/vast/control', {
        credential_ref: 'vault:vast_api_key',
        instance_id: 7742,
        action: 'delete',
      }),
    )
    expect(await screen.findByText('Instance 7742 destroyed.')).toBeInTheDocument()
  })

  it('renders neutral Vast instance buttons, one primary launch action per mode, and one autoJob log toggle', async () => {
    mockPost.mockImplementation(async (path: string) => {
      if (path === '/system/cloud/vast/instances') {
        return {
          items: [
            {
              id: 101,
              label: 'RTX 4090',
              is_running: true,
              status: 'running',
              dph_total: 0.5,
              ssh_host: 'h1.vast.ai',
              ssh_port: 2201,
            },
            {
              id: 102,
              label: 'RTX 3090',
              is_running: true,
              status: 'running',
              dph_total: 0.3,
              ssh_host: 'h2.vast.ai',
              ssh_port: 2202,
            },
          ],
        }
      }
      return {}
    })

    const { container } = render(
      <TestQueryProvider>
        <MemoryRouter>
          <ConfirmProvider>
            <TrainingConfigForm
              hideProject
              projects={[
                {
                  id: 1,
                  name: 'Demo',
                  archive_dir: '/tmp/a',
                  created_at: '2026-01-01T00:00:00Z',
                } as never,
              ]}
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
              autoJob={
                {
                  id: 'job-1',
                  state: 'failed',
                  phase: 'env',
                  message: 'Preparing environment',
                  error: 'CUDA mismatch',
                  log: 'line 1',
                } as never
              }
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

    // In default automatic rental mode: auto launch is primary, manual Start training is neutral.
    const autoBtn = await screen.findByRole('button', { name: /Rent and train/i })
    expect(autoBtn).toHaveClass('btn-primary')
    expect(container.querySelectorAll('button.btn-primary')).toHaveLength(1)

    // Only one autoJob log toggle exists and reveals the combined log text.
    const logToggles = screen.getAllByText('Show logs')
    expect(logToggles).toHaveLength(1)
    fireEvent.click(logToggles[0])
    expect(screen.getByText(/CUDA mismatch/)).toBeInTheDocument()

    // Expand manual setup: Vast row buttons are neutral and manual Start training becomes the sole primary CTA.
    const details = screen
      .getByText(/Use an existing GPU/i)
      .closest('details') as HTMLDetailsElement
    fireEvent.click(screen.getByText(/Use an existing GPU/i))
    details.open = true
    fireEvent(details, new Event('toggle'))

    const useButtons = await screen.findAllByRole('button', { name: 'Use this' })
    expect(useButtons).toHaveLength(2)
    for (const btn of useButtons) {
      expect(btn).not.toHaveClass('btn-primary')
    }
    const startBtn = screen.getByRole('button', { name: /Start training/i })
    expect(startBtn).toHaveClass('btn-primary')
    expect(autoBtn).not.toHaveClass('btn-primary')
    expect(container.querySelectorAll('button.btn-primary')).toHaveLength(1)
  })
})
