// @vitest-environment jsdom
/**
 * The Pages tab leads with the one thing the project needs next, shows the pages
 * as thumbnails, and keeps the methodological tools (protocol, pilot, activity)
 * on the Advanced page instead of in the way.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { TestQueryProvider } from '../test/queryWrapper'
import { leaveUpload } from '../app/pendingUpload'
import { apiPatch } from '../lib/api'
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

  it('shows one merged selection bar, neutral Approve all, and shared page filtering in both views', async () => {
    state.pages = [page(1, 'new'), page(2, 'new')]
    const { container } = renderPage()
    await screen.findByRole('link', { name: /p1\.png/ })

    // Shared page filter works in thumbnail view and keeps Approve all neutral.
    const approveAll = screen.getByRole('button', { name: 'Approva tutte' })
    expect(approveAll).not.toHaveClass('btn-primary')
    const filterInput = screen.getByLabelText('Filtra pagine')
    fireEvent.change(filterInput, { target: { value: 'p2' } })
    expect(screen.queryByRole('link', { name: /p1\.png/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /p2\.png/ })).toBeInTheDocument()

    // Switching to table view preserves the same filter input and filters the table.
    fireEvent.click(screen.getByRole('button', { name: 'Tabella' }))
    expect(screen.queryByRole('link', { name: 'p1.png' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'p2.png' })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Filtra pagine'), { target: { value: '' } })
    fireEvent.click(await screen.findByLabelText('Seleziona tutte le pagine'))

    // Only one merged selection bar (single Deselect button) and only the workflow banner is btn-primary.
    expect(screen.getAllByTestId('selection-bar')).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Deseleziona' })).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Applica alle selezionate' })).not.toHaveClass('btn-primary')
    expect(container.querySelectorAll('.btn-primary')).toHaveLength(1)
  })
})
