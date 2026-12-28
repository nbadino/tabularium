// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { attachmentFilename } from '../lib/api'
import type { RecognitionRun } from '../lib/types'
import { RunExport } from './RunExport'

const download = vi.fn()
let collections: { id: number; name: string }[] = []

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiDownloadFile: (...args: unknown[]) => download(...args),
}))
vi.mock('./collections', () => ({
  UNASSIGNED: 'none',
  useCollections: () => ({ overview: { collections }, refresh: vi.fn() }),
}))

const run = { id: 24, project_id: 1, state: 'finished' } as RecognitionRun

beforeEach(() => {
  localStorage.clear()
  collections = []
  download.mockReset()
  URL.createObjectURL = vi.fn(() => 'blob:x')
  URL.revokeObjectURL = vi.fn()
})
afterEach(cleanup)

it('offers every format with what it is for, the searchable PDF first', () => {
  render(<RunExport run={run} busyRun={false} primary onError={vi.fn()} />)
  const formats = screen.getAllByRole('radio').slice(0, 5)
  expect(formats.map((radio) => radio.closest('label')?.querySelector('b')?.textContent)).toEqual([
    'PDF ricercabile',
    'Markdown',
    'Testo semplice',
    'Foglio di calcolo',
    'Dati completi',
  ])
  expect(screen.getByRole('radio', { name: /PDF ricercabile/ })).toBeChecked()
  expect(screen.getByRole('radio', { name: /Con le correzioni/ })).toBeChecked()
  expect(screen.getByText(/si cerca, si seleziona e si copia/)).toBeInTheDocument()
  // No collections, no collection picker.
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
})

it('names the button after the file and downloads the chosen text', async () => {
  const user = userEvent.setup()
  download.mockResolvedValue({ blob: new Blob(['# x']), filename: 'volume-raw.md' })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  render(<RunExport run={run} busyRun={false} primary onError={vi.fn()} />)

  await user.click(screen.getByRole('radio', { name: /Markdown/ }))
  await user.click(screen.getByRole('radio', { name: /Come uscito dal modello/ }))
  await user.click(screen.getByRole('button', { name: 'Scarica .md' }))

  await waitFor(() => expect(click).toHaveBeenCalled())
  expect(download.mock.calls[0][0]).toBe(
    '/projects/1/recognition-runs/24/export?scope=raw&format=markdown',
  )
  expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('volume-raw.md')
  // The format is remembered for the next export.
  cleanup()
  render(<RunExport run={run} busyRun={false} primary onError={vi.fn()} />)
  expect(screen.getByRole('radio', { name: /Markdown/ })).toBeChecked()
  click.mockRestore()
})

it('shows the progress while a long file is prepared', async () => {
  const user = userEvent.setup()
  let finish: (value: { blob: Blob; filename: string }) => void = () => {}
  download.mockImplementation((_path: string, onProgress: (bytes: number) => void) => {
    onProgress(3 * 1024 * 1024)
    return new Promise((resolve) => {
      finish = resolve
    })
  })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  render(<RunExport run={run} busyRun={false} primary onError={vi.fn()} />)
  await user.click(screen.getByRole('button', { name: 'Scarica .pdf' }))
  const busy = await screen.findByRole('button', { name: 'Preparazione del file… 3 MB' })
  expect(busy).toBeDisabled()
  finish({ blob: new Blob(['%PDF']), filename: 'volume.pdf' })
  expect(await screen.findByRole('button', { name: 'Scarica .pdf' })).toBeEnabled()
  click.mockRestore()
})

it('waits for the run to finish before exporting', () => {
  render(<RunExport run={run} busyRun primary={false} onError={vi.fn()} />)
  expect(screen.getByRole('button', { name: 'Scarica .pdf' })).toBeDisabled()
  expect(
    screen.getByText('Potrai esportare quando il riconoscimento è terminato.'),
  ).toBeInTheDocument()
})

it('limits the export to one collection when the project has them', async () => {
  const user = userEvent.setup()
  collections = [{ id: 5, name: '1949' }]
  download.mockResolvedValue({ blob: new Blob(['x']), filename: null })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  render(<RunExport run={run} busyRun={false} primary onError={vi.fn()} />)
  await user.click(screen.getByRole('combobox', { name: 'Pagine' }))
  await user.click(screen.getByRole('option', { name: '1949' }))
  await user.click(screen.getByRole('button', { name: 'Scarica .pdf' }))
  await waitFor(() => expect(click).toHaveBeenCalled())
  expect(download.mock.calls[0][0]).toBe(
    '/projects/1/recognition-runs/24/export?scope=reviewed&format=pdf&collection=5',
  )
  expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('tabularium-run-24.pdf')
  click.mockRestore()
})

it('reads the UTF-8 file name first', () => {
  expect(
    attachmentFilename(`attachment; filename="Citt_.pdf"; filename*=UTF-8''Citt%C3%A0.pdf`),
  ).toBe('Città.pdf')
  expect(attachmentFilename('attachment; filename="plain.md"')).toBe('plain.md')
  expect(attachmentFilename(null)).toBeNull()
})

it('filters collections to those present in run items', () => {
  collections = [
    { id: 5, name: '1949' },
    { id: 6, name: 'Unused' },
  ]
  const runWithItems = {
    ...run,
    items: [
      {
        id: 1,
        run_id: 24,
        page_id: 1,
        rel_path: 'a.png',
        page_status: 'new',
        collection_id: 5,
        state: 'finished',
        detected: 1,
        inserted: 1,
        blocks: 1,
        drafts: 0,
        result: null,
        error: null,
        started_at: null,
        ended_at: null,
      },
      {
        id: 2,
        run_id: 24,
        page_id: 2,
        rel_path: 'b.png',
        page_status: 'new',
        collection_id: null,
        state: 'finished',
        detected: 1,
        inserted: 1,
        blocks: 1,
        drafts: 0,
        result: null,
        error: null,
        started_at: null,
        ended_at: null,
      },
    ],
  } as RecognitionRun
  render(<RunExport run={runWithItems} busyRun={false} primary onError={vi.fn()} />)
  const select = screen.getByRole('combobox', { name: 'Pagine' })
  const listbox = select.closest('details')!.querySelector('[role="listbox"]')!
  expect(listbox).toContainHTML('1949')
  expect(listbox).not.toContainHTML('Unused')
})

it('exposes PAGE XML and ALTO XML ZIP downloads for recognition runs', async () => {
  const user = userEvent.setup()
  download.mockResolvedValue({ blob: new Blob(['PK']), filename: 'run-24-alto.zip' })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  render(<RunExport run={run} busyRun={false} primary onError={vi.fn()} />)

  expect(screen.getByRole('radio', { name: /PAGE XML/ })).toBeInTheDocument()
  await user.click(screen.getByRole('radio', { name: /ALTO XML/ }))
  await user.click(screen.getByRole('button', { name: 'Scarica .zip' }))

  await waitFor(() => expect(click).toHaveBeenCalled())
  expect(download.mock.calls[0][0]).toBe(
    '/projects/1/recognition-runs/24/export?scope=reviewed&format=alto_zip',
  )
  expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('run-24-alto.zip')
  click.mockRestore()
})

it('exports recognition run to TEI-XML and Word (.docx) with custom page, label, and tag filters', async () => {
  const user = userEvent.setup()
  download.mockResolvedValue({ blob: new Blob(['<TEI/>']), filename: 'run-24-tei.xml' })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const runWithItems = {
    ...run,
    total_pages: 2,
    items: [
      {
        id: 1,
        run_id: 24,
        page_id: 11,
        rel_path: 'folio_1.png',
        page_status: 'approved',
        collection_id: null,
        state: 'finished',
        detected: 2,
        inserted: 2,
        blocks: 2,
        drafts: 0,
        result: null,
        error: null,
        started_at: null,
        ended_at: null,
      },
      {
        id: 2,
        run_id: 24,
        page_id: 12,
        rel_path: 'folio_2.png',
        page_status: 'approved',
        collection_id: null,
        state: 'finished',
        detected: 2,
        inserted: 2,
        blocks: 2,
        drafts: 0,
        result: null,
        error: null,
        started_at: null,
        ended_at: null,
      },
    ],
  } as RecognitionRun

  render(<RunExport run={runWithItems} busyRun={false} primary onError={vi.fn()} />)

  await user.click(screen.getByRole('radio', { name: /TEI-XML/ }))
  await user.click(screen.getByRole('button', { name: 'Seleziona pagine' }))
  await user.click(screen.getByRole('button', { name: 'Scegli pagine…' }))
  await user.click(screen.getByRole('checkbox', { name: 'folio_2.png' }))
  await user.click(screen.getByRole('button', { name: 'Nessuno' }))
  await user.click(screen.getByRole('button', { name: 'Scarica .xml' }))

  await waitFor(() => expect(click).toHaveBeenCalled())
  expect(download.mock.calls[0][0]).toBe(
    '/projects/1/recognition-runs/24/export?scope=reviewed&format=tei_xml&page_ids=11&tag_mode=none',
  )

  download.mockResolvedValueOnce({ blob: new Blob(['PK']), filename: 'run-24.docx' })
  await user.click(screen.getByRole('radio', { name: /Word/ }))
  await user.click(screen.getByRole('button', { name: 'Scarica .docx' }))
  await waitFor(() => expect(download).toHaveBeenCalledTimes(2))
  expect(download.mock.calls[1][0]).toBe(
    '/projects/1/recognition-runs/24/export?scope=reviewed&format=docx&page_ids=11&tag_mode=none',
  )
  click.mockRestore()
})
