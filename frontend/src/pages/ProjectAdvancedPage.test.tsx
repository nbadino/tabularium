// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { useAuth } from '../app/auth'
import { apiGet, apiPut } from '../lib/api'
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

    // Saving protocol sends Project B's protocol to Project B.
    fireEvent.click(screen.getByRole('button', { name: 'Salva protocollo' }))
    await waitFor(() => expect(apiPut).toHaveBeenCalledTimes(1))
    expect(apiPut).toHaveBeenCalledWith(
      '/projects/2/study-protocol',
      expect.objectContaining({ objective: 'Objective B', corpus_scope: 'Scope B' }),
    )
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
