/**
 * Client-side UTF-8 CSV formatting and download helpers for evaluation and benchmark reports.
 *
 * Escapes RFC 4180 special characters and neutralizes spreadsheet formula injection.
 */

import { pageLabel } from './pageLabel'
import type { BenchmarkEntry, EvalPage } from './types'

const FORMULA_LEAD_RE = /^[=+\-@\t\r]/

/**
 * Format a single CSV cell safely:
 * - Neutralizes formula-leading characters (`=`, `+`, `-`, `@`, `\t`, `\r`) in string values.
 * - Quotes cells containing commas, double quotes, CR, or LF per RFC 4180.
 */
export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value == null) return ''
  let str =
    typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value)
  if (typeof value === 'string' && FORMULA_LEAD_RE.test(str)) {
    str = `'${str}`
  }
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function csvRow(cells: Array<string | number | null | undefined>): string {
  return cells.map(escapeCsvCell).join(',')
}

function meanOf(values: number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((acc, v) => acc + v, 0) / values.length
}

function fmtMetric(v: number | null | undefined, digits = 4): string {
  return v == null || !Number.isFinite(v) ? '' : v.toFixed(digits)
}

export function pageTextSummary(page: EvalPage): {
  meanCer: number | null
  meanWer: number | null
  blockCount: number
} {
  const blocks = page.text ?? []
  return {
    meanCer: meanOf(blocks.map((b) => b.cer)),
    meanWer: meanOf(blocks.map((b) => b.wer)),
    blockCount: blocks.length,
  }
}

/**
 * Format per-page evaluation metrics as a UTF-8 CSV string.
 */
export function formatEvaluationCsv(pages: EvalPage[]): string {
  const lines = [
    csvRow([
      'page_label',
      'layout_precision',
      'layout_recall',
      'reading_order_distance',
      'mean_cer',
      'mean_wer',
      'block_count',
    ]),
  ]
  for (const page of pages) {
    const label = pageLabel(page)
    if (page.error) {
      lines.push(csvRow([label, '', '', '', '', '', 0]))
      continue
    }
    const { meanCer, meanWer, blockCount } = pageTextSummary(page)
    lines.push(
      csvRow([
        label,
        fmtMetric(page.layout?.precision),
        fmtMetric(page.layout?.recall),
        fmtMetric(page.order?.levenshtein_norm),
        fmtMetric(meanCer),
        fmtMetric(meanWer),
        blockCount,
      ]),
    )
  }
  return `${lines.join('\r\n')}\r\n`
}

/**
 * Format per-page benchmark metrics across all models as a UTF-8 CSV string.
 * Emits one row per evaluated page per model, falling back to an aggregate row when per-page data is absent.
 */
export function formatBenchmarkCsv(entries: BenchmarkEntry[]): string {
  const lines = [
    csvRow([
      'model',
      'adapter_id',
      'page_label',
      'layout_precision',
      'layout_recall',
      'reading_order_distance',
      'mean_cer',
      'mean_wer',
      'block_count',
    ]),
  ]
  for (const entry of entries) {
    if (entry.pages && entry.pages.length > 0) {
      for (const page of entry.pages) {
        const label = pageLabel(page)
        if (page.error) {
          lines.push(csvRow([entry.model, entry.adapter_id, label, '', '', '', '', '', 0]))
          continue
        }
        const { meanCer, meanWer, blockCount } = pageTextSummary(page)
        lines.push(
          csvRow([
            entry.model,
            entry.adapter_id,
            label,
            fmtMetric(page.layout?.precision),
            fmtMetric(page.layout?.recall),
            fmtMetric(page.order?.levenshtein_norm),
            fmtMetric(meanCer),
            fmtMetric(meanWer),
            blockCount,
          ]),
        )
      }
    } else {
      lines.push(
        csvRow([
          entry.model,
          entry.adapter_id,
          '',
          fmtMetric(entry.aggregates?.layout?.precision),
          fmtMetric(entry.aggregates?.layout?.recall),
          fmtMetric(entry.aggregates?.order?.mean_levenshtein_norm),
          fmtMetric(entry.aggregates?.text?.mean_cer),
          fmtMetric(entry.aggregates?.text?.mean_wer),
          entry.aggregates?.text?.n ?? 0,
        ]),
      )
    }
  }
  return `${lines.join('\r\n')}\r\n`
}

/**
 * Trigger a client-side UTF-8 CSV file download in the browser without a server request.
 */
export function downloadCsv(filename: string, csvContent: string): void {
  // The byte order mark tells Excel the file is UTF-8, as in the server's exports.
  const blob = new Blob(['\ufeff', csvContent], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}
