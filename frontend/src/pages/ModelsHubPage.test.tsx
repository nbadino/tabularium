// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { TestQueryProvider } from '../test/queryWrapper'
import ModelsHubPage from './ModelsHubPage'

const authState = vi.hoisted(() => ({
  isAdmin: false,
  role: 'viewer' as 'admin' | 'editor' | 'viewer',
}))

const inferenceState = vi.hoisted(() => ({
  enabled: false,
  configured: false,
  url: '',
  model: '',
  adapterId: '',
  provider: null as string | null,
  available: false,
}))

const apiCalls = vi.hoisted(() => ({
  posts: [] as { path: string; body: unknown }[],
  deletes: [] as string[],
  profiles: [
    {
      id: 10,
      name: 'Gemini 4 Argon',
      model_adapter_id: 'gemini-argon',
      served_model_name: 'gemini-4-argon',
      key_required: true,
      has_key: false,
    },
  ],
}))

vi.mock('../app/auth', () => ({
  useCanAdminister: () => authState.isAdmin,
  useAuth: () => ({
    user: { id: 3, username: 'user', role: authState.role, active: true },
    enabled: true,
  }),
}))

vi.mock('../app/inference', () => ({
  useInference: () => inferenceState,
  syncInferenceFromBackend: vi.fn(async () => ({})),
}))

vi.mock('../app/confirm', () => ({ useConfirm: () => async () => true }))

vi.mock('../app/models/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../app/models/registry')>()
  return {
    ...actual,
    readStoredModelRegistry: () => [],
    fetchModelRegistry: vi.fn(async () => [
      {
        adapter_id: 'monkeyocrv2-parsing',
        display_name: 'MonkeyOCRv2 Parsing',
        tasks: ['layout', 'text', 'table'],
        table_format: 'otsl',
        hf_repo: 'echo840/MonkeyOCR-pro-1.2B',
        approx_size_gb: 3.5,
        license_note: '',
        train_toolchain: 'ms-swift',
        serve_backend: 'vllm',
        maturity: 'supported',
        supports_native: true,
        supports_two_stage: true,
        supports_end2end: true,
        export_ready: true,
        local_serve_ready: true,
        local: { runnable: true, runtime: 'vllm', reason: null, mlx_repo: null },
        cloud_serve_ready: true,
        vast_serve_ready: true,
        cloud_template: null,
        download_only: false,
        installed: false,
        downloading: false,
        expected_bytes: null,
        path: null,
        size_bytes: 0,
        state: 'absent',
        error: null,
        vram_warning: null,
      },
    ]),
  }
})

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path === '/consensus/profiles') return { items: apiCalls.profiles }
    return { capabilities: {} }
  }),
  apiPut: vi.fn(),
  apiPost: vi.fn(async (path: string, body: unknown) => {
    apiCalls.posts.push({ path, body })
    return {
      id: 11,
      name: 'Saved One',
      model_adapter_id: 'monkeyocrv2-parsing',
      served_model_name: 'MonkeyOCRv2',
      key_required: false,
      has_key: false,
    }
  }),
  apiDelete: vi.fn(async (path: string) => {
    apiCalls.deletes.push(path)
    return undefined
  }),
}))

afterEach(() => {
  cleanup()
  authState.isAdmin = false
  authState.role = 'viewer'
  inferenceState.enabled = false
  inferenceState.configured = false
  inferenceState.available = false
  inferenceState.adapterId = ''
  inferenceState.model = ''
  inferenceState.provider = null
  apiCalls.posts.length = 0
  apiCalls.deletes.length = 0
})

describe('ModelsHubPage', () => {
  it('disables model selection and custom model creation for Viewer accounts with explicit read-only notice', async () => {
    render(
      <MemoryRouter>
        <ModelsHubPage />
      </MemoryRouter>,
    )
    expect(await screen.findByText(/Hai accesso in sola lettura/)).toBeInTheDocument()
    const choose = await screen.findByRole('button', { name: 'Scegli' })
    expect(choose).toBeDisabled()
    expect(screen.queryByRole('button', { name: /Aggiungi/ })).toBeNull()
  })

  it('displays a return button for valid returnTo project paths and ignores open redirects', async () => {
    authState.isAdmin = true
    authState.role = 'admin'
    inferenceState.enabled = true
    inferenceState.configured = true
    inferenceState.available = true
    inferenceState.adapterId = 'monkeyocrv2-parsing'
    inferenceState.model = 'MonkeyOCRv2'
    inferenceState.provider = 'local'

    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={['/modelli?returnTo=%2Fprogetti%2F4%2Friconoscimenti']}>
          <ModelsHubPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    const back = await screen.findByTestId('return-to-project')
    expect(back).toHaveAttribute('href', '/progetti/4/riconoscimenti')

    cleanup()
    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={['/modelli?returnTo=https%3A%2F%2Fevil.example%2Fphish']}>
          <ModelsHubPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    await screen.findByTestId('saved-models-list')
    expect(screen.queryByTestId('return-to-project')).toBeNull()
    expect(screen.getByRole('link', { name: 'Vai a Riconosci' })).toHaveAttribute(
      'href',
      '/projects',
    )
  })

  it('lets administrators save and delete saved models directly in the Models hub', async () => {
    authState.isAdmin = true
    authState.role = 'admin'
    inferenceState.enabled = true
    inferenceState.configured = true
    inferenceState.available = true
    inferenceState.adapterId = 'monkeyocrv2-parsing'
    inferenceState.model = 'MonkeyOCRv2'
    inferenceState.provider = 'local'

    render(
      <TestQueryProvider>
        <MemoryRouter>
          <ModelsHubPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    await screen.findByTestId('saved-models-list')
    await userEvent.click(screen.getByRole('button', { name: 'Elimina' }))
    expect(apiCalls.deletes).toEqual(['/consensus/profiles/10'])

    await userEvent.click(screen.getByText('Salva il modello attivo come modello salvato'))
    await userEvent.click(screen.getByRole('button', { name: 'Salva il modello attuale' }))
    expect(apiCalls.posts).toEqual([
      { path: '/consensus/profiles', body: { name: 'MonkeyOCRv2 Parsing' } },
    ])
  })

  it('opens the local model import panel directly from the /models header button for admins', async () => {
    authState.isAdmin = true
    authState.role = 'admin'

    render(
      <TestQueryProvider>
        <MemoryRouter>
          <ModelsHubPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )

    const importBtn = await screen.findByRole('button', {
      name: /Importa modello locale|Import local model|Importer un modèle local/,
    })
    await userEvent.click(importBtn)
    expect(await screen.findByTestId('import-model-panel')).toBeInTheDocument()
  })
})
