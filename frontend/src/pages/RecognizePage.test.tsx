// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { useEffect } from 'react'
import { MemoryRouter } from 'react-router'
import { setLocale } from '../i18n'
import { TestQueryProvider } from '../test/queryWrapper'

// Lloyd's: the active model is off; Gemini 4 Argon and OCRia-1 are saved with their
// own keys. The page opened on «Local OCR» and did not offer them.
const posted: { path: string; body: unknown }[] = []
let mockProjects = [
  {
    id: 4,
    name: 'Lloyds',
    access: { role: 'owner', source: 'local', can_edit: true, can_manage: true },
  },
]
const withKeys = [
  {
    id: 1,
    name: 'Gemini 4 Argon',
    model_adapter_id: 'gemini-argon',
    served_model_name: 'gemini-4-argon',
    key_required: true,
    has_key: true,
  },
  {
    id: 3,
    name: 'OCRia-1 (LlamaIndex)',
    model_adapter_id: 'llamaindex-ocria-1',
    served_model_name: 'ocria-1',
    key_required: true,
    has_key: true,
  },
]
let savedModels = withKeys
let mockPages: Array<Record<string, unknown>> = [
  { id: 376, rel_path: 'LDI_1920_Apr1_Page_003.tif', status: 'todo', drafts: 0 },
]
vi.mock('../lib/api', () => ({
  ApiError: class ApiError extends Error {
    status = 0
  },
  apiGet: vi.fn(async (path: string) => {
    if (path === '/consensus/profiles') {
      return { items: savedModels }
    }
    if (path === '/system/prefill-engines')
      return { recommended: 'ocr', ocr: { available: true }, model: { available: false } }
    if (path === '/projects/4/pages') return { items: mockPages }
    if (path.startsWith('/recognition-runs')) return { items: [] }
    if (path.endsWith('/consensus-runs')) return { items: [] }
    return { items: [] }
  }),
  apiPost: vi.fn(async (path: string, body: unknown) => {
    posted.push({ path, body })
    if (path.endsWith('/consensus-runs')) {
      return {
        id: 14,
        project_id: 4,
        state: 'queued',
        models: [
          { key: 'p1', profile_id: 1, name: 'Gemini 4 Argon' },
          { key: 'p3', profile_id: 3, name: 'OCRia-1 (LlamaIndex)' },
        ],
        total: 2,
        succeeded: 0,
        failed: 0,
        pending: 2,
        error: null,
      }
    }
    return {
      id: 9,
      project_id: 4,
      state: 'queued',
      engine: 'model',
      total_pages: 1,
      completed_pages: 0,
      succeeded_pages: 0,
      failed_pages: 0,
    }
  }),
  apiDelete: vi.fn(),
}))
vi.mock('../app/activeProject', () => ({
  useRouteProjectId: () => 4,
  writeActiveProject: () => {},
  useProjects: (onPick: (pid: number) => void) => {
    useEffect(() => {
      onPick(4)
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
    return mockProjects
  },
}))
vi.mock('../app/inference', () => ({
  syncInferenceFromBackend: async () => {},
  useInference: () => ({
    enabled: false,
    available: false,
    isCloud: false,
    adapterId: '',
    model: '',
    url: '',
    provider: null,
  }),
}))
vi.mock('../app/auth', () => ({ useCanAdminister: () => true }))
vi.mock('../app/collections', () => ({
  UNASSIGNED: 'none',
  matchesCollection: () => true,
  useCollections: () => ({ overview: null, refresh: async () => {} }),
}))
vi.mock('../app/models/names', () => ({
  useModelNames: () => () => null,
  runTitle: () => '',
  // Only Unlimited-OCR 2 reads whole documents in this catalog.
  useReadsDocuments: () => (id: string | null | undefined) => id === 'unlimited-ocr-2',
}))

import RecognizePage from './RecognizePage'

afterEach(() => cleanup())

async function pickEngine(user: ReturnType<typeof userEvent.setup>, value: string) {
  const combo = screen.getByRole('combobox', { name: 'Motore' })
  await user.click(combo)
  const listbox = await screen.findByRole('listbox', { name: 'Motore' })
  const opt = listbox.querySelector<HTMLButtonElement>(`[data-value="${value}"]`)!
  await user.click(opt)
}

describe('RecognizePage engines', () => {
  it('offers the saved models, opens on one when the active model is off, and runs with it', async () => {
    setLocale('it')
    const user = userEvent.setup()
    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={['/projects/4/recognitions?project=4&pages=376']}>
          <RecognizePage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    const engine = await screen.findByRole('combobox', { name: 'Motore' })
    await waitFor(() => expect(engine).toHaveTextContent('Gemini 4 Argon'))
    const listbox = engine.closest('details')!.querySelector('[role="listbox"]')!
    expect(listbox.querySelector('[data-value="profile:3"]')).toHaveTextContent(
      'OCRia-1 (LlamaIndex)',
    )
    expect(listbox.querySelector('[data-value="model"]')).toBeDisabled()
    // Nothing to start or stop: no «choose a model», no «stop the model after».
    expect(screen.queryByText('Scegli un modello')).toBeNull()
    await pickEngine(user, 'profile:3')
    await user.click(await screen.findByRole('button', { name: /Avvia/ }))
    await waitFor(() =>
      expect(posted[posted.length - 1]?.body).toMatchObject({
        engine: 'model',
        profile_id: 3,
        stop_policy: 'none',
      }),
    )
  })

  it('does not run a saved model the user has no key for, and says where to add one', async () => {
    setLocale('it')
    const user = userEvent.setup()
    savedModels = [
      { ...withKeys[0], has_key: false },
      { ...withKeys[1], has_key: true },
    ]
    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/projects/4/recognitions?project=4&pages=376']}>
            <RecognizePage />
          </MemoryRouter>
        </TestQueryProvider>,
      )
      const engine = await screen.findByRole('combobox', { name: 'Motore' })
      // Opens on the saved model the user can run, not on the one without a key.
      await waitFor(() => expect(engine).toHaveTextContent('OCRia-1 (LlamaIndex)'))
      await pickEngine(user, 'profile:1')
      expect(
        await screen.findByText(/Non hai ancora aggiunto la tua chiave API per questo modello/),
      ).toBeInTheDocument()
      expect(screen.getByText('manca la chiave')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Avvia/ })).toBeDisabled()
    } finally {
      savedModels = withKeys
    }
  })

  it('offers «read as one document» only for a model that reads whole documents', async () => {
    setLocale('it')
    const user = userEvent.setup()
    savedModels = [
      ...withKeys,
      {
        id: 5,
        name: 'Unlimited-OCR-2',
        model_adapter_id: 'unlimited-ocr-2',
        served_model_name: 'Unlimited-OCR-2',
        key_required: false,
        has_key: true,
      },
    ]
    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/projects/4/recognitions?project=4&pages=376']}>
            <RecognizePage />
          </MemoryRouter>
        </TestQueryProvider>,
      )
      const engine = await screen.findByRole('combobox', { name: 'Motore' })
      await waitFor(() => expect(engine).toHaveTextContent('Gemini 4 Argon'))
      // A page-by-page model: no such choice on screen.
      expect(screen.queryByText('Leggi come un documento unico')).toBeNull()

      await pickEngine(user, 'profile:5')
      const option = await screen.findByRole('checkbox', { name: /Leggi come un documento unico/ })
      expect(option).toBeChecked()
      expect(screen.getByText(/nell’ordine del libro/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: /Avvia/ }))
      await waitFor(() =>
        expect(posted[posted.length - 1]?.body).toMatchObject({
          profile_id: 5,
          model_mode: 'document',
        }),
      )

      // Turned off, the same model goes page by page.
      await user.click(option)
      await user.click(screen.getByRole('button', { name: /Avvia/ }))
      await waitFor(() =>
        expect(posted[posted.length - 1]?.body).toMatchObject({
          profile_id: 5,
          model_mode: 'native',
        }),
      )

      await pickEngine(user, 'profile:3')
      expect(screen.queryByText('Leggi come un documento unico')).toBeNull()
    } finally {
      savedModels = withKeys
    }
  })

  it('blocks write actions for read-only viewers and uses distinct latest-run heading', async () => {
    setLocale('it')
    mockProjects = [
      {
        id: 4,
        name: 'Lloyds',
        access: { role: 'viewer', source: 'member', can_edit: false, can_manage: false },
      },
    ]
    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/projects/4/recognitions?project=4&pages=376']}>
            <RecognizePage />
          </MemoryRouter>
        </TestQueryProvider>,
      )
      expect(await screen.findByText(/Accesso in sola lettura/)).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Aggiungi pagine' })).toBeNull()
      expect(screen.getByRole('button', { name: /Avvia riconoscimento/ })).toBeDisabled()
      expect(screen.getByRole('link', { name: /Configuralo in Modelli/ })).toHaveAttribute(
        'href',
        '/models?returnTo=%2Fprojects%2F4%2Frecognitions',
      )
    } finally {
      mockProjects = [
        {
          id: 4,
          name: 'Lloyds',
          access: { role: 'owner', source: 'local', can_edit: true, can_manage: true },
        },
      ]
    }
  })
})

describe('RecognizePage replace modes', () => {
  it('asks before replacing approved pages and submits mode=replace_all with confirm=true', async () => {
    setLocale('it')
    const prevPages = mockPages
    mockPages = [{ id: 376, rel_path: 'p1.tif', status: 'approved', blocks: 4, drafts: 0 }]
    const beforeCount = posted.length
    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/projects/4/recognitions?project=4&pages=376']}>
            <RecognizePage />
          </MemoryRouter>
        </TestQueryProvider>,
      )
      const engine = await screen.findByRole('combobox', { name: 'Motore' })
      await waitFor(() => expect(engine).toHaveTextContent('Gemini 4 Argon'))
      await userEvent.click(await screen.findByRole('button', { name: /Avvia/ }))

      expect(posted.length).toBe(beforeCount)
      expect(await screen.findByText(/gia approvate|già approvate/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Aggiungi senza sostituire' })).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Sostituisci tutto (anche approvate)' }),
      ).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Sostituisci le bozze' })).toBeNull()

      await userEvent.click(
        screen.getByRole('button', { name: 'Sostituisci tutto (anche approvate)' }),
      )
      await waitFor(() => expect(posted.length).toBeGreaterThan(beforeCount))
      expect(posted[posted.length - 1]?.body).toMatchObject({ mode: 'replace_all', confirm: true })
    } finally {
      mockPages = prevPages
    }
  })

  it('offers both replace_drafts and replace_all when selection mixes drafts and approved pages', async () => {
    setLocale('it')
    const prevPages = mockPages
    mockPages = [
      { id: 376, rel_path: 'p1.tif', status: 'approved', blocks: 4, drafts: 0 },
      { id: 377, rel_path: 'p2.tif', status: 'in_progress', blocks: 3, drafts: 2 },
    ]
    const beforeCount = posted.length
    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/projects/4/recognitions?project=4&pages=376,377']}>
            <RecognizePage />
          </MemoryRouter>
        </TestQueryProvider>,
      )
      const engine = await screen.findByRole('combobox', { name: 'Motore' })
      await waitFor(() => expect(engine).toHaveTextContent('Gemini 4 Argon'))
      await userEvent.click(await screen.findByRole('button', { name: /Avvia/ }))

      expect(
        await screen.findByRole('button', { name: 'Aggiungi senza sostituire' }),
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Sostituisci le bozze' })).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Sostituisci tutto (anche approvate)' }),
      ).toBeInTheDocument()

      await userEvent.click(screen.getByRole('button', { name: 'Sostituisci le bozze' }))
      await waitFor(() => expect(posted.length).toBeGreaterThan(beforeCount))
      const payload = posted[posted.length - 1]?.body as Record<string, unknown>
      expect(payload).toMatchObject({ mode: 'replace_drafts' })
      expect(payload.confirm).not.toBe(true)
    } finally {
      mockPages = prevPages
    }
  })
})

describe('RecognizePage mode switcher', () => {
  it('switches between Single model and Compare models in the right rail and links to Models with returnTo', async () => {
    setLocale('it')
    const beforeCount = posted.length
    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={['/projects/4/recognitions?project=4&pages=376']}>
          <RecognizePage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    expect(await screen.findByRole('combobox', { name: 'Motore' })).toBeInTheDocument()
    expect(screen.queryByTestId('compare-launcher')).toBeNull()

    await userEvent.click(screen.getByRole('tab', { name: 'Confronta modelli' }))
    expect(screen.queryByRole('combobox', { name: 'Motore' })).toBeNull()
    expect(await screen.findByTestId('compare-launcher')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Gestisci modelli e chiavi in Modelli' }),
    ).toHaveAttribute('href', '/models?returnTo=%2Fprojects%2F4%2Frecognitions')

    const checkboxes = screen
      .getByTestId('compare-model-list')
      .querySelectorAll('input[type="checkbox"]')
    await userEvent.click(checkboxes[0])
    await userEvent.click(checkboxes[1])
    await userEvent.click(screen.getByRole('button', { name: /Confronta le pagine selezionate/ }))
    await waitFor(() => expect(posted.length).toBeGreaterThan(beforeCount))
    expect(posted[posted.length - 1]).toEqual({
      path: '/projects/4/consensus-runs',
      body: { page_ids: [376], profile_ids: [1, 3] },
    })
  })

  it('wires roving tabIndex, aria-controls/aria-labelledby, and Arrow/Home/End keyboard switching', async () => {
    setLocale('it')
    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={['/projects/4/recognitions?project=4&pages=376']}>
          <RecognizePage />
        </MemoryRouter>
      </TestQueryProvider>,
    )

    const singleTab = await screen.findByRole('tab', { name: 'Singolo modello' })
    const compareTab = screen.getByRole('tab', { name: 'Confronta modelli' })
    expect(singleTab).toHaveAttribute('aria-selected', 'true')
    expect(singleTab).toHaveAttribute('tabindex', '0')
    expect(compareTab).toHaveAttribute('aria-selected', 'false')
    expect(compareTab).toHaveAttribute('tabindex', '-1')

    const singlePanel = screen.getByRole('tabpanel', { name: 'Singolo modello' })
    expect(singleTab.getAttribute('aria-controls')).toBe(singlePanel.id)
    expect(singlePanel.getAttribute('aria-labelledby')).toBe(singleTab.id)

    singleTab.focus()
    fireEvent.keyDown(singleTab, { key: 'ArrowRight' })
    expect(compareTab).toHaveFocus()
    expect(compareTab).toHaveAttribute('aria-selected', 'true')
    expect(compareTab).toHaveAttribute('tabindex', '0')
    expect(singleTab).toHaveAttribute('tabindex', '-1')

    const comparePanel = screen.getByRole('tabpanel', { name: 'Confronta modelli' })
    expect(compareTab.getAttribute('aria-controls')).toBe(comparePanel.id)
    expect(comparePanel.getAttribute('aria-labelledby')).toBe(compareTab.id)

    fireEvent.keyDown(compareTab, { key: 'Home' })
    expect(singleTab).toHaveFocus()
    expect(singleTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(singleTab, { key: 'End' })
    expect(compareTab).toHaveFocus()
    expect(compareTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(compareTab, { key: 'ArrowLeft' })
    expect(singleTab).toHaveFocus()
    expect(singleTab).toHaveAttribute('aria-selected', 'true')
  })
})
