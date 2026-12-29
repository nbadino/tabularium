// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { useAuth } from '../app/auth'
import { ConfirmProvider } from '../app/confirm'
import { LiveAnnouncer } from '../app/LiveAnnouncer'
import { UnsavedChangesProvider } from '../app/unsavedChanges'
import { apiGet, apiPost, apiPut } from '../lib/api'
import ProjectAdvancedPage from './ProjectAdvancedPage'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(async (_path: string, body: unknown) => body),
  ApiError: class ApiError extends Error {},
}))
vi.mock('../app/auth', () => ({ useAuth: vi.fn(() => ({ enabled: false, user: null })) }))
vi.mock('../app/inference', () => ({ useInference: () => ({ adapterId: 'local-ocr' }) }))
vi.mock('../studio/components/LabelsEditor', () => ({
  default: () => <div data-testid="labels-editor" />,
}))
vi.mock('../studio/components/ConventionsChecklist', () => ({
  default: () => <div data-testid="conventions" />,
}))
vi.mock('../studio/components/TableHintEditor', () => ({
  default: () => <div data-testid="table-hint" />,
}))
vi.mock('../studio/components/TableGuardToggle', () => ({
  default: () => <div data-testid="table-guard" />,
}))

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function Switcher() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/progetti/2/avanzate')}>
      Switch to project 2
    </button>
  )
}

afterEach(() => {
  cleanup()
  vi.mocked(apiGet).mockReset()
  vi.mocked(apiPost).mockReset()
  vi.mocked(apiPut).mockClear()
})

describe('ProjectAdvancedPage', () => {
  it('resets state, aborts in-flight requests, and drops stale responses on project switch', async () => {
    const projectA = deferred<Record<string, unknown>>()
    const protocolA = deferred<Record<string, unknown>>()
    const projectASignals: AbortSignal[] = []

    const protocolB = {
      corpus_scope: 'Scope B',
      time_start: null,
      time_end: null,
      objective: 'Objective B',
      domain_profile: 'generic',
      model_adapter: 'local-ocr',
      gold_pages: [],
      version: 2,
      updated_at: '2026-10-16T10:00:00Z',
    }

    vi.mocked(apiGet).mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path.startsWith('/projects/1')) {
        if (options?.signal) projectASignals.push(options.signal)
        if (path === '/projects/1') return projectA.promise
        if (path === '/projects/1/study-protocol') return protocolA.promise
        if (path === '/projects/1/labels') return Promise.resolve({ labels: [] })
        return Promise.resolve({ items: [] })
      }
      if (path === '/projects/2')
        return Promise.resolve({ id: 2, name: 'Project B', pages_count: 0 })
      if (path === '/projects/2/study-protocol') return Promise.resolve(protocolB)
      if (path === '/projects/2/labels') return Promise.resolve({ labels: [] })
      if (path === '/system/domain-profiles')
        return Promise.resolve({ items: [{ id: 'generic', name: 'Generic' }] })
      if (path === '/system/model-adapters')
        return Promise.resolve({ items: [{ adapter_id: 'local-ocr', display_name: 'OCR' }] })
      return Promise.resolve({ items: [] })
    })

    render(
      <MemoryRouter initialEntries={['/progetti/1/avanzate']}>
        <Switcher />
        <Routes>
          <Route path="/progetti/:id/avanzate" element={<ProjectAdvancedPage />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(projectASignals.length).toBeGreaterThanOrEqual(2))
    expect(projectASignals.every((s) => !s.aborted)).toBe(true)

    // Switch to project 2 before project 1 resolves.
    fireEvent.click(screen.getByRole('button', { name: 'Switch to project 2' }))
    expect(projectASignals.every((s) => s.aborted)).toBe(true)

    // Project 2 loads its protocol.
    expect(await screen.findByDisplayValue('Objective B')).toBeInTheDocument()

    // Late out-of-order responses from Project 1 must be ignored.
    projectA.resolve({ id: 1, name: 'Project A', pages_count: 0 })
    protocolA.resolve({
      ...protocolB,
      corpus_scope: 'Scope A',
      objective: 'Objective A',
      version: 99,
    })
    await Promise.resolve()

    expect(screen.getByDisplayValue('Objective B')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('Objective A')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Save button stays disabled until a field differs from the loaded baseline.
    const saveBtn = screen.getByRole('button', { name: 'Salva protocollo' })
    expect(saveBtn).toBeDisabled()

    // Editing a field enables Save and sends Project B's updated protocol to Project B.
    fireEvent.change(screen.getByDisplayValue('Objective B'), {
      target: { value: 'Objective B updated' },
    })
    expect(saveBtn).toBeEnabled()
    fireEvent.click(saveBtn)
    await waitFor(() => expect(apiPut).toHaveBeenCalledTimes(1))
    expect(apiPut).toHaveBeenCalledWith(
      '/projects/2/study-protocol',
      expect.objectContaining({ objective: 'Objective B updated', corpus_scope: 'Scope B' }),
    )
    await waitFor(() => expect(saveBtn).toBeDisabled())
  })

  it('guards back navigation when Study Protocol is dirty and shows confirmation feedback on savePilot', async () => {
    const pages = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      rel_path: `p${i + 1}.jpg`,
    }))
    const protocol = {
      corpus_scope: 'Scope',
      time_start: null,
      time_end: null,
      objective: 'Initial objective',
      domain_profile: 'generic',
      model_adapter: 'local-ocr',
      gold_pages: [],
      version: 1,
      updated_at: '2026-10-16T10:00:00Z',
    }
    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path === '/projects/2') return { id: 2, name: 'Project B', pages_count: 30 }
      if (path === '/projects/2/pages') return { items: pages }
      if (path === '/projects/2/labels') return { labels: [] }
      if (path === '/projects/2/study-protocol') return protocol
      if (path.startsWith('/projects/2/pilot-sample')) {
        return { pages: pages.slice(0, 3), target: 40 }
      }
      if (path === '/system/domain-profiles') {
        return { items: [{ id: 'generic', name: 'Generic' }] }
      }
      if (path === '/system/model-adapters') {
        return { items: [{ adapter_id: 'local-ocr', display_name: 'OCR' }] }
      }
      return { items: [] }
    })
    vi.mocked(apiPost).mockResolvedValue({ ok: true } as never)

    function LocationProbe() {
      const location = useLocation()
      return <span data-testid="loc">{location.pathname}</span>
    }

    render(
      <LiveAnnouncer>
        <ConfirmProvider>
          <UnsavedChangesProvider>
            <MemoryRouter initialEntries={['/projects/2/advanced']}>
              <Routes>
                <Route path="/projects/:id/advanced" element={<ProjectAdvancedPage />} />
                <Route path="/projects/:id" element={<div>Project Pages</div>} />
              </Routes>
              <LocationProbe />
            </MemoryRouter>
          </UnsavedChangesProvider>
        </ConfirmProvider>
      </LiveAnnouncer>,
    )

    const objective = await screen.findByDisplayValue('Initial objective')
    expect(screen.getByRole('button', { name: 'Salva protocollo' })).toBeDisabled()

    // Generate and save pilot sample -> shows visible confirmation notice & live announcement.
    fireEvent.click(screen.getByRole('button', { name: 'Genera campione' }))
    const savePilotBtn = await screen.findByRole('button', { name: 'Salva nel protocollo' })
    fireEvent.click(savePilotBtn)
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/projects/2/pilot-sample/save', [1, 2, 3]),
    )
    const pilotRegion = screen.getByRole('region', { name: 'Pilot iniziale' })
    expect(
      await within(pilotRegion).findByText('Campione pilota salvato nel protocollo.'),
    ).toBeInTheDocument()
    const politeRegion = document.querySelector('[data-live-announcer="polite"]')
    expect(politeRegion).toHaveTextContent('Campione pilota salvato nel protocollo.')

    // Edit Study Protocol and click the Pages back link -> opens confirm modal.
    fireEvent.change(objective, { target: { value: 'Edited objective' } })
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole('link', { name: /Pagine/ }))
    expect(await screen.findByRole('dialog', { name: 'Modifiche non salvate' })).toBeInTheDocument()

    // Canceling keeps the user on advanced with their edited text.
    fireEvent.click(screen.getByRole('button', { name: 'Resta qui' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('loc')).toHaveTextContent('/projects/2/advanced')
    expect(screen.getByDisplayValue('Edited objective')).toBeInTheDocument()

    // Confirming navigates back to the project pages view.
    fireEvent.click(screen.getByRole('link', { name: /Pagine/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Scarta modifiche' }))
    await waitFor(() => expect(screen.getByTestId('loc')).toHaveTextContent('/projects/2'))
  })

  it('loads, edits, adds/removes custom metadata pairs, and saves bibliographic metadata', async () => {
    vi.mocked(useAuth).mockReturnValue({ enabled: false, user: null } as ReturnType<typeof useAuth>)
    vi.mocked(apiGet).mockImplementation((path: string) => {
      if (path === '/projects/1')
        return Promise.resolve({ id: 1, name: 'Aden Trade Sample', pages_count: 5 })
      if (path === '/projects/1/metadata')
        return Promise.resolve({
          author: 'Government of Bombay',
          date: '1908–1913',
          language: 'English (en)',
          script: 'Latin — Printed',
          read_direction: 'ltr',
          repository: 'British Library',
          shelfmark: 'IOR/V/17/214',
          rights: 'Public Domain Mark 1.0',
          attribution: 'British Library',
          description: '',
          custom: [{ key: 'Series', value: 'Trade Returns' }],
        })
      if (path === '/projects/1/labels') return Promise.resolve({ labels: [] })
      if (path === '/projects/1/study-protocol') return Promise.resolve(null)
      return Promise.resolve({ items: [] })
    })

    render(
      <MemoryRouter initialEntries={['/projects/1/advanced']}>
        <Routes>
          <Route path="/projects/:id/advanced" element={<ProjectAdvancedPage />} />
        </Routes>
      </MemoryRouter>,
    )

    const authorInput = await screen.findByDisplayValue('Government of Bombay')
    fireEvent.change(authorInput, { target: { value: 'Government of Bombay, Political Dept' } })

    // Add a custom key-value row and fill it in.
    fireEvent.click(screen.getByRole('button', { name: 'Aggiungi campo' }))
    const keyInputs = screen.getAllByLabelText('Chiave metadato')
    const valInputs = screen.getAllByLabelText('Valore metadato')
    expect(keyInputs).toHaveLength(2)
    fireEvent.change(keyInputs[1], { target: { value: 'IIIF Manifest' } })
    fireEvent.change(valInputs[1], { target: { value: 'Imported from Gallica' } })

    // Remove the first row.
    const removeButtons = screen.getAllByRole('button', { name: 'Rimuovi campo' })
    fireEvent.click(removeButtons[0])
    expect(screen.getAllByLabelText('Chiave metadato')).toHaveLength(1)

    // Save metadata.
    fireEvent.click(screen.getByRole('button', { name: 'Salva metadati' }))
    await waitFor(() => expect(apiPut).toHaveBeenCalledTimes(1))
    expect(apiPut).toHaveBeenCalledWith(
      '/projects/1/metadata',
      expect.objectContaining({
        author: 'Government of Bombay, Political Dept',
        attribution: 'British Library',
        custom: [{ key: 'IIIF Manifest', value: 'Imported from Gallica' }],
      }),
    )
  })

  it('renders saved bibliographic metadata in disabled inputs for read-only viewers', async () => {
    vi.mocked(useAuth).mockReturnValue({
      enabled: true,
      user: { id: 9, username: 'reader', role: 'viewer' },
    } as ReturnType<typeof useAuth>)
    vi.mocked(apiGet).mockImplementation((path: string) => {
      if (path === '/projects/1')
        return Promise.resolve({
          id: 1,
          name: 'Aden Trade Sample',
          pages_count: 5,
          access: { role: 'viewer', source: 'member', can_edit: false, can_manage: false },
        })
      if (path === '/projects/1/metadata')
        return Promise.resolve({
          author: 'Saved Archival Author',
          date: '1910',
          language: 'en',
          script: 'Latin — Printed',
          read_direction: 'ltr',
          repository: 'British Library',
          shelfmark: 'IOR/1',
          rights: 'CC0',
          attribution: '',
          description: '',
          custom: [{ key: 'Call number', value: 'MS-10' }],
        })
      if (path === '/projects/1/labels') return Promise.resolve({ labels: [] })
      if (path === '/projects/1/study-protocol') return Promise.resolve(null)
      return Promise.resolve({ items: [] })
    })

    render(
      <MemoryRouter initialEntries={['/projects/1/advanced']}>
        <Routes>
          <Route path="/projects/:id/advanced" element={<ProjectAdvancedPage />} />
        </Routes>
      </MemoryRouter>,
    )

    const authorInput = await screen.findByDisplayValue('Saved Archival Author')
    expect(authorInput).toBeDisabled()
    expect(screen.getByDisplayValue('MS-10')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Salva metadati' })).toBeDisabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
