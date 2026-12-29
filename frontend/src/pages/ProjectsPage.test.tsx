// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { readLastPage, writeLastPage } from '../app/lastPage'
import { suggestedProjectName, takeUpload } from '../app/pendingUpload'
import { apiGet, apiPost } from '../lib/api'
import { TestQueryProvider } from '../test/queryWrapper'
import ProjectsPage from './ProjectsPage'

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}))
vi.mock('../app/auth', () => ({
  useCanAdminister: () => false,
  useAuth: () => ({ enabled: false, user: null }),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  localStorage.clear()
})

const registers = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    name: `Registro ${1900 + i}`,
    pages_count: 4,
    created_at: '2026-10-17 08:00:00',
  }))
/** The home reads the projects and the runs in progress. */
const serve = (items: object[], runs: object[] = []) =>
  vi.mocked(apiGet).mockImplementation(async (path: string) => ({
    items: path === '/recognition-runs' ? runs : items,
  }))
const files = (...names: string[]) => names.map((name) => new File(['x'], name))

it('a long list can be searched, without showing the creation form', async () => {
  serve(registers(7))
  render(
    <TestQueryProvider>
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )
  await screen.findByRole('link', { name: /Registro 1904/ })
  expect(screen.queryByRole('textbox', { name: 'Nome' })).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '1905' } })
  expect(screen.queryByText('Registro 1904')).not.toBeInTheDocument()
  expect(screen.getByText('Registro 1905')).toBeInTheDocument()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nessuno' } })
  fireEvent.click(screen.getByRole('button', { name: 'Cancella ricerca' }))
  expect(screen.getByText('Registro 1904')).toBeInTheDocument()
})

it('each project says what is left to do and what is being read', async () => {
  serve(
    [{ ...registers(1)[0], pages_count: 12, approved_pages: 7, to_check_pages: 4 }],
    [{ id: 5, project_id: 1, state: 'running', completed_pages: 3, total_pages: 9 }],
  )
  render(
    <TestQueryProvider>
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )
  const row = await screen.findByRole('link', {
    name: /7 approvate, 4 da verificare, 1 da leggere/,
  })
  expect(row).toHaveAttribute('href', '/projects/1')
  await waitFor(() => expect(row).toHaveTextContent('3/9'))
})

it('resumes the page last opened, and forgets it once the page is gone', async () => {
  serve([
    { ...registers(1)[0], last_activity_at: '2026-10-17 08:00:00' },
    {
      id: 2,
      name: 'Porto',
      pages_count: 3,
      created_at: '2026-10-17',
      cover_page_id: 20,
      last_activity_at: '2026-12-01 08:00:00',
    },
  ])
  writeLastPage(undefined, { projectId: 1, pageId: 9 })
  const { container } = render(
    <TestQueryProvider>
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )
  await screen.findByRole('heading', { level: 2, name: 'Registro 1900' })
  expect(screen.getByRole('heading', { level: 1, name: 'Progetti' })).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Continua' })).toHaveAttribute(
    'href',
    '/projects/1/studio?page=9',
  )
  fireEvent.error(container.querySelector('.home-scan img')!)
  // Without a page to go back to, the project worked on most recently.
  expect(screen.getByRole('heading', { level: 2, name: 'Porto' })).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Continua' })).not.toBeInTheDocument()
  expect(readLastPage(undefined)).toBeNull()
})

it('ignores a remembered page of a project this account cannot see', async () => {
  serve(registers(1))
  writeLastPage(undefined, { projectId: 99, pageId: 9 })
  render(
    <TestQueryProvider>
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )
  await screen.findByRole('heading', { level: 2, name: 'Registro 1900' })
  expect(screen.queryByRole('link', { name: 'Continua' })).not.toBeInTheDocument()
})

it('renders a single h1 even when all projects have zero pages', async () => {
  serve([{ id: 1, name: 'Vuoto', pages_count: 0, created_at: '2026-10-17 08:00:00' }])
  render(
    <TestQueryProvider>
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )
  await screen.findByRole('link', { name: /Vuoto/ })
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
  expect(screen.getByRole('heading', { level: 1, name: 'Progetti' })).toBeInTheDocument()
})

it('files dropped on the empty home become a named project that receives them', async () => {
  serve([])
  vi.mocked(apiPost).mockResolvedValue({ id: 17 })
  const { container } = render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/projects']}>
        <Routes>
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:id" element={<p>Progetto aperto</p>} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )
  await screen.findByRole('heading', {
    level: 1,
    name: 'Dalla pagina scansionata al testo strutturato',
  })
  const dropped = files('Registro 1904.pdf')
  fireEvent.drop(container.querySelector('.home')!, {
    dataTransfer: { files: dropped, types: ['Files'] },
  })
  expect(screen.getByRole('textbox', { name: 'Nome' })).toHaveValue('Registro 1904')
  // Nothing is created before the person confirms.
  expect(apiPost).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Crea progetto e continua' }))
  await screen.findByText('Progetto aperto')
  expect(takeUpload(3)).toBeNull()
  expect(takeUpload(17)).toEqual(dropped)
  expect(takeUpload(17)).toBeNull()
})

it('several loose files do not suggest a name', () => {
  expect(suggestedProjectName(files('IMG_1.jpg', 'IMG_2.jpg'))).toBe('')
})

it('the new project link opens the dialog and the creation leads to the project', async () => {
  vi.mocked(apiGet).mockResolvedValue({ items: [] })
  vi.mocked(apiPost).mockResolvedValue({ id: 17 })
  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/projects?nuovo=1']}>
        <Routes>
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:id" element={<p>Progetto aperto</p>} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )
  expect(screen.getByRole('dialog', { name: 'Nuovo progetto' })).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox', { name: 'Nome' }), {
    target: { value: '  Registro 1904  ' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Crea progetto e continua' }))
  await screen.findByText('Progetto aperto')
  expect(apiPost).toHaveBeenCalledWith('/projects', { name: 'Registro 1904', archive_dir: null })
})

it('hides FirstLaunch on initial fetch error and recovers when clicking Retry', async () => {
  let resolveRetry!: (value: { items: object[] }) => void
  vi.mocked(apiGet).mockImplementation(async (path: string) => {
    if (path === '/recognition-runs') return { items: [] }
    if (vi.mocked(apiGet).mock.calls.filter(([p]) => p === '/projects').length === 1) {
      throw new Error('Failed to fetch')
    }
    return new Promise((resolve) => {
      resolveRetry = resolve
    })
  })

  render(
    <TestQueryProvider>
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )

  expect(await screen.findByRole('alert')).toBeInTheDocument()
  // Must not mistake a read error for an empty workspace.
  expect(
    screen.queryByRole('heading', { name: 'Dalla pagina scansionata al testo strutturato' }),
  ).not.toBeInTheDocument()
  // No Close button when no projects have loaded yet.
  expect(screen.queryByRole('button', { name: /Chiudi/i })).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'Riprova' }))
  expect(await screen.findByRole('status', { name: 'Caricamento…' })).toBeInTheDocument()

  resolveRetry({ items: registers(1) })
  expect(await screen.findByRole('link', { name: /Registro 1900/ })).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('clicking Try sample project posts to /projects/sample, prevents duplicate clicks, and opens studio', async () => {
  serve([])
  let resolveSample!: (value: { id: number; cover_page_id: number }) => void
  vi.mocked(apiPost).mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveSample = resolve
      }),
  )

  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/projects']}>
        <Routes>
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:id/studio" element={<p>Studio aperto</p>} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )

  const btn = await screen.findByRole('button', { name: 'Prova il progetto di esempio' })
  expect(screen.getByText(/tabella commerciale di Aden/)).toBeInTheDocument()

  fireEvent.click(btn)
  fireEvent.click(btn)
  expect(apiPost).toHaveBeenCalledTimes(1)
  expect(apiPost).toHaveBeenCalledWith('/projects/sample', {})
  expect(btn).toBeDisabled()

  resolveSample({ id: 42, cover_page_id: 7 })
  expect(await screen.findByText('Studio aperto')).toBeInTheDocument()
})

it('shows ErrorNotice when creating the sample project fails while keeping FirstLaunch visible', async () => {
  serve([])
  vi.mocked(apiPost).mockRejectedValue(new Error('sample failed'))

  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/progetti']}>
        <Routes>
          <Route path="/progetti" element={<ProjectsPage />} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )

  const btn = await screen.findByRole('button', { name: 'Prova il progetto di esempio' })
  fireEvent.click(btn)

  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(
    screen.getByRole('heading', {
      level: 1,
      name: 'Dalla pagina scansionata al testo strutturato',
    }),
  ).toBeInTheDocument()
  expect(btn).not.toBeDisabled()
})

it('shows retryable ErrorNotice and keeps Trash accessible when /projects/trash fails without blocking projects', async () => {
  let trashFails = true
  vi.mocked(apiGet).mockImplementation(async (path: string) => {
    if (path === '/projects') return { items: registers(2) }
    if (path === '/recognition-runs') return { items: [] }
    if (path === '/projects/trash') {
      if (trashFails) throw new Error('Failed to fetch')
      return {
        items: [
          {
            id: 42,
            name: 'Gazzetta 1848',
            created_at: '2026-01-01T00:00:00',
            owner_id: 1,
            owner_name: 'admin',
            deleted_at: '2026-12-20T10:00:00+00:00',
            deleted_by: 1,
            deleted_by_name: 'admin',
            pages_count: 14,
            days_remaining: 10,
          },
        ],
        total: 1,
        retention_days: 14,
      }
    }
    return { items: [] }
  })

  render(
    <TestQueryProvider>
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )

  // Projects list still renders (not blocked by trash error)
  expect(await screen.findByRole('link', { name: /Registro 1900/ })).toBeInTheDocument()

  // Trash button stays accessible and opens drawer showing loadError instead of empty state
  const trashBtn = await screen.findByRole('button', { name: /Cestino|Trash/i })
  fireEvent.click(trashBtn)
  const drawer = screen.getByRole('dialog', { name: /Cestino|Trash/i })
  expect(drawer.querySelector('[role="alert"]')).toBeInTheDocument()
  expect(drawer.textContent).not.toMatch(/Nessun progetto nel cestino|No projects in Trash/i)

  // Retrying inside the drawer refetches /projects/trash and renders the trashed project
  trashFails = false
  fireEvent.click(screen.getByRole('button', { name: /Riprova|Retry/i }))
  expect(await screen.findByText('Gazzetta 1848')).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
