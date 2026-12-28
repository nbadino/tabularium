// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { ApiError } from '../lib/api'
import type { CollectionsOverview, PageItem } from '../lib/types'
import ExportDialog from './ExportDialog'

const download = vi.fn()

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiDownloadFile: (...args: unknown[]) => download(...args),
}))

const pages: PageItem[] = [
  {
    id: 1,
    project_id: 5,
    rel_path: 'p1.png',
    status: 'approved',
    blocks: 3,
    drafts: 0,
    width: 800,
    height: 1200,
    collection_id: 10,
  } as PageItem,
  {
    id: 2,
    project_id: 5,
    rel_path: 'p2.png',
    status: 'approved',
    blocks: 2,
    drafts: 0,
    width: 800,
    height: 1200,
    collection_id: 10,
  } as PageItem,
  {
    id: 3,
    project_id: 5,
    rel_path: 'p3.png',
    status: 'draft',
    blocks: 1,
    drafts: 1,
    width: 800,
    height: 1200,
    collection_id: null,
  } as PageItem,
]

const overview: CollectionsOverview = {
  collections: [
    {
      id: 10,
      name: 'Demografia',
      pages: 2,
      with_drafts: 0,
      by_status: { approved: 2 },
      cover_page_id: 1,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    },
  ],
  unassigned: { key: 'none', pages: 1, with_drafts: 1, by_status: { draft: 1 } },
  total: { pages: 3, with_drafts: 1, by_status: { approved: 2, draft: 1 } },
}

beforeEach(() => {
  download.mockReset()
  URL.createObjectURL = vi.fn(() => 'blob:x')
  URL.revokeObjectURL = vi.fn()
})
afterEach(cleanup)

it('groups archival XML and standard formats and downloads PAGE XML ZIP with METS and images', async () => {
  const user = userEvent.setup()
  download.mockResolvedValue({ blob: new Blob(['PK']), filename: 'annuario-page.zip' })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

  render(
    <ExportDialog projectId={5} pages={pages} collectionsOverview={overview} onClose={vi.fn()} />,
  )

  expect(screen.getByRole('radio', { name: /PAGE XML/ })).toBeChecked()
  expect(screen.getByRole('radio', { name: /ALTO XML/ })).toBeInTheDocument()
  expect(screen.getByRole('radio', { name: /PDF ricercabile/ })).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: /Includi manifesto METS/ })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: /Includi immagini sorgente/ })).not.toBeChecked()

  await user.click(screen.getByRole('combobox'))
  await user.click(await screen.findByRole('option', { name: /Demografia/ }))
  await user.click(screen.getByRole('checkbox', { name: /Solo pagine approvate/ }))
  await user.click(screen.getByRole('checkbox', { name: /Includi immagini sorgente/ }))
  await user.click(screen.getByRole('button', { name: 'Scarica .zip' }))

  await waitFor(() => expect(click).toHaveBeenCalled())
  expect(download.mock.calls[0][0]).toBe(
    '/projects/5/export?format=page_zip&collection=10&approved_only=true&include_mets=true&include_images=true',
  )
  expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('annuario-page.zip')
  click.mockRestore()
})

it('hides archival package toggles for standard formats and omits XML params', async () => {
  const user = userEvent.setup()
  download.mockResolvedValue({ blob: new Blob(['# md']), filename: 'annuario.md' })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

  render(
    <ExportDialog projectId={5} pages={pages} collectionsOverview={overview} onClose={vi.fn()} />,
  )

  await user.click(screen.getByRole('radio', { name: /Markdown/ }))
  expect(screen.queryByRole('checkbox', { name: /Includi manifesto METS/ })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Scarica .md' }))

  await waitFor(() => expect(click).toHaveBeenCalled())
  expect(download.mock.calls[0][0]).toBe('/projects/5/export?format=markdown')
  click.mockRestore()
})

it('shows ErrorNotice inside the dialog when the backend reports zero annotated pages', async () => {
  const user = userEvent.setup()
  download.mockRejectedValue(
    new ApiError(
      'GET',
      '/projects/5/export?format=page_zip',
      400,
      JSON.stringify({ detail: 'nessuna pagina annotata corrisponde a questa selezione' }),
    ),
  )

  render(
    <ExportDialog projectId={5} pages={pages} collectionsOverview={overview} onClose={vi.fn()} />,
  )

  await user.click(screen.getByRole('button', { name: 'Scarica .zip' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
})

it('exports TEI-XML with custom selected pages, filtered region labels, and selected inline tags', async () => {
  const user = userEvent.setup()
  download.mockResolvedValue({ blob: new Blob(['<TEI/>']), filename: 'codex-tei.xml' })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

  render(
    <ExportDialog projectId={5} pages={pages} collectionsOverview={overview} onClose={vi.fn()} />,
  )

  await user.click(screen.getByRole('radio', { name: /TEI-XML/ }))
  // Switch to custom page picker and uncheck page 3
  await user.click(screen.getByRole('button', { name: 'Seleziona pagine' }))
  await user.click(screen.getByRole('button', { name: 'Scegli pagine…' }))
  await user.click(screen.getByRole('checkbox', { name: 'p3.png' }))
  expect(screen.getByText('2 di 3 pagine selezionate')).toBeInTheDocument()

  // Deselect one region label (Formula)
  await user.click(screen.getByRole('button', { name: 'Formula' }))

  // Switch inline tags to Selected and uncheck Barrato & Apice
  await user.click(screen.getByRole('button', { name: 'Selezionati' }))
  await user.click(screen.getByRole('checkbox', { name: 'Barrato' }))
  await user.click(screen.getByRole('checkbox', { name: 'Apice' }))

  expect(
    screen.getByText('Genera un’edizione TEI-XML per 2 pagine con 3 tipi di tag.'),
  ).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Scarica .xml' }))
  await waitFor(() => expect(click).toHaveBeenCalled())
  const url = download.mock.calls[0][0] as string
  expect(url).toContain('format=tei_xml')
  expect(url).toContain('page_ids=1%2C2')
  // Only what was unticked: footnotes, captions and custom classes stay in the export.
  expect(new URLSearchParams(url.split('?')[1]).get('exclude_labels')).toBe('Formula')
  expect(url).toContain('tag_mode=selected')
  expect(url).toContain('tag_types=unclear%2Cabbreviation%2Cgap')
  click.mockRestore()
})

it('exports Word (.docx) with custom layout flags', async () => {
  const user = userEvent.setup()
  download.mockResolvedValue({ blob: new Blob(['PK']), filename: 'codex.docx' })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

  render(
    <ExportDialog projectId={5} pages={pages} collectionsOverview={overview} onClose={vi.fn()} />,
  )

  await user.click(screen.getByRole('radio', { name: /Word/ }))
  await user.click(screen.getByRole('checkbox', { name: 'Interruzione di pagina tra scansioni' }))
  await user.click(screen.getByRole('checkbox', { name: 'Mantieni le interruzioni di riga' }))
  await user.click(screen.getByRole('checkbox', { name: 'Includi intestazioni di pagina' }))
  await user.click(screen.getByRole('button', { name: 'Scarica .docx' }))

  await waitFor(() => expect(click).toHaveBeenCalled())
  expect(download.mock.calls[0][0]).toBe(
    '/projects/5/export?format=docx&page_breaks=false&line_breaks=true&include_page_headers=false',
  )
  click.mockRestore()
})
