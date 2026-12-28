// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { downloadCsv, escapeCsvCell, formatBenchmarkCsv, formatEvaluationCsv } from './csvExport'
import type { BenchmarkEntry, EvalPage } from './types'

const samplePage: EvalPage = {
  page_id: 10,
  rel_path: '000014_folio_014.tif',
  layout: {
    n_gt: 24,
    n_pred: 23,
    matched: 22,
    precision: 22 / 23,
    recall: 22 / 24,
    mean_iou: 0.88,
  },
  order: { levenshtein_norm: 0.04, exact: false, n: 24 },
  gt_items: [],
  pred_items: [],
  text: [
    { label: 'Title', cer: 0.05, wer: 0.1, gt: 'abc', hyp: 'abd' },
    { label: 'Text', cer: 0.15, wer: 0.3, gt: 'xyz', hyp: 'xyw' },
  ],
}

describe('csvExport', () => {
  describe('escapeCsvCell', () => {
    it('quotes cells containing commas, double quotes, or newlines', () => {
      expect(escapeCsvCell('plain')).toBe('plain')
      expect(escapeCsvCell('a,b')).toBe('"a,b"')
      expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""')
      expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"')
      expect(escapeCsvCell(null)).toBe('')
      expect(escapeCsvCell(undefined)).toBe('')
      expect(escapeCsvCell(42)).toBe('42')
    })

    it('escapes formula-leading characters to prevent spreadsheet injection', () => {
      expect(escapeCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)")
      expect(escapeCsvCell('+1+2')).toBe("'+1+2")
      expect(escapeCsvCell('-cmd|calc')).toBe("'-cmd|calc")
      expect(escapeCsvCell('@evil')).toBe("'@evil")
      expect(escapeCsvCell('\t=1+1')).toBe("'\t=1+1")
      expect(escapeCsvCell('\r=1+1')).toBe('"\'\r=1+1"')
      // Formula-leading string that also contains a comma gets both prefix and quotes.
      expect(escapeCsvCell('=HYPERLINK("a","b")')).toBe('"\'=HYPERLINK(""a"",""b"")"')
    })
  })

  describe('formatEvaluationCsv', () => {
    it('formats per-page evaluation metrics including error pages', () => {
      const errPage: EvalPage = {
        ...samplePage,
        page_id: 11,
        rel_path: '=bad_name,folio.tif',
        error: 'timeout',
        text: [],
      }
      const csv = formatEvaluationCsv([samplePage, errPage])
      const lines = csv.trim().split('\r\n')
      expect(lines).toHaveLength(3)
      expect(lines[0]).toBe(
        'page_label,layout_precision,layout_recall,reading_order_distance,mean_cer,mean_wer,block_count',
      )
      expect(lines[1]).toBe('folio_014.tif,0.9565,0.9167,0.0400,0.1000,0.2000,2')
      expect(lines[2]).toBe('"\'=bad_name,folio.tif",,,,,,0')
    })
  })

  describe('formatBenchmarkCsv', () => {
    it('emits one row per page per model and falls back to aggregate when pages are absent', () => {
      const entryWithPages: BenchmarkEntry = {
        adapter_id: 'trocr-latin',
        model: 'TrOCR-Latin-v3',
        url: 'http://localhost:8000',
        reachable: true,
        pages_evaluated: 1,
        seconds: 1.2,
        aggregates: {
          layout: {
            n_gt: 24,
            n_pred: 23,
            matched: 22,
            precision: 0.95,
            recall: 0.91,
            mean_iou_of_matched: 0.88,
          },
          order: { mean_levenshtein_norm: 0.04, exact_pct: 0 },
          text: { n: 2, mean_cer: 0.1, mean_wer: 0.2 },
          tables: { n: 0, structure_ok_pct: null, mean_cell_cer: null },
        },
        pages: [samplePage],
      }
      const entryWithoutPages: BenchmarkEntry = {
        ...entryWithPages,
        adapter_id: 'legacy-ocr',
        model: 'Legacy-OCR',
        pages: undefined,
      }
      const csv = formatBenchmarkCsv([entryWithPages, entryWithoutPages])
      const lines = csv.trim().split('\r\n')
      expect(lines).toHaveLength(3)
      expect(lines[0]).toBe(
        'model,adapter_id,page_label,layout_precision,layout_recall,reading_order_distance,mean_cer,mean_wer,block_count',
      )
      expect(lines[1]).toBe(
        'TrOCR-Latin-v3,trocr-latin,folio_014.tif,0.9565,0.9167,0.0400,0.1000,0.2000,2',
      )
      expect(lines[2]).toBe('Legacy-OCR,legacy-ocr,,0.9500,0.9100,0.0400,0.1000,0.2000,2')
    })
  })

  it('downloads a file Excel reads as UTF-8', async () => {
    let blob!: Blob
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      blob = b as Blob
      return 'blob:csv'
    })
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    downloadCsv('a.csv', 'Città')
    for (const spy of [create, revoke, click]) spy.mockRestore()
    // `text()` would drop the mark: the bytes are what Excel sees.
    expect([...new Uint8Array(await blob.arrayBuffer())].slice(0, 4)).toEqual([
      0xef, 0xbb, 0xbf, 0x43,
    ])
  })
})
