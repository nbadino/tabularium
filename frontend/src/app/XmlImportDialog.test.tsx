// @vitest-environment jsdom
/** XML annotation import dialog: dry-run preview, conflict mode selection, and commit summary. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import XmlImportDialog from './XmlImportDialog'
import type { XmlImportPreview, XmlImportResult } from '../lib/xmlImport'

const h = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; mode: string | null; fileCount: number }>,
  preview: {} as XmlImportPreview,
  result: {} as XmlImportResult,
}))

vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiPostForm: vi.fn(async (path: string, form: FormData) => {
    const mode = form.get('mode')
    const files = form.getAll('files')
    h.calls.push({ path, mode: typeof mode === 'string' ? mode : null, fileCount: files.length })
    return path.endsWith('/preview') ? h.preview : h.result
  }),
}))

beforeEach(() => {
  h.calls = []
  h.preview = {
    total_xml_files: 3,
    formats: ['PAGE XML (2019-07-15)', 'ALTO v4'],
    matched_count: 2,
    matched_pages_count: 2,
    unmatched_count: 1,
    invalid_count: 0,
    total_blocks: 30,
    fallback_labels_total: 2,
    pages_with_existing: 1,
    existing_blocks_total: 8,
    existing_drafts_total: 4,
    existing_human_blocks_total: 4,
    verified_pages_affected: 1,
    items: [
      {
        file_name: 'folio_001.xml',
        format: 'PAGE XML (2019-07-15)',
        format_short: 'PAGE XML',
        page_id: 1,
        page_rel_path: '1952_01_p001.tif',
        blocks_count: 14,
        existing_blocks: 0,
        existing_drafts: 0,
        existing_human_blocks: 0,
        page_status: 'new',
        fallback_labels: 0,
        status: 'matched',
        reason_code: null,
        reason: null,
      },
      {
        file_name: 'folio_004.xml',
        format: 'ALTO v4',
        format_short: 'ALTO v4',
        page_id: 4,
        page_rel_path: '1952_01_p004.tif',
        blocks_count: 16,
        existing_blocks: 8,
        existing_drafts: 4,
        existing_human_blocks: 4,
        page_status: 'approved',
        fallback_labels: 2,
        status: 'matched',
        reason_code: null,
        reason: null,
      },
      {
        file_name: 'notes_extra.xml',
        format: 'PAGE XML (2019-07-15)',
        format_short: 'PAGE XML',
        page_id: null,
        page_rel_path: null,
        blocks_count: 3,
        existing_blocks: 0,
        existing_drafts: 0,
        existing_human_blocks: 0,
        page_status: null,
        fallback_labels: 0,
        status: 'unmatched',
        reason_code: 'xml_no_matching_page',
        reason: 'no matching page in project',
      },
    ],
  }
  h.result = {
    ...h.preview,
    mode: 'replace',
    pages_updated: 2,
    blocks_imported: 30,
    blocks_removed: 8,
  }
})

beforeAll(() => setLocale('en'))
afterEach(cleanup)

function selectFile() {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  expect(input).toBeTruthy()
  const file = new File(['zipdata'], 'escriptorium_1952_export.zip', { type: 'application/zip' })
  fireEvent.change(input, { target: { files: [file] } })
}

it('previews matched, existing-block, and unmatched rows and warns before overwriting verified pages', async () => {
  render(<XmlImportDialog projectId={7} onClose={() => {}} onImported={() => {}} />)
  selectFile()

  await screen.findByText('folio_001.xml')
  expect(screen.getByText('1952_01_p001.tif')).toBeTruthy()
  expect(screen.getByText('Matched')).toBeTruthy()
  expect(screen.getByText('Has 8 existing blocks')).toBeTruthy()
  expect(screen.getByText('No matching page')).toBeTruthy()
  expect(screen.getByText('Will skip')).toBeTruthy()
  expect(screen.getByText(/2 regions with unknown labels will fall back to Text/)).toBeTruthy()
  expect(screen.getByText('2 pages will be updated as drafts')).toBeTruthy()

  // Default mode is replace_drafts; switching to Overwrite all blocks shows warning
  const overwriteRadio = screen.getByLabelText(/Overwrite all blocks/) as HTMLInputElement
  expect(overwriteRadio.checked).toBe(false)
  fireEvent.click(overwriteRadio)
  expect(overwriteRadio.checked).toBe(true)
  expect(screen.getByText(/overwriting will replace all existing blocks/)).toBeTruthy()
})

it('commits the selected conflict mode and reports final counts', async () => {
  const onImported = vi.fn()
  render(<XmlImportDialog projectId={7} onClose={() => {}} onImported={onImported} />)
  selectFile()
  await screen.findByText('folio_001.xml')

  fireEvent.click(screen.getByLabelText(/Overwrite all blocks/))
  fireEvent.click(screen.getByRole('button', { name: 'Import annotations' }))

  await screen.findByText('Import complete')
  expect(screen.getByText('2 pages updated.')).toBeTruthy()
  expect(screen.getByText('30 blocks imported as drafts.')).toBeTruthy()
  expect(screen.getByText('8 previous blocks removed.')).toBeTruthy()
  expect(screen.getByText('1 file skipped or unmatched.')).toBeTruthy()
  await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1))
  expect(h.calls).toEqual([
    { path: '/projects/7/import-annotations/preview', mode: null, fileCount: 1 },
    { path: '/projects/7/import-annotations', mode: 'replace', fileCount: 1 },
  ])
})
