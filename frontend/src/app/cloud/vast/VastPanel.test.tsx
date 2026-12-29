// @vitest-environment jsdom
/**
 * Vast.ai guided path against a fake backend: what is verified is the promise made to the user —
 * after a refresh the page still knows what is happening on the GPU, and does not attribute one
 * model's state to another.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { apiDelete, apiPost, apiPut } from '../../../lib/api'
import { TestQueryProvider } from '../../../test/queryWrapper'
import { ConfirmProvider } from '../../confirm'
import { CloudSetup } from '../CloudSetup'
import { readVastJob, writeVastJob } from './job'

type LogReply = {
  idle_stop_minutes?: number | null
  present: boolean
  ready: boolean
  failed: boolean
  phase: string
  error: string
  lines: string[]
  adapter_id?: string
}
const fake = {
  log: {
    present: false,
    ready: false,
    failed: false,
    phase: 'absent',
    error: '',
    lines: [],
  } as LogReply,
  tunnel: { running: false } as Record<string, unknown>,
  probeOk: false,
  noRecipes: false,
  /** The rented host cannot start its container. */
  brokenHost: false,
  /** The instance carries the key it needs to pause itself. */
  canPause: true,
  offers: [] as object[],
  gpuHelps: true,
}
const BROKEN = {
  id: 7,
  status: 'created',
  is_running: false,
  start_failed: true,
  status_message: 'Error response from daemon: unresolvable CDI devices',
  label: '1x RTX A4000',
  gpu_name: 'RTX A4000',
  num_gpus: 1,
  dph_total: 0.094,
  ssh_host: null,
  ssh_port: null,
}

vi.mock('../../../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path.startsWith('/system/secrets/')) return { configured: true }
    if (path === '/system/cloud/vast/ssh-key')
      return { exists: true, fingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz' }
    if (path === '/system/cloud/vast/monkeyocr-ref') return { ref: 'abc12345' }
    if (path === '/system/cloud/vast/models') {
      if (fake.noRecipes) return { items: [] }
      return {
        items: [
          {
            adapter_id: 'monkeyocrv2-parsing',
            hf_repo: 'zenosai/M',
            served_model_name: 'MonkeyOCRv2',
            runtime: 'vllm',
            supported: true,
            needs_own_image: false,
            docker_image: '',
            min_free_disk_gb: 22,
            min_free_vram_gb: 10,
            gpu_helps: fake.gpuHelps,
          },
        ],
      }
    }
    if (path === '/system/cloud/tunnel') return fake.tunnel
    if (path.startsWith('/system/cloud/modal'))
      return {
        cli: true,
        token: false,
        templates: [],
        template: 'monkeyocrv2',
        endpoint: null,
        task: null,
      }
    return {}
  }),
  apiPost: vi.fn(async (path: string, body: Record<string, unknown>) => {
    if (path === '/system/cloud/vast/account')
      return { id: 1, email: 'a@b.c', balance: 5, balance_ok: true }
    if (path === '/system/cloud/vast/instance') return { ...BROKEN, ssh_ready: false }
    if (path === '/system/cloud/vast/rent') return { contract_id: 7 }
    if (path === '/system/cloud/vast/instances') {
      if (fake.brokenHost) return { items: [BROKEN] }
      return {
        items: [
          {
            id: 7,
            status: 'running',
            is_running: true,
            label: '1x RTX 4090',
            gpu_name: 'RTX 4090',
            num_gpus: 1,
            dph_total: 0.3,
            ssh_host: 'h.example',
            ssh_port: 2222,
            ssh_via: 'direct',
          },
        ],
      }
    }
    if (path === '/system/cloud/vast/idle-stop')
      return { idle_stop_minutes: fake.canPause && body.minutes ? body.minutes : null }
    if (path === '/system/cloud/vast/hostkey')
      return { host: body.host, port: body.port, key_types: ['ed25519'] }
    if (path === '/system/cloud/vast/provision/log') {
      // A destroyed instance refuses the connection, as in production.
      if (body.host === 'old.example')
        throw new Error('ssh: connect to host old.example port 4444: Connection refused')
      return fake.log
    }
    if (path === '/system/cloud/tunnel/start') {
      fake.tunnel = { running: true, host: 'h.example', port: 2222, local_port: 9999 }
      return fake.tunnel
    }
    if (path === '/system/inference/test') return { ok: fake.probeOk }
    if (path === '/system/cloud/vast/offers')
      return {
        items: fake.brokenHost ? [{ id: 1, num_gpus: 1, gpu_name: 'RTX A4000' }] : fake.offers,
        session_hours: 2,
        download_gb: 8,
      }
    return {}
  }),
  apiPut: vi.fn(async () => ({})),
  apiDelete: vi.fn(async () => ({})),
  ApiError: class ApiError extends Error {},
}))

const renderVast = () =>
  render(
    <TestQueryProvider>
      <MemoryRouter>
        <ConfirmProvider>
          <CloudSetup
            provider="vast"
            adapterId="monkeyocrv2-parsing"
            modelLabel="MonkeyOCRv2-Parsing"
            onSaved={() => {}}
          />
        </ConfirmProvider>
      </MemoryRouter>
    </TestQueryProvider>,
  )

const logCalls = () =>
  vi.mocked(apiPost).mock.calls.filter(([path]) => path === '/system/cloud/vast/provision/log')

describe('Vast.ai guided path', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.mocked(apiPost).mockClear()
    fake.log = {
      present: false,
      ready: false,
      failed: false,
      phase: 'absent',
      error: '',
      lines: [],
    }
    fake.tunnel = { running: false }
    fake.probeOk = false
    vi.mocked(apiPut).mockClear()
    vi.mocked(apiDelete).mockClear()
  })
  afterEach(cleanup)

  it('does not search offers before the model requirements have loaded', async () => {
    fake.noRecipes = true
    try {
      renderVast()
      const search = await screen.findByRole('button', { name: 'Cerca offerte' })
      expect(search).toBeDisabled()
      expect(
        vi.mocked(apiPost).mock.calls.some(([path]) => path === '/system/cloud/vast/offers'),
      ).toBe(false)
    } finally {
      fake.noRecipes = false
    }
  })

  it('searches datacenter hosts only when asked, and says when there are none', async () => {
    renderVast()
    const search = await screen.findByRole('button', { name: 'Cerca offerte' })
    await waitFor(() => expect(search).toBeEnabled())
    const offersBody = () =>
      vi
        .mocked(apiPost)
        .mock.calls.filter(([path]) => path === '/system/cloud/vast/offers')
        .slice(-1)[0]?.[1] as Record<string, unknown> | undefined
    fireEvent.click(search)
    await waitFor(() => expect(offersBody()?.datacenter_only).toBe(false))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Solo host datacenter (Secure Cloud)' }))
    fireEvent.click(search)
    await waitFor(() => expect(offersBody()?.datacenter_only).toBe(true))
    expect(
      await screen.findByText(/Nessuna offerta datacenter entro questi filtri/),
    ).toBeInTheDocument()
  })

  const idleCalls = () =>
    vi
      .mocked(apiPost)
      .mock.calls.filter(([path]) => path === '/system/cloud/vast/idle-stop')
      .map(([, body]) => (body as { minutes: number }).minutes)

  it('sets the automatic pause before preparing the GPU, and says when it cannot', async () => {
    fake.canPause = false
    try {
      renderVast()
      const choice = await screen.findByRole('combobox', { name: /Pausa automatica/ })
      await waitFor(() => expect(choice).toBeEnabled())
      expect(choice).toHaveValue('30')
      fireEvent.change(choice, { target: { value: '60' } })
      expect(idleCalls()).toEqual([])
      // From here on the instance reports a preparation in progress.
      fake.log = { ...fake.log, present: true, phase: 'python', idle_stop_minutes: null }
      fireEvent.click(screen.getByRole('button', { name: /^Prepara/ }))
      await waitFor(() => expect(idleCalls()).toEqual([60]))
      expect(await screen.findByText(/^Non attiva: la GPU costa/)).toBeInTheDocument()
    } finally {
      fake.canPause = true
    }
  })

  it('on a GPU already prepared, shows the pause in force and changes it at once', async () => {
    fake.log = {
      present: true,
      ready: true,
      failed: false,
      phase: 'ready',
      error: '',
      lines: [],
      idle_stop_minutes: 60,
    }
    renderVast()
    expect(await screen.findByText(/^Attiva: dopo 60 minuti/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: /Pausa automatica/ }), {
      target: { value: '0' },
    })
    expect(await screen.findByText(/^Non attiva: la GPU costa/)).toBeInTheDocument()
    expect(idleCalls()).toEqual([0])
  })

  it('shows the total of a session, the recommended offer, and repeats the total when renting', async () => {
    const offer = { num_gpus: 1, dph_total: 0.2, session_cost: 0.43 }
    fake.offers = [
      { ...offer, id: 1, gpu_name: 'RTX 3090', recommended: true },
      { ...offer, id: 2, gpu_name: 'RTX 2060', session_cost: null, recommended: false },
    ]
    try {
      renderVast()
      const search = await screen.findByRole('button', { name: 'Cerca offerte' })
      await waitFor(() => expect(search).toBeEnabled())
      expect(screen.queryByText(/la GPU non serve/)).not.toBeInTheDocument()
      fireEvent.click(search)
      expect(await screen.findAllByText('consigliata')).toHaveLength(1)
      expect(screen.getAllByText('≈ $0.43 per 2 h')).toHaveLength(1)
      expect(screen.getByText(/circa 8 GB scaricati/)).toBeInTheDocument()
      const sent = vi
        .mocked(apiPost)
        .mock.calls.find(([path]) => path === '/system/cloud/vast/offers')
      expect(sent?.[1]).toMatchObject({ adapter_id: 'monkeyocrv2-parsing' })
      fireEvent.click(screen.getAllByRole('button', { name: 'Noleggia' })[0])
      expect(await screen.findByRole('dialog')).toHaveTextContent('≈ $0.43 per 2 h')
    } finally {
      fake.offers = []
    }
  })

  it('says when the model does not need a GPU', async () => {
    fake.gpuHelps = false
    try {
      renderVast()
      expect(await screen.findByText(/la GPU non serve/)).toBeInTheDocument()
    } finally {
      fake.gpuHelps = true
    }
  })

  it('after renting a host that cannot start, says so instead of "starting"', async () => {
    fake.brokenHost = true
    try {
      renderVast()
      const search = await screen.findByRole('button', { name: 'Cerca offerte' })
      await waitFor(() => expect(search).toBeEnabled())
      fireEvent.click(search)
      fireEvent.click(await screen.findByRole('button', { name: 'Noleggia' }))
      const dialog = await screen.findByRole('dialog')
      fireEvent.click(within(dialog).getByRole('button', { name: /noleggia/i }))
      await waitFor(() =>
        expect(
          vi.mocked(apiPost).mock.calls.some(([path]) => path === '/system/cloud/vast/instance'),
        ).toBe(true),
      )
      expect(await screen.findByRole('alert')).toHaveTextContent(/unresolvable CDI devices/)
      await waitFor(() => expect(screen.queryByText(/in accensione/i)).not.toBeInTheDocument())
      expect(screen.getByRole('button', { name: 'Distruggi' })).toBeEnabled()
    } finally {
      fake.brokenHost = false
    }
  })

  it('on a GPU never touched the server stage says "to prepare"', async () => {
    renderVast()
    expect(await screen.findByText('Da preparare')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Prepara il server' })).toBeEnabled()
  })

  it('after a refresh it goes back to following the preparation in progress', async () => {
    writeVastJob({
      instanceId: '7',
      host: 'h.example',
      port: 2222,
      servedName: 'MonkeyOCRv2',
      adapterId: 'monkeyocrv2-parsing',
    })
    fake.log = {
      present: true,
      ready: false,
      failed: false,
      phase: 'weights',
      error: '',
      lines: ['>> Download pesi'],
      adapter_id: 'monkeyocrv2-parsing',
    }
    renderVast()
    expect(await screen.findByText(/Ripresa la preparazione dell.istanza 7/)).toBeInTheDocument()
    await waitFor(() => expect(logCalls().length).toBeGreaterThan(0))
    // No "Prepare" button: it is already preparing, and says so.
    expect(await screen.findByText(/Continua anche se chiudi o ricarichi/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Prepara il server' })).not.toBeInTheDocument()
  })

  it('without a reminder, the log probe finds a preparation in progress and follows it', async () => {
    fake.log = {
      present: true,
      ready: false,
      failed: false,
      phase: 'python',
      error: '',
      lines: ['>> pip'],
      adapter_id: 'monkeyocrv2-parsing',
    }
    renderVast()
    expect(await screen.findByText(/Continua anche se chiudi o ricarichi/)).toBeInTheDocument()
  })

  it('when the preparation is over it opens the tunnel by itself', async () => {
    writeVastJob({
      instanceId: '7',
      host: 'h.example',
      port: 2222,
      servedName: 'MonkeyOCRv2',
      adapterId: 'monkeyocrv2-parsing',
    })
    fake.log = {
      present: true,
      ready: true,
      failed: false,
      phase: 'ready',
      error: '',
      lines: [],
      adapter_id: 'monkeyocrv2-parsing',
    }
    renderVast()
    await waitFor(() =>
      expect(
        vi.mocked(apiPost).mock.calls.some(([path]) => path === '/system/cloud/tunnel/start'),
      ).toBe(true),
    )
  })

  it("another model's failure is not attributed to the chosen one", async () => {
    fake.log = {
      present: true,
      ready: false,
      failed: true,
      phase: 'failed',
      error: 'Engine core initialization failed',
      lines: ['boom'],
      adapter_id: 'qwen3-vl-8b',
    }
    renderVast()
    expect(
      await screen.findByText(/l.ultima preparazione era di qwen3-vl-8b ed è fallita/),
    ).toBeInTheDocument()
    expect(screen.getByText('Da preparare')).toBeInTheDocument()
    expect(screen.queryByText(/Setup interrotto/)).not.toBeInTheDocument()
  })

  it('forgets a remembered setup whose instance no longer exists', async () => {
    // The browser remembers instance 3, destroyed since; the account has only 7.
    writeVastJob({
      instanceId: '3',
      host: 'old.example',
      port: 4444,
      servedName: 'MonkeyOCRv2',
      adapterId: 'monkeyocrv2-parsing',
    })
    renderVast()
    await waitFor(() => expect(readVastJob()).toBeNull())
    expect(await screen.findByText('Da preparare')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Prepara il server' })).toBeEnabled()
    // The stale endpoint is no longer followed.
    expect(screen.queryByText(/Continua anche se chiudi o ricarichi/)).not.toBeInTheDocument()
  })

  it('follows a remembered setup to the new SSH endpoint of the same instance', async () => {
    writeVastJob({
      instanceId: '7',
      host: 'moved.example',
      port: 1111,
      servedName: 'MonkeyOCRv2',
      adapterId: 'monkeyocrv2-parsing',
    })
    fake.log = {
      present: true,
      ready: false,
      failed: false,
      phase: 'weights',
      error: '',
      lines: ['>> Download pesi'],
      adapter_id: 'monkeyocrv2-parsing',
    }
    renderVast()
    await waitFor(() => expect(readVastJob()?.host).toBe('h.example'))
    expect(readVastJob()?.port).toBe(2222)
  })

  it("another model's reminder is not picked up", async () => {
    writeVastJob({
      instanceId: '7',
      host: 'h.example',
      port: 2222,
      servedName: 'Qwen',
      adapterId: 'qwen3-vl-8b',
    })
    renderVast()
    expect(await screen.findByText('Da preparare')).toBeInTheDocument()
    expect(screen.queryByText(/Ripresa la preparazione/)).not.toBeInTheDocument()
    // The reminder stays: it belongs to the other path.
    expect(readVastJob()?.adapterId).toBe('qwen3-vl-8b')
  })

  it('the tunnel check declares the Vast adapter and provider, then saves them', async () => {
    // TeleOCR serves only its sidecar: without the adapter and the provider
    // the backend probes the dead /v1 tunnel and step 4 never completes.
    fake.tunnel = { running: true, host: 'h.example', port: 2222, local_port: 9999 }
    fake.probeOk = true
    renderVast()
    await waitFor(() =>
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith(
        '/system/inference/test',
        expect.objectContaining({
          url: 'http://127.0.0.1:9999/v1',
          adapter_id: 'monkeyocrv2-parsing',
          provider: 'vast',
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    )
    await waitFor(() =>
      expect(vi.mocked(apiPut)).toHaveBeenCalledWith(
        '/system/inference',
        expect.objectContaining({ adapter_id: 'monkeyocrv2-parsing', provider: 'vast' }),
      ),
    )
  })

  it('requires confirmation before forgetting the saved Vast API key', async () => {
    renderVast()
    const changeBtn = await screen.findByRole('button', { name: 'Cambia' })
    fireEvent.click(changeBtn)

    const forgetBtn = await screen.findByRole('button', { name: 'Dimentica chiave' })
    fireEvent.click(forgetBtn)
    expect(await screen.findByText('Dimenticare la chiave API Vast.ai?')).toBeInTheDocument()

    // Cancelling leaves the secret untouched.
    fireEvent.click(screen.getByRole('button', { name: 'Annulla' }))
    await waitFor(() =>
      expect(screen.queryByText('Dimenticare la chiave API Vast.ai?')).not.toBeInTheDocument(),
    )
    expect(apiDelete).not.toHaveBeenCalled()

    // Confirming deletes the secret from the vault.
    fireEvent.click(forgetBtn)
    expect(await screen.findByText('Dimenticare la chiave API Vast.ai?')).toBeInTheDocument()
    const confirmButtons = screen.getAllByRole('button', { name: 'Dimentica chiave' })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith('/system/secrets/vast_api_key'))
  })
})
