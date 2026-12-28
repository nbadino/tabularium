// @vitest-environment jsdom
/**
 * A ZIP goes up in pieces, is inspected, and only an archive with several folders
 * asks the user how to import it. The summary says what was imported and why the
 * rest was skipped.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { uploadZip } from '../lib/zipImport'
import { ConfirmProvider } from './confirm'
import ZipImportDialog from './ZipImportDialog'

const state = vi.hoisted(() => ({
  plan: {} as Record<string, unknown>,
  received: 0,
  posts: [] as Array<{ path: string; body: unknown }>,
  jobs: [] as Array<Record<string, unknown>>,
}))

const report = {
  root: '',
  files: 3,
  folders: [],
  loose_files: 0,
  needs_choice: false,
  skipped: [{ name: 'notes.txt', reason: 'not_image' }],
  skipped_counts: { not_image: 1 },
  skipped_total: 1,
  ignored: 2,
  registered: 3,
  duplicates: 0,
  unsupported: 0,
  errors: [],
  collections: [{ id: 1, name: 'Registri', created: true, pages: 2 }],
  unassigned_pages: 1,
}

vi.mock('../lib/api', () => ({
  ApiError: class extends Error {},
  apiPost: vi.fn(async (path: string, body: unknown) => {
    state.posts.push({ path, body })
    if (path.endsWith('/zip-uploads')) return { upload_id: 'u1', chunk_size: 4 }
    if (path.endsWith('/inspect')) return state.plan
    if (path.endsWith('/import')) return { job_id: 'j1' }
    return {}
  }),
  apiGet: vi.fn(async (path: string) => {
    if (path.endsWith('/zip-uploads/u1'))
      return { received: state.received, size: 10, imported: false }
    if (path.endsWith('/collections')) {
      return {
        collections: [
          {
            id: 7,
            name: 'Lettere',
            pages: 4,
            with_drafts: 0,
            by_status: {},
            created_at: '',
            updated_at: '',
          },
        ],
        unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
        total: { pages: 4, with_drafts: 0, by_status: {} },
      }
    }
    if (state.jobs.length > 0) {
      return state.jobs.length > 1 ? state.jobs.shift() : state.jobs[0]
    }
    return {
      id: 'j1',
      filename: 'Lloyds.zip',
      status: 'done',
      phase: 'registering',
      current: 3,
      total: 3,
      report,
      error: null,
    }
  }),
}))

const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
vi.stubGlobal('fetch', fetchMock)

afterEach(() => {
  cleanup()
  state.posts = []
  state.jobs = []
  fetchMock.mockClear()
})

const file = () => new File(['0123456789'], 'Lloyds.zip', { type: 'application/zip' })

describe('uploadZip retries', () => {
  it('sends a piece again after the connection drops', async () => {
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError('network')
    })
    state.received = 0
    const seen: Array<[number, boolean | undefined]> = []
    await uploadZip(
      5,
      file(),
      (sent, _size, retrying) => seen.push([sent, retrying]),
      undefined,
      [0, 0],
    )
    const offsets = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]).split('offset=')[1])
    expect(offsets).toEqual(['0', '0', '4', '8'])
    expect(seen).toContainEqual([0, true])
    expect(seen[seen.length - 1]).toEqual([10, undefined])
  })

  it('resumes from what the server holds when an answer was lost', async () => {
    // the piece at 4 arrived but its answer did not: the server holds 8 bytes
    fetchMock
      .mockImplementationOnce(async () => new Response('{}', { status: 200 }))
      .mockImplementationOnce(async () => new Response('{"detail":"bad gateway"}', { status: 502 }))
    state.received = 8
    await uploadZip(5, file(), () => {}, undefined, [0])
    const offsets = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]).split('offset=')[1])
    expect(offsets).toEqual(['0', '4', '8'])
  })

  it('gives up on a refusal that a new attempt cannot fix, and after the last attempt', async () => {
    fetchMock.mockImplementationOnce(
      async () => new Response('{"detail":"too large"}', { status: 413 }),
    )
    await expect(uploadZip(5, file(), () => {}, undefined, [0])).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fetchMock.mockClear()
    fetchMock.mockImplementation(async () => {
      throw new TypeError('network')
    })
    await expect(uploadZip(5, file(), () => {}, undefined, [0, 0])).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }))
  })
})

describe('ZipImportDialog', () => {
  it('uploads in chunks of the size the server asks for', async () => {
    const seen: number[] = []
    await uploadZip(5, file(), (sent) => seen.push(sent))
    const urls = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]))
    expect(urls).toEqual([
      '/api/projects/5/zip-uploads/u1?offset=0',
      '/api/projects/5/zip-uploads/u1?offset=4',
      '/api/projects/5/zip-uploads/u1?offset=8',
    ])
    expect(seen[seen.length - 1]).toBe(10)
  })

  it('asks which collection, proposing a new one named after the archive', async () => {
    state.plan = { ...report, root: 'Archivio/LSI1950', needs_choice: false }
    const onImported = vi.fn()
    render(
      <ZipImportDialog
        projectId={5}
        file={file()}
        collectionId={null}
        onClose={() => {}}
        onImported={onImported}
      />,
    )
    expect(await screen.findByText('In quale collezione?')).toBeInTheDocument()
    expect(state.posts.some((p) => p.path.endsWith('/import'))).toBe(false)
    expect(screen.getByLabelText('Nome')).toHaveValue('LSI1950')
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }))
    await waitFor(() => expect(onImported).toHaveBeenCalled())
    expect(state.posts.find((p) => p.path.endsWith('/import'))?.body).toEqual({
      layout: 'flat',
      collection_name: 'LSI1950',
    })
    expect(screen.getByText('3 pagine importate')).toBeInTheDocument()
    expect(screen.getAllByText(/non è un’immagine né un PDF/).length).toBeGreaterThan(0)
  })

  it('preselects the collection being viewed, and can send none', async () => {
    state.plan = { ...report, needs_choice: false }
    const onImported = vi.fn()
    render(
      <ZipImportDialog
        projectId={5}
        file={file()}
        collectionId={7}
        onClose={() => {}}
        onImported={onImported}
      />,
    )
    await screen.findByText('In quale collezione?')
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Collezione esistente' })).toHaveTextContent(
        'Lettere',
      ),
    )
    fireEvent.click(screen.getByLabelText('Senza collezione'))
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }))
    await waitFor(() => expect(onImported).toHaveBeenCalled())
    expect(state.posts.find((p) => p.path.endsWith('/import'))?.body).toEqual({
      layout: 'flat',
      collection_id: null,
    })
  })

  it('asks between one collection per folder and all together', async () => {
    state.plan = {
      ...report,
      needs_choice: true,
      folders: [
        { name: 'Lettere', files: 1 },
        { name: 'Registri', files: 2 },
      ],
      loose_files: 1,
    }
    const onImported = vi.fn()
    render(
      <ZipImportDialog
        projectId={5}
        file={file()}
        collectionId={null}
        onClose={() => {}}
        onImported={onImported}
      />,
    )
    expect(await screen.findByText('Lettere')).toBeInTheDocument()
    expect(state.posts.some((p) => p.path.endsWith('/import'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }))
    await waitFor(() => expect(onImported).toHaveBeenCalled())
    expect(state.posts.find((p) => p.path.endsWith('/import'))?.body).toEqual({
      layout: 'collections',
    })
  })

  it('hands off a running job on unmount without clearing progress', async () => {
    state.plan = { ...report, needs_choice: false }
    state.jobs = [
      {
        id: 'j1',
        filename: 'Lloyds.zip',
        status: 'running',
        phase: 'registering',
        current: 1,
        total: 3,
        report: null,
        error: null,
      },
    ]
    const onJobStarted = vi.fn()
    const onProgress = vi.fn()
    const onImported = vi.fn()
    const { unmount } = render(
      <ZipImportDialog
        projectId={5}
        file={file()}
        collectionId={null}
        onClose={() => {}}
        onImported={onImported}
        onProgress={onProgress}
        onJobStarted={onJobStarted}
        pollMs={50}
      />,
    )
    await screen.findByText('In quale collezione?')
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }))
    await waitFor(() =>
      expect(onJobStarted).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'j1', filename: 'Lloyds.zip', status: 'running' }),
      ),
    )
    unmount()
    await new Promise((r) => setTimeout(r, 20))
    expect(onProgress).not.toHaveBeenCalledWith(null)
  })

  it('shows bundled METS/XML options, annotating progress, and annotation totals in summary', async () => {
    state.plan = {
      ...report,
      files: 24,
      xml_files: 24,
      has_mets: true,
      mets_filename: 'METS.xml',
      xml_formats: ['PAGE XML'],
      needs_choice: false,
    }
    state.jobs = [
      {
        id: 'j1',
        filename: 'Lloyds.zip',
        status: 'running',
        phase: 'annotating',
        current: 12,
        total: 24,
        report: null,
        error: null,
      },
      {
        id: 'j1',
        filename: 'Lloyds.zip',
        status: 'done',
        phase: 'annotating',
        current: 24,
        total: 24,
        report: {
          ...report,
          registered: 24,
          annotations_imported: true,
          annotation_mode: 'merge',
          annotations_pages_updated: 24,
          annotations_blocks_imported: 140,
          annotations_unmatched: 0,
        },
        error: null,
      },
    ]
    const onImported = vi.fn()
    render(
      <ZipImportDialog
        projectId={5}
        file={file()}
        collectionId={null}
        onClose={() => {}}
        onImported={onImported}
        pollMs={10}
      />,
    )
    expect(await screen.findByText(/METS\.xml rilevato/)).toBeInTheDocument()
    expect(screen.getByText('24 PAGE XML')).toBeInTheDocument()
    const toggle = screen.getByRole('checkbox', {
      name: /Importa le annotazioni XML incluse come bozze/,
    })
    expect(toggle).toBeChecked()
    fireEvent.click(screen.getByLabelText('Unisci alle esistenti'))
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }))

    expect(await screen.findByText(/Importo le annotazioni: 12 di 24/)).toBeInTheDocument()
    await waitFor(() => expect(onImported).toHaveBeenCalled())
    expect(state.posts.find((p) => p.path.endsWith('/import'))?.body).toEqual({
      layout: 'flat',
      collection_name: 'Lloyds',
      import_annotations: true,
      annotation_mode: 'merge',
    })
    expect(screen.getByText(/140 blocchi bozza importati su 24 pagine/)).toBeInTheDocument()
  })

  it('allows unchecking bundled annotations and hides controls for image-only archives', async () => {
    state.plan = {
      ...report,
      files: 2,
      xml_files: 2,
      has_mets: false,
      mets_filename: null,
      xml_formats: ['ALTO XML'],
      needs_choice: false,
    }
    const onImported = vi.fn()
    render(
      <ZipImportDialog
        projectId={5}
        file={file()}
        collectionId={null}
        onClose={() => {}}
        onImported={onImported}
      />,
    )
    const toggle = await screen.findByRole('checkbox', {
      name: /Importa le annotazioni XML incluse come bozze/,
    })
    expect(screen.queryByText(/METS\.xml rilevato/)).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(screen.queryByLabelText('Unisci alle esistenti')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }))
    await waitFor(() => expect(onImported).toHaveBeenCalled())
    expect(state.posts.find((p) => p.path.endsWith('/import'))?.body).toEqual({
      layout: 'flat',
      collection_name: 'Lloyds',
      import_annotations: false,
      annotation_mode: 'replace_drafts',
    })
  })

  it('asks before overwriting the blocks of the pages, and only imports once accepted', async () => {
    state.plan = { ...report, xml_files: 2, xml_formats: ['PAGE XML'], needs_choice: false }
    const onImported = vi.fn()
    render(
      <ConfirmProvider>
        <ZipImportDialog
          projectId={5}
          file={file()}
          collectionId={null}
          onClose={() => {}}
          onImported={onImported}
        />
      </ConfirmProvider>,
    )
    const imports = () => state.posts.filter((p) => p.path.endsWith('/import'))
    fireEvent.click(await screen.findByLabelText('Sovrascrivi tutti i blocchi'))
    fireEvent.click(screen.getByRole('button', { name: 'Importa' }))
    let asked = await screen.findByRole('dialog', { name: 'Sovrascrivi tutti i blocchi' })
    expect(asked).toHaveTextContent('incluso il lavoro verificato')
    fireEvent.click(within(asked).getByRole('button', { name: 'Annulla' }))
    await waitFor(() => expect(asked).not.toBeInTheDocument())
    expect(imports()).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Importa' }))
    asked = await screen.findByRole('dialog', { name: 'Sovrascrivi tutti i blocchi' })
    fireEvent.click(within(asked).getByRole('button', { name: 'Importa' }))
    await waitFor(() => expect(onImported).toHaveBeenCalled())
    expect(imports()[0].body).toMatchObject({ annotation_mode: 'replace' })
  })
})
