// @vitest-environment jsdom
/**
 * The Pages tab leads with the one thing the project needs next, shows the pages
 * as thumbnails, and keeps the methodological tools (protocol, pilot, activity)
 * on the Advanced page instead of in the way.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { TestQueryProvider } from '../test/queryWrapper'
import { leaveUpload } from '../app/pendingUpload'
import { apiGet, apiPatch, apiPost } from '../lib/api'
import ProjectDetailPage from './ProjectDetailPage'

const state = vi.hoisted(() => ({
  failProject: false,
  pages: [] as Array<Record<string, unknown>>,
  posted: [] as Array<{ path: string; body: unknown }>,
}))

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path === '/projects/5') {
      if (state.failProject) throw new Error('Not found')
      return { id: 5, name: 'Registri', archive_dir: null, pages_count: state.pages.length }
    }
    if (path === '/projects/5/pages') return { items: state.pages }
    if (path === '/system/prefill-engines') return { recommended: 'ocr', ocr: { available: true }, model: { available: false } }
    if (path === '/projects/5/collections') return { collections: [], unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} }, total: { pages: 0, with_drafts: 0, by_status: {} } }
    return { items: [] }
  }),
  apiPost: vi.fn(async (path: string, body: unknown) => {
    state.posted.push({ path, body })
    return { id: 77, project_id: 5 }
  }),
  apiPatch: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  ApiError: class ApiError extends Error {},
}))
vi.mock('../app/auth', () => ({ useAuth: () => ({ enabled: false, user: null }), useCanAdminister: () => true }))
vi.mock('../app/inference', () => ({ useInference: () => ({ enabled: true, available: false }) }))

const page = (id: number, status: string, blocks = 0, drafts = 0) => ({
  id, project_id: 5, rel_path: `p${id}.png`, status, blocks, drafts, width: 100, height: 100,
})

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}

function renderPage() {
  return render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/progetti/5']}>
        <Routes>
          <Route path="/progetti/:id" element={<ProjectDetailPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

afterEach(() => {
  cleanup()
  state.failProject = false
  state.pages = []
  state.posted = []
})

describe('ProjectDetailPage — Pages tab', () => {
  it('an empty project is a place to drop pages', async () => {
    renderPage()
    expect(await screen.findByText('Trascina qui immagini, PDF o uno ZIP')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Scegli i file' })).toBeInTheDocument()
  })

  it('sends the files chosen on the home before the project existed', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: { body: FormData }) => ({
      ok: true, status: 200,
      json: async () => ({ found_files: 1, registered: 1, duplicates: 0, unsupported: 0, errors: [] }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    leaveUpload(5, [new File(['x'], 'registro.png')])
    renderPage()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/projects\/5\/import-upload$/)
    expect((fetchMock.mock.calls[0][1].body.get('files') as File).name).toBe('registro.png')
    vi.unstubAllGlobals()
  })

  it('sends each file with its folder and ignores a thumbnail dragged inside the page', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: { body: FormData; headers: Record<string, string> }) => ({
      ok: true, status: 200,
      json: async () => ({ found_files: 1, registered: 1, duplicates: 0, unsupported: 0, errors: [] }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const file = new File(['x'], 'p1.png')
    Object.defineProperty(file, 'webkitRelativePath', { value: '1890/p1.png' })
    renderPage()
    const area = (await screen.findByText('Trascina qui immagini, PDF o uno ZIP')).parentElement!
    // Outside the area the browser must not open the file in place of the app.
    expect(fireEvent.drop(document.body, { dataTransfer: { types: ['Files'], files: [file] } })).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.drop(area, { dataTransfer: { types: ['Files'], files: [file] } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect((fetchMock.mock.calls[0][1].body.get('files') as File).name).toBe('1890/p1.png')
    expect(fetchMock.mock.calls[0][1].headers['Accept-Language']).toBe('it')
    vi.unstubAllGlobals()
  })

  it('a dragged thumbnail is not an upload, and a refused status goes back', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    state.pages = [page(1, 'approved', 2)]
    const { container } = renderPage()
    await screen.findByRole('link', { name: /p1\.png/ })
    fireEvent.drop(container.firstElementChild!, { dataTransfer: { types: ['application/x-tabularium-pages', 'Files'], files: [new File(['x'], 'image.jpg')] } })
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Tabella' }))
    const status = await screen.findByRole('combobox', { name: /Stato di p1\.png/ })
    fireEvent.click(status)
    const listbox = await screen.findByRole('listbox', { name: /Stato di p1\.png/ })
    expect(within(listbox).getAllByRole('option').map((o) => o.getAttribute('data-value'))).toEqual([
      'approved',
      'new',
      'annotated',
      'review',
    ])
    vi.mocked(apiPatch).mockRejectedValueOnce(new Error('refused'))
    fireEvent.click(within(listbox).getByRole('option', { name: 'Da correggere' }))
    await screen.findByRole('alert')
    await waitFor(() => expect(status).toHaveTextContent('Approvata'))
    vi.unstubAllGlobals()
  })

  it('recognizes the unread pages in one click and opens the result', async () => {
    state.pages = [page(1, 'new'), page(2, 'new'), page(3, 'approved', 2)]
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Riconosci 2 pagine' }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/progetti/5/riconoscimenti/77'))
    expect(state.posted[0].path).toBe('/projects/5/recognition-runs')
    expect(state.posted[0].body).toMatchObject({ page_ids: [1, 2], engine: 'ocr' })
  })

  it('shows thumbnails first and the register on request with clickable links and delete', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    state.pages = [page(1, 'new', 3, 3), page(2, 'new')]
    renderPage()
    expect(await screen.findByRole('link', { name: /p1\.png/ })).toHaveAttribute('href', '/progetti/5/studio?page=1')
    expect(screen.queryByText('Registro pagine')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Tabella' }))
    expect(await screen.findByText('Registro pagine')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'p1.png' })).toHaveAttribute('href', '/progetti/5/studio?page=1')

    fireEvent.click(screen.getByRole('button', { name: 'Elimina p1.png' }))
    await waitFor(() => expect(state.posted).toContainEqual({ path: '/projects/5/pages/delete', body: { page_ids: [1] } }))
    await waitFor(() => expect(screen.queryByRole('link', { name: 'p1.png' })).not.toBeInTheDocument())
    confirmSpy.mockRestore()
  })

  it('keeps scan report hidden when project loading fails', async () => {
    sessionStorage.setItem('tabularium.scanReport.local.5', JSON.stringify({ found_files: 3, registered: 3, duplicates: 0, unsupported: 0, errors: [] }))
    state.failProject = true
    renderPage()
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.queryByText('Referto di scansione')).not.toBeInTheDocument()
    sessionStorage.removeItem('tabularium.scanReport.local.5')
  })

  it('keeps protocol, pilot and activity on the Advanced page', async () => {
    state.pages = [page(1, 'new')]
    renderPage()
    await screen.findByRole('button', { name: 'Riconosci 1 pagina' })
    expect(screen.queryByText(/Protocollo studio/)).not.toBeInTheDocument()
    expect(screen.queryByText('Pilot iniziale')).not.toBeInTheDocument()
    expect(screen.queryByText('Attività recente')).not.toBeInTheDocument()
    const menu = screen.getByText('Altre azioni').closest('details') as HTMLElement
    expect(within(menu).getByRole('link', { name: 'Avanzate' })).toHaveAttribute('href', '/progetti/5/avanzate')
  })

  it('stages bulk-edit fields until Apply is submitted and avoids apiPatch on per-row Select arrow traversal', async () => {
    vi.mocked(apiPatch).mockClear()
    vi.mocked(apiPatch).mockResolvedValue({})
    state.pages = [page(1, 'new'), page(2, 'new')]
    renderPage()
    await screen.findByRole('link', { name: /p1\.png/ })
    fireEvent.click(screen.getByRole('button', { name: 'Tabella' }))

    // Select both pages to open the bulk-edit module.
    fireEvent.click(await screen.findByLabelText('Seleziona tutte le pagine'))
    const applyBtn = await screen.findByRole('button', { name: 'Applica alle selezionate' })
    expect(applyBtn).toBeDisabled()

    // Changing bulk fields dispatches zero apiPatch calls until submit.
    const pageTypeSelect = screen.getByLabelText('Tipo pagina') as HTMLSelectElement
    const firstPageType = pageTypeSelect.options[1].value
    fireEvent.change(pageTypeSelect, { target: { value: firstPageType } })
    fireEvent.change(screen.getByLabelText('Stato'), { target: { value: 'review' } })
    expect(apiPatch).not.toHaveBeenCalled()
    expect(applyBtn).toBeEnabled()

    // Submitting dispatches one batched apiPatch per selected page.
    fireEvent.click(applyBtn)
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(2))
    expect(apiPatch).toHaveBeenCalledWith('/pages/1', { page_type: firstPageType, status: 'review' })
    expect(apiPatch).toHaveBeenCalledWith('/pages/2', { page_type: firstPageType, status: 'review' })

    // Per-row Select: opening and arrow/Escape traversal dispatches zero apiPatch calls.
    vi.mocked(apiPatch).mockClear()
    const rowStatus = screen.getByRole('combobox', { name: /Stato di p1\.png/ })
    fireEvent.keyDown(rowStatus, { key: 'ArrowDown' })
    const listbox = await screen.findByRole('listbox', { name: /Stato di p1\.png/ })
    const opts = within(listbox).getAllByRole('option')
    fireEvent.keyDown(opts[0], { key: 'ArrowDown' })
    fireEvent.keyDown(opts[1], { key: 'Escape' })
    expect(apiPatch).not.toHaveBeenCalled()

    // Selecting a different option dispatches one apiPatch.
    fireEvent.click(rowStatus)
    const listbox2 = await screen.findByRole('listbox', { name: /Stato di p1\.png/ })
    fireEvent.click(within(listbox2).getByRole('option', { name: 'Annotata' }))
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    expect(apiPatch).toHaveBeenCalledWith('/pages/1', { status: 'annotated' })
  })

  it('aborts in-flight project fetches and drops stale responses on project switch', async () => {
    let resolveProject5!: (v: unknown) => void
    let resolvePages5!: (v: unknown) => void
    const project5Signals: AbortSignal[] = []
    const defaultGet = vi.mocked(apiGet).getMockImplementation()!

    vi.mocked(apiGet).mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path === '/projects/5') {
        if (options?.signal) project5Signals.push(options.signal)
        return new Promise((res) => { resolveProject5 = res })
      }
      if (path === '/projects/5/pages') {
        if (options?.signal) project5Signals.push(options.signal)
        return new Promise((res) => { resolvePages5 = res })
      }
      if (path === '/projects/6') {
        return Promise.resolve({ id: 6, name: 'Nuovo Archivio', archive_dir: null, pages_count: 1 })
      }
      if (path === '/projects/6/pages') {
        return Promise.resolve({ items: [{ ...page(99, 'new'), project_id: 6, rel_path: 'p99.png' }] })
      }
      if (path === '/projects/6/collections') {
        return Promise.resolve({ collections: [], unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} }, total: { pages: 0, with_drafts: 0, by_status: {} } })
      }
      return defaultGet(path, options)
    })

    function Switcher() {
      const navigate = useNavigate()
      return <button type="button" onClick={() => navigate('/progetti/6')}>Go 6</button>
    }

    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/progetti/5']}>
            <Switcher />
            <Routes>
              <Route path="/progetti/:id" element={<ProjectDetailPage />} />
            </Routes>
          </MemoryRouter>
        </TestQueryProvider>,
      )

      await waitFor(() => expect(project5Signals.length).toBe(2))
      expect(project5Signals.every((s) => !s.aborted)).toBe(true)

      // Navigate to project 6 before project 5 finishes loading.
      fireEvent.click(screen.getByRole('button', { name: 'Go 6' }))
      expect(project5Signals.every((s) => s.aborted)).toBe(true)

      expect(await screen.findByRole('heading', { name: 'Nuovo Archivio' })).toBeInTheDocument()
      expect(await screen.findByRole('link', { name: /p99\.png/ })).toBeInTheDocument()

      // Late responses for project 5 must be ignored.
      resolveProject5({ id: 5, name: 'Vecchio Archivio', archive_dir: null, pages_count: 1 })
      resolvePages5({ items: [page(1, 'new')] })
      await Promise.resolve()

      expect(screen.getByRole('heading', { name: 'Nuovo Archivio' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Vecchio Archivio' })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: /p1\.png/ })).not.toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      vi.mocked(apiGet).mockImplementation(defaultGet)
    }
  })

  it('stops scan() polling loop, aborts in-flight poll, and skips confirm on unmount', async () => {
    const defaultGet = vi.mocked(apiGet).getMockImplementation()!
    const defaultPost = vi.mocked(apiPost).getMockImplementation()!
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    let pollCount = 0
    let resolvePoll!: (v: unknown) => void
    let pollSignal: AbortSignal | undefined

    vi.mocked(apiGet).mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path === '/projects/5') {
        return Promise.resolve({ id: 5, name: 'Registri', archive_dir: '/archive', pages_count: 0 })
      }
      if (path === '/projects/5/scan/jobs/job-1') {
        pollCount += 1
        pollSignal = options?.signal
        return new Promise((res) => { resolvePoll = res })
      }
      return defaultGet(path, options)
    })
    vi.mocked(apiPost).mockImplementation(async (path: string, body?: unknown, options?: { signal?: AbortSignal }) => {
      if (path === '/projects/5/scan/start') return { job_id: 'job-1' }
      return defaultPost(path, body, options)
    })

    try {
      const view = renderPage()
      const scanBtn = await screen.findByRole('button', { name: 'Registra pagine dalla cartella' })

      vi.useFakeTimers()
      fireEvent.click(scanBtn)
      // Flush scan/start microtask and advance past the first 500ms polling delay.
      await act(async () => {
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(500)
      })
      expect(pollCount).toBe(1)
      expect(pollSignal?.aborted).toBe(false)

      // Unmount while the scan job poll is in-flight.
      view.unmount()
      expect(pollSignal?.aborted).toBe(true)

      // Resolving the aborted poll with missing pages must NOT trigger confirm or further polls.
      await act(async () => {
        resolvePoll({
          status: 'done',
          report: { found_files: 1, registered: 0, duplicates: 0, unsupported: 0, errors: [], missing: 2 },
        })
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(pollCount).toBe(1)
      expect(confirmSpy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      confirmSpy.mockRestore()
      vi.mocked(apiGet).mockImplementation(defaultGet)
      vi.mocked(apiPost).mockImplementation(defaultPost)
    }
  })
})
