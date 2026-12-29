// @vitest-environment jsdom
/**
 * The Pages tab leads with the one thing the project needs next, shows the pages
 * as thumbnails, and keeps the methodological tools (protocol, pilot, activity)
 * on the Advanced page instead of in the way.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { leaveUpload } from '../app/pendingUpload'
import { setLocale } from '../i18n'
import { apiGet, apiPatch, apiPost } from '../lib/api'
import { TestQueryProvider } from '../test/queryWrapper'
import ProjectDetailPage from './ProjectDetailPage'

const state = vi.hoisted(() => ({
  failProject: false,
  pages: [] as Array<Record<string, unknown>>,
  posted: [] as Array<{ path: string; body: unknown }>,
  zipJobs: [] as Array<Record<string, unknown>>,
  iiifJobs: [] as Array<Record<string, unknown>>,
}))

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path === '/projects/5') {
      if (state.failProject) throw new Error('Not found')
      return { id: 5, name: 'Registri', archive_dir: null, pages_count: state.pages.length }
    }
    if (path === '/projects/5/pages') return { items: state.pages }
    if (path === '/projects/5/zip-jobs') return { items: state.zipJobs }
    if (path === '/projects/5/iiif/jobs') return { items: state.iiifJobs }
    if (path === '/system/prefill-engines')
      return { recommended: 'ocr', ocr: { available: true }, model: { available: false } }
    if (path === '/projects/5/collections')
      return {
        collections: [],
        unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
        total: { pages: 0, with_drafts: 0, by_status: {} },
      }
    return { items: [] }
  }),
  apiPost: vi.fn(async (path: string, body: unknown) => {
    state.posted.push({ path, body })
    if (path === '/projects/5/import-upload/check') return { present_indexes: [] }
    return { id: 77, project_id: 5 }
  }),
  apiPatch: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  ApiError: class ApiError extends Error {},
}))
vi.mock('../app/auth', () => ({
  useAuth: () => ({ enabled: false, user: null }),
  useCanAdminister: () => true,
}))
vi.mock('../app/inference', () => ({ useInference: () => ({ enabled: true, available: false }) }))

const page = (id: number, status: string, blocks = 0, drafts = 0) => ({
  id,
  project_id: 5,
  rel_path: `p${id}.png`,
  status,
  blocks,
  drafts,
  width: 100,
  height: 100,
})

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}

function renderPage(entry = '/projects/5') {
  return render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/projects/:id" element={<ProjectDetailPage />} />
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
  state.zipJobs = []
  state.iiifJobs = []
  sessionStorage.clear()
})

describe('ProjectDetailPage — Pages tab', () => {
  it('an empty project is a place to drop pages', async () => {
    renderPage()
    expect(await screen.findByText('Trascina qui immagini, PDF o uno ZIP')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Scegli i file' })).toBeInTheDocument()
  })

  it('sends the files chosen on the home before the project existed', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: { body: FormData }) => ({
      ok: true,
      status: 200,
      json: async () => ({
        found_files: 1,
        registered: 1,
        duplicates: 0,
        unsupported: 0,
        errors: [],
      }),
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
    const fetchMock = vi.fn(
      async (_url: string, _init: { body: FormData; headers: Record<string, string> }) => ({
        ok: true,
        status: 200,
        json: async () => ({
          found_files: 1,
          registered: 1,
          duplicates: 0,
          unsupported: 0,
          errors: [],
        }),
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const file = new File(['x'], 'p1.png')
    Object.defineProperty(file, 'webkitRelativePath', { value: '1890/p1.png' })
    renderPage()
    const area = (await screen.findByText('Trascina qui immagini, PDF o uno ZIP')).parentElement!
    // Outside the area the browser must not open the file in place of the app.
    expect(
      fireEvent.drop(document.body, { dataTransfer: { types: ['Files'], files: [file] } }),
    ).toBe(false)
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
    fireEvent.drop(container.firstElementChild!, {
      dataTransfer: {
        types: ['application/x-tabularium-pages', 'Files'],
        files: [new File(['x'], 'image.jpg')],
      },
    })
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Tabella' }))
    const status = await screen.findByRole('combobox', { name: /Stato di p1\.png/ })
    fireEvent.click(status)
    const listbox = await screen.findByRole('listbox', { name: /Stato di p1\.png/ })
    expect(
      within(listbox)
        .getAllByRole('option')
        .map((o) => o.getAttribute('data-value')),
    ).toEqual(['approved', 'new', 'annotated', 'review'])
    vi.mocked(apiPatch).mockRejectedValueOnce(new Error('refused'))
    fireEvent.click(within(listbox).getByRole('option', { name: 'Da correggere' }))
    await screen.findByRole('alert')
    await waitFor(() => expect(status).toHaveTextContent('Approvata'))
    vi.unstubAllGlobals()
  })

  it('recognizes the unread pages in one click and opens the result', async () => {
    state.pages = [page(1, 'new'), page(2, 'new'), page(3, 'approved', 2)]
    renderPage()
    const setupLink = await screen.findByRole('link', { name: 'Configura un modello' })
    expect(setupLink).toHaveAttribute('href', '/models?returnTo=%2Fprojects%2F5')
    fireEvent.click(await screen.findByRole('button', { name: 'Riconosci 2 pagine' }))
    await waitFor(() =>
      expect(screen.getByTestId('where')).toHaveTextContent('/projects/5/recognitions/77'),
    )
    expect(state.posted[0].path).toBe('/projects/5/recognition-runs')
    expect(state.posted[0].body).toMatchObject({ page_ids: [1, 2], engine: 'ocr' })
  })

  it('shows thumbnails first and the register on request with clickable links and delete', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    state.pages = [page(1, 'new', 3, 3), page(2, 'new')]
    renderPage()
    expect(await screen.findByRole('link', { name: /p1\.png/ })).toHaveAttribute(
      'href',
      '/projects/5/studio?page=1',
    )
    expect(screen.queryByText('Registro pagine')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Tabella' }))
    expect(await screen.findByText('Registro pagine')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'p1.png' })).toHaveAttribute(
      'href',
      '/projects/5/studio?page=1',
    )

    const deleteBtn = screen.getByRole('button', { name: 'Elimina p1.png' })
    expect(deleteBtn).toHaveTextContent('Elimina')
    fireEvent.click(deleteBtn)
    await waitFor(() =>
      expect(state.posted).toContainEqual({
        path: '/projects/5/pages/delete',
        body: { page_ids: [1] },
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: 'p1.png' })).not.toBeInTheDocument(),
    )
    confirmSpy.mockRestore()
  })

  it('accepts legacy Italian vista=tabella query parameter', async () => {
    state.pages = [page(1, 'new', 1, 0)]
    renderPage('/projects/5?vista=tabella')
    expect(await screen.findByText('Registro pagine')).toBeInTheDocument()
  })

  it('keeps scan report hidden when project loading fails', async () => {
    sessionStorage.setItem(
      'tabularium.scanReport.local.5',
      JSON.stringify({ found_files: 3, registered: 3, duplicates: 0, unsupported: 0, errors: [] }),
    )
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
    expect(within(menu).getByRole('link', { name: 'Avanzate' })).toHaveAttribute(
      'href',
      '/projects/5/advanced',
    )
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
    const pageTypeSelect = screen.getByRole('combobox', { name: 'Tipo pagina' })
    fireEvent.click(pageTypeSelect)
    const pageTypeListbox = await screen.findByRole('listbox', { name: 'Tipo pagina' })
    const firstPageTypeBtn = within(pageTypeListbox).getAllByRole('option')[1]
    const firstPageType = firstPageTypeBtn.getAttribute('data-value')!
    fireEvent.click(firstPageTypeBtn)
    const bulkStatusSelect = screen.getByRole('combobox', { name: 'Stato' })
    fireEvent.click(bulkStatusSelect)
    const bulkStatusListbox = await screen.findByRole('listbox', { name: 'Stato' })
    fireEvent.click(bulkStatusListbox.querySelector<HTMLButtonElement>('[data-value="review"]')!)
    expect(apiPatch).not.toHaveBeenCalled()
    expect(applyBtn).toBeEnabled()

    // Submitting dispatches one batched apiPatch per selected page.
    fireEvent.click(applyBtn)
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(2))
    expect(apiPatch).toHaveBeenCalledWith('/pages/1', {
      page_type: firstPageType,
      status: 'review',
    })
    expect(apiPatch).toHaveBeenCalledWith('/pages/2', {
      page_type: firstPageType,
      status: 'review',
    })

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

  it('restores active and recent ZIP/IIIF jobs on mount, supports inline IIIF stop, summary modal, and dismiss', async () => {
    state.pages = [page(1, 'new')]
    state.zipJobs = [
      {
        id: 'z1',
        filename: 'vol2.zip',
        status: 'running',
        phase: 'registering',
        current: 34,
        total: 120,
        report: null,
        error: null,
      },
    ]
    state.iiifJobs = [
      {
        id: 'i-run',
        label: 'MS 100',
        status: 'running',
        current: 5,
        total: 20,
        report: null,
        error: null,
      },
      {
        id: 'i-done',
        label: 'Bodleian MS 412',
        status: 'done',
        current: 10,
        total: 10,
        report: {
          registered: 8,
          duplicates: 0,
          already_present: 0,
          failed: 2,
          reduced: 0,
          cancelled: false,
          stopped: null,
          errors: ['folio_019r.jpg', 'folio_024v.jpg'],
        },
        error: null,
      },
    ]
    renderPage()
    const panel = await screen.findByRole('region', { name: 'Attività di importazione' })
    expect(
      within(panel).getByText(/Importazione di vol2\.zip: pagina 34 di 120/),
    ).toBeInTheDocument()
    expect(within(panel).getByText(/MS 100/)).toBeInTheDocument()
    expect(within(panel).getByText(/Bodleian MS 412/)).toBeInTheDocument()
    expect(within(panel).getByText('folio_019r.jpg · folio_024v.jpg')).toBeInTheDocument()

    // Inline Stop for running IIIF job
    fireEvent.click(within(panel).getByRole('button', { name: 'Interrompi' }))
    await waitFor(() =>
      expect(state.posted).toContainEqual({
        path: '/projects/5/iiif/jobs/i-run/cancel',
        body: undefined,
      }),
    )

    // View summary modal for finished IIIF job
    fireEvent.click(within(panel).getByRole('button', { name: 'Vedi riepilogo' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('8 pagine importate.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Chiudi' }))

    // Dismiss terminal IIIF job
    fireEvent.click(within(panel).getByRole('button', { name: 'Chiudi' }))
    await waitFor(() =>
      expect(within(panel).queryByText(/Bodleian MS 412/)).not.toBeInTheDocument(),
    )
  })

  it('supports upload cancellation, beforeunload guard, and queues concurrent drops', async () => {
    let resolveFirst: ((value: unknown) => void) | null = null
    const signals: Array<AbortSignal | undefined> = []
    const uploadedNames: string[] = []
    const fetchMock = vi.fn((_url: string, init: { body: FormData; signal?: AbortSignal }) => {
      signals.push(init.signal)
      const file = init.body.get('files') as File
      uploadedNames.push(file.name)
      if (uploadedNames.length === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          found_files: 1,
          registered: 1,
          duplicates: 0,
          unsupported: 0,
          errors: [],
        }),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    state.pages = [page(1, 'new')]
    const { container } = renderPage()
    await screen.findByRole('link', { name: /p1\.png/ })

    // Drop first file -> starts upload
    fireEvent.drop(container.firstElementChild!, {
      dataTransfer: { types: ['Files'], files: [new File(['a'], 'a.png')] },
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    // beforeunload is prevented while uploading
    const unloadEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unloadEvent)
    expect(unloadEvent.defaultPrevented).toBe(true)

    // Dropping a second file while uploading queues it visibly and auto-uploads after first finishes
    fireEvent.drop(container.firstElementChild!, {
      dataTransfer: { types: ['Files'], files: [new File(['b'], 'b.png')] },
    })
    expect(await screen.findByText('1 file in coda')).toBeInTheDocument()

    // Finish first upload -> second queued file uploads automatically
    resolveFirst!({
      ok: true,
      status: 200,
      json: async () => ({
        found_files: 1,
        registered: 1,
        duplicates: 0,
        unsupported: 0,
        errors: [],
      }),
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(uploadedNames).toEqual(['a.png', 'b.png'])

    // Now test cancelling an active upload
    const abortableFetch = vi.fn(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          )
        }),
    )
    vi.stubGlobal('fetch', abortableFetch)
    fireEvent.drop(container.firstElementChild!, {
      dataTransfer: { types: ['Files'], files: [new File(['c'], 'c.png')] },
    })
    const cancelBtn = await screen.findByRole('button', { name: 'Annulla' })
    fireEvent.click(cancelBtn)
    expect(await screen.findByText(/Caricamento annullato dopo 0 di 1 file/)).toBeInTheDocument()
    vi.unstubAllGlobals()
  })

  it('retains failed File objects and retries them in one click without reopening the file picker', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 505,
        text: async () => 'Upstream error',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          found_files: 1,
          registered: 1,
          duplicates: 0,
          unsupported: 0,
          errors: [],
        }),
      })
    vi.stubGlobal('fetch', fetchMock)
    state.pages = [page(1, 'new')]
    const { container } = renderPage()
    await screen.findByRole('link', { name: /p1\.png/ })

    fireEvent.drop(container.firstElementChild!, {
      dataTransfer: { types: ['Files'], files: [new File(['bad'], 'retry_me.png')] },
    })
    const retryBtn = await screen.findByRole('button', { name: 'Riprova 1 file fallito' })
    fireEvent.click(retryBtn)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    const retryForm = fetchMock.mock.calls[1][1].body as FormData
    expect((retryForm.get('files') as File).name).toBe('retry_me.png')
    vi.unstubAllGlobals()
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
    expect(screen.getByRole('button', { name: 'Applica alle selezionate' })).not.toHaveClass(
      'btn-primary',
    )
    expect(container.querySelectorAll('.btn-primary')).toHaveLength(1)
  })
  it('aborts in-flight project fetches and drops stale responses on project switch', async () => {
    let resolveProject5!: (v: unknown) => void
    let resolvePages5!: (v: unknown) => void
    const project5Signals: AbortSignal[] = []
    const defaultGet = vi.mocked(apiGet).getMockImplementation()!

    vi.mocked(apiGet).mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path === '/projects/5') {
        if (options?.signal) project5Signals.push(options.signal)
        return new Promise((res) => {
          resolveProject5 = res
        })
      }
      if (path === '/projects/5/pages') {
        if (options?.signal) project5Signals.push(options.signal)
        return new Promise((res) => {
          resolvePages5 = res
        })
      }
      if (path === '/projects/6') {
        return Promise.resolve({ id: 6, name: 'Nuovo Archivio', archive_dir: null, pages_count: 1 })
      }
      if (path === '/projects/6/pages') {
        return Promise.resolve({
          items: [{ ...page(99, 'new'), project_id: 6, rel_path: 'p99.png' }],
        })
      }
      if (path === '/projects/6/collections') {
        return Promise.resolve({
          collections: [],
          unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
          total: { pages: 0, with_drafts: 0, by_status: {} },
        })
      }
      return defaultGet(path, options)
    })

    function Switcher() {
      const navigate = useNavigate()
      return (
        <button type="button" onClick={() => navigate('/progetti/6')}>
          Go 6
        </button>
      )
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
        return new Promise((res) => {
          resolvePoll = res
        })
      }
      return defaultGet(path, options)
    })
    vi.mocked(apiPost).mockImplementation(
      async (path: string, body?: unknown, options?: { signal?: AbortSignal }) => {
        if (path === '/projects/5/scan/start') return { job_id: 'job-1' }
        return defaultPost(path, body, options)
      },
    )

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
          report: {
            found_files: 1,
            registered: 0,
            duplicates: 0,
            unsupported: 0,
            errors: [],
            missing: 2,
          },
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

  it('keeps Date, Issue, and Page Number columns visible with min-widths in Table view for inline editing', async () => {
    vi.mocked(apiPatch).mockClear()
    vi.mocked(apiPatch).mockResolvedValue({})
    state.pages = [
      {
        ...page(1, 'new'),
        issue_date: '1902-05-14',
        issue_no: '12',
        page_no: '3',
      },
    ]
    renderPage()
    await screen.findByRole('link', { name: /p1\.png/ })
    fireEvent.click(screen.getByRole('button', { name: 'Tabella' }))

    const dateInput = await screen.findByLabelText(/Data edizione di/)
    const issueInput = screen.getByLabelText(/Annata o numero di/)
    const pageNoInput = screen.getByLabelText(/Numero di pagina di/)

    const dateTd = dateInput.closest('td')!
    const issueTd = issueInput.closest('td')!
    const pageNoTd = pageNoInput.closest('td')!

    expect(dateTd.className).not.toContain('hidden')
    expect(dateTd.className).not.toContain('xl:table-cell')
    expect(dateTd.className).toContain('min-w-32')

    expect(issueTd.className).not.toContain('hidden')
    expect(issueTd.className).not.toContain('xl:table-cell')
    expect(issueTd.className).toContain('min-w-28')

    expect(pageNoTd.className).not.toContain('hidden')
    expect(pageNoTd.className).not.toContain('xl:table-cell')
    expect(pageNoTd.className).toContain('min-w-16')

    const headers = screen.getAllByRole('columnheader')
    const dateTh = headers.find((h) => h.className.includes('min-w-32'))
    const issueTh = headers.find((h) => h.className.includes('min-w-28'))
    const pageNoTh = headers.find((h) => h.className.includes('min-w-16'))
    expect(dateTh).toBeDefined()
    expect(issueTh).toBeDefined()
    expect(pageNoTh).toBeDefined()
    for (const th of [dateTh!, issueTh!, pageNoTh!]) {
      expect(th.className).not.toContain('hidden')
      expect(th.className).not.toContain('xl:table-cell')
    }

    fireEvent.change(pageNoInput, { target: { value: '7' } })
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/pages/1', {
        page_no: '7',
      }),
    )
  })

  it('shows Transform menu in selection bar, runs Rotate 90° CW, and refreshes thumbnails', async () => {
    setLocale('en')
    const defaultGet = vi.mocked(apiGet).getMockImplementation()!
    const defaultPost = vi.mocked(apiPost).getMockImplementation()!
    state.pages = [page(1, 'new', 0), page(2, 'new', 0)]
    let pollCalls = 0

    vi.mocked(apiPost).mockImplementation(async (path: string, body?: unknown) => {
      state.posted.push({ path, body })
      if (path === '/projects/5/pages/transform') {
        return { job_id: 'tr-1', status: 'running', total: 2 }
      }
      return defaultPost(path, body)
    })
    vi.mocked(apiGet).mockImplementation(
      async (path: string, options?: { signal?: AbortSignal }) => {
        if (path === '/projects/5/pages/transform/tr-1') {
          pollCalls += 1
          return {
            id: 'tr-1',
            project_id: 5,
            status: 'done',
            operation: 'rotate',
            angle: 90,
            current: 2,
            total: 2,
            transformed_ids: [1, 2],
            skipped_ids: [],
            noop_ids: [],
            failed: [],
            cancelled: false,
          }
        }
        return defaultGet(path, options)
      },
    )

    try {
      renderPage()
      await screen.findByText('p1.png')
      fireEvent.click(screen.getByRole('button', { name: 'Select all (2)' }))
      const bar = await screen.findByTestId('selection-bar')
      const menuTrigger = within(bar).getByText('Transform')
      fireEvent.click(menuTrigger)

      expect(screen.getByRole('button', { name: 'Rotate 90° CCW' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Rotate 90° CW' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Rotate 180°' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Auto-deskew' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Reset transform' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Rotate 90° CW' }))

      await waitFor(() =>
        expect(state.posted).toContainEqual({
          path: '/projects/5/pages/transform',
          body: { page_ids: [1, 2], operation: 'rotate', angle: 90 },
        }),
      )

      const banner = await screen.findByTestId('batch-transform-banner')
      await waitFor(() => expect(pollCalls).toBeGreaterThanOrEqual(1))
      await waitFor(() => expect(banner).toHaveTextContent('Rotate 90° CW completed'))
      expect(banner).toHaveTextContent('2 transformed')

      // Thumbnails get a cache-busting ?v= query parameter without a full reload.
      await waitFor(() => {
        const imgs = document.querySelectorAll<HTMLImageElement>('img[src*="/pages/1/thumbnail"]')
        expect(imgs.length).toBeGreaterThan(0)
        expect(imgs[0].getAttribute('src')).toMatch(/\/pages\/1\/thumbnail\?v=\d+/)
      })
    } finally {
      setLocale('it')
      vi.mocked(apiGet).mockImplementation(defaultGet)
      vi.mocked(apiPost).mockImplementation(defaultPost)
    }
  })

  it('says annotated pages are skipped and reports how many', async () => {
    setLocale('en')
    const defaultGet = vi.mocked(apiGet).getMockImplementation()!
    const defaultPost = vi.mocked(apiPost).getMockImplementation()!
    state.pages = [page(1, 'annotated', 3), page(2, 'new', 0)]

    vi.mocked(apiPost).mockImplementation(async (path: string, body?: unknown) => {
      state.posted.push({ path, body })
      if (path === '/projects/5/pages/transform') {
        return { job_id: 'tr-2', status: 'running', total: 2 }
      }
      return defaultPost(path, body)
    })
    vi.mocked(apiGet).mockImplementation(
      async (path: string, options?: { signal?: AbortSignal }) => {
        if (path === '/projects/5/pages/transform/tr-2') {
          return {
            id: 'tr-2',
            project_id: 5,
            status: 'done',
            operation: 'deskew',
            angle: null,
            current: 2,
            total: 2,
            transformed_ids: [2],
            skipped_ids: [1],
            noop_ids: [],
            failed: [],
            cancelled: false,
          }
        }
        return defaultGet(path, options)
      },
    )

    try {
      renderPage()
      await screen.findByText('p1.png')
      fireEvent.click(screen.getByRole('button', { name: 'Select all (2)' }))
      const bar = await screen.findByTestId('selection-bar')
      fireEvent.click(within(bar).getByText('Transform'))
      expect(screen.getByText('1 annotated page will be skipped')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Auto-deskew' }))

      await waitFor(() =>
        expect(state.posted).toContainEqual({
          path: '/projects/5/pages/transform',
          body: { page_ids: [1, 2], operation: 'deskew' },
        }),
      )
      const banner = await screen.findByTestId('batch-transform-banner')
      await waitFor(() => expect(banner).toHaveTextContent('1 skipped'))
    } finally {
      setLocale('it')
      vi.mocked(apiGet).mockImplementation(defaultGet)
      vi.mocked(apiPost).mockImplementation(defaultPost)
    }
  })

  it('cancels an in-progress batch transform from the banner and reports exact counts', async () => {
    setLocale('en')
    const defaultGet = vi.mocked(apiGet).getMockImplementation()!
    const defaultPost = vi.mocked(apiPost).getMockImplementation()!
    state.pages = [page(1, 'new', 0), page(2, 'new', 0), page(3, 'new', 0)]
    let cancelled = false

    vi.mocked(apiPost).mockImplementation(async (path: string, body?: unknown) => {
      state.posted.push({ path, body })
      if (path === '/projects/5/pages/transform') {
        return { job_id: 'tr-3', status: 'running', total: 3 }
      }
      if (path === '/projects/5/pages/transform/tr-3/cancel') {
        cancelled = true
        return { cancelling: true }
      }
      return defaultPost(path, body)
    })
    vi.mocked(apiGet).mockImplementation(
      async (path: string, options?: { signal?: AbortSignal }) => {
        if (path === '/projects/5/pages/transform/tr-3') {
          return {
            id: 'tr-3',
            project_id: 5,
            status: cancelled ? 'cancelled' : 'running',
            operation: 'deskew',
            angle: null,
            current: 1,
            total: 3,
            transformed_ids: [1],
            skipped_ids: [],
            noop_ids: [],
            failed: [],
            cancelled,
          }
        }
        return defaultGet(path, options)
      },
    )

    try {
      renderPage()
      await screen.findByText('p1.png')
      fireEvent.click(screen.getByRole('button', { name: 'Select all (3)' }))
      const bar = await screen.findByTestId('selection-bar')
      fireEvent.click(within(bar).getByText('Transform'))
      fireEvent.click(screen.getByRole('button', { name: 'Auto-deskew' }))

      const cancelBtn = await screen.findByTestId('batch-transform-cancel')
      fireEvent.click(cancelBtn)

      await waitFor(() =>
        expect(state.posted).toContainEqual({
          path: '/projects/5/pages/transform/tr-3/cancel',
          body: undefined,
        }),
      )

      const banner = await screen.findByTestId('batch-transform-banner')
      await waitFor(() => expect(banner).toHaveTextContent('Auto-deskew cancelled'))
      expect(banner).toHaveTextContent('1 transformed')
      expect(banner).toHaveTextContent('2 remaining')
    } finally {
      setLocale('it')
      vi.mocked(apiGet).mockImplementation(defaultGet)
      vi.mocked(apiPost).mockImplementation(defaultPost)
    }
  })
})
