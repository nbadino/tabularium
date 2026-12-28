// @vitest-environment jsdom
/** Tests for QualityAuditPanel: precision guide, draw, strict blindness, settle, close, and report. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLocale, setLocale } from '../i18n'
import type { QualityAuditDetail, QualityAuditListResponse } from '../lib/types'
import QualityAuditPanel from './QualityAuditPanel'

const calls = vi.hoisted(() => ({
  gets: [] as string[],
  posts: [] as { url: string; body: unknown }[],
  onGet: (_url: string): unknown => ({}),
  onPost: (_url: string, _body: unknown): unknown => ({}),
}))

vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(async (url: string) => {
    calls.gets.push(url)
    return calls.onGet(url)
  }),
  apiPost: vi.fn(async (url: string, body?: unknown) => {
    calls.posts.push({ url, body })
    return calls.onPost(url, body)
  }),
  apiFetchBlob: vi.fn(async () => ({
    blob: new Blob(['img'], { type: 'image/jpeg' }),
    headers: new Headers({ 'X-Tabularium-Crop-Scope': 'row' }),
  })),
}))

const LIST_RESPONSE: QualityAuditListResponse = {
  items: [],
  what_size_buys: [
    {
      size: 100,
      zero_errors_ci_95: [0, 0.036993],
      two_pct_errors: 2,
      two_pct_ci_95: [0.005501, 0.070022],
    },
    {
      size: 300,
      zero_errors_ci_95: [0, 0.012641],
      two_pct_errors: 6,
      two_pct_ci_95: [0.009204, 0.042915],
    },
  ],
}

const UNREAD_AUDIT: QualityAuditDetail = {
  id: 10,
  project_id: 3,
  series_key: 's1',
  columns: ['Port', 'Tons'],
  scope: { verified_only: false, continuations: true, stratify: 'none' },
  seed: 42,
  size: 2,
  population: 10,
  strata_counts: { __nonempty__: { population: 10, drawn: 2, is_empty: false } },
  created_by: 1,
  created_at: '2026-12-28T00:00:00Z',
  closed_at: null,
  closed: false,
  changed_since_draw: 0,
  stale: false,
  self_annotated_pages: 1,
  unrecognized_rows_note:
    'Rows that were never recognized are outside this audit: it measures what is in the dataset, not what is missing from it.',
  report: {
    performed: false,
    closed: false,
    reason: 'audit_not_closed',
    rate: null,
    ci_95: null,
    digits_error_rate: null,
    digits_ci_95: null,
    total_drawn: 2,
    read_count: 0,
    disagreements_total: null,
    disagreements_settled: null,
    illegible_count: 0,
    illegible_share: null,
    checked_nonempty: 0,
    wrong_nonempty: 0,
    digits_wrong_nonempty: 0,
    ambiguous_count: 0,
    empty_checked: 0,
    empty_missed: 0,
    empty_missed_rate: null,
    by_column: [],
    by_period: [],
    errors: [],
    headline: null,
    unrecognized_rows_note:
      'Rows that were never recognized are outside this audit: it measures what is in the dataset, not what is missing from it.',
  },
  cells: [
    {
      id: 1,
      audit_id: 10,
      stratum: null,
      is_empty: null,
      block_id: 5,
      page_id: 2,
      r: 1,
      c: 1,
      column_name: 'Tons',
      issue_date: '1912-03-01',
      text_at_draw: null,
      reading: null,
      illegible: false,
      verdict: null,
      reader_id: null,
      read_at: null,
      is_read: false,
    },
    {
      id: 2,
      audit_id: 10,
      stratum: null,
      is_empty: null,
      block_id: 5,
      page_id: 2,
      r: 2,
      c: 0,
      column_name: 'Port',
      issue_date: '1912-03-01',
      text_at_draw: null,
      reading: null,
      illegible: false,
      verdict: null,
      reader_id: null,
      read_at: null,
      is_read: false,
    },
  ],
}

const AFTER_FIRST_READ: QualityAuditDetail = {
  ...UNREAD_AUDIT,
  report: { ...UNREAD_AUDIT.report, read_count: 1 },
  cells: [
    {
      ...UNREAD_AUDIT.cells[0],
      text_at_draw: 'SECRET_DATASET_120',
      reading: '125',
      is_read: true,
      matches: false,
      digits_differ: true,
      disagreement: true,
    },
    UNREAD_AUDIT.cells[1],
  ],
}

const AFTER_ALL_READ: QualityAuditDetail = {
  ...AFTER_FIRST_READ,
  report: {
    ...UNREAD_AUDIT.report,
    read_count: 2,
    disagreements_total: 1,
    disagreements_settled: 0,
  },
  cells: [
    AFTER_FIRST_READ.cells[0],
    {
      ...UNREAD_AUDIT.cells[1],
      text_at_draw: 'Havre',
      reading: 'Havre',
      verdict: 'match',
      is_read: true,
      matches: true,
      digits_differ: false,
      disagreement: false,
    },
  ],
}

const AFTER_SETTLE: QualityAuditDetail = {
  ...AFTER_ALL_READ,
  changed_since_draw: 1,
  stale: true,
  report: {
    ...AFTER_ALL_READ.report,
    disagreements_settled: 1,
  },
  cells: [{ ...AFTER_ALL_READ.cells[0], verdict: 'dataset_wrong' }, AFTER_ALL_READ.cells[1]],
}

const CLOSED_AUDIT: QualityAuditDetail = {
  ...AFTER_SETTLE,
  closed_at: '2026-12-28T01:00:00Z',
  closed: true,
  report: {
    ...AFTER_SETTLE.report,
    performed: true,
    closed: true,
    reason: null,
    rate: 0.5,
    ci_95: [0.095, 0.905],
    digits_error_rate: 0.5,
    digits_ci_95: [0.095, 0.905],
    checked_nonempty: 2,
    wrong_nonempty: 1,
    digits_wrong_nonempty: 1,
    headline: '2 cells drawn at random, 1 wrong: 50.0 %, 95 % interval 9.5–90.5 %.',
    by_column: [
      {
        column: 'Tons',
        drawn: 1,
        checked: 1,
        wrong: 1,
        digits_wrong: 1,
        illegible: 0,
        ambiguous: 0,
        rate: 1.0,
        ci_95: [0.207, 1.0],
        digits_rate: 1.0,
        digits_ci_95: [0.207, 1.0],
      },
    ],
    by_period: [
      {
        period: '1910s',
        drawn: 2,
        checked: 2,
        wrong: 1,
        digits_wrong: 1,
        illegible: 0,
        ambiguous: 0,
        rate: 0.5,
        ci_95: [0.095, 0.905],
        digits_rate: 0.5,
        digits_ci_95: [0.095, 0.905],
      },
    ],
    errors: [
      {
        id: 1,
        stratum: '__nonempty__',
        is_empty: false,
        block_id: 5,
        page_id: 2,
        r: 1,
        c: 1,
        column_name: 'Tons',
        issue_date: '1912-03-01',
        text_at_draw: 'SECRET_DATASET_120',
        reading: '125',
        digits_differ: true,
      },
    ],
  },
}

describe('QualityAuditPanel', () => {
  let prevLocale = 'en'

  beforeEach(() => {
    prevLocale = getLocale()
    setLocale('en')
    calls.gets = []
    calls.posts = []
    calls.onGet = () => LIST_RESPONSE
    calls.onPost = (url) => {
      if (url.endsWith('/quality-audits')) return UNREAD_AUDIT
      if (url.endsWith('/cells/1/read')) return AFTER_FIRST_READ
      if (url.endsWith('/cells/2/read')) return AFTER_ALL_READ
      if (url.endsWith('/cells/1/settle')) return AFTER_SETTLE
      if (url.endsWith('/close')) return CLOSED_AUDIT
      return UNREAD_AUDIT
    }
  })

  afterEach(() => {
    cleanup()
    setLocale(prevLocale as 'it' | 'en' | 'fr')
  })

  it('draws a sample, stays blind during reading, settles disagreement with correction, and shows headline report after closing', async () => {
    const onCorrected = vi.fn()
    render(
      <QualityAuditPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        canEditOverride={true}
        onCorrected={onCorrected}
      />,
    )

    // Collapsed by default: zero fetches.
    expect(calls.gets).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: /Quality audit/ }))
    expect(await screen.findByText('What each size buys (95% Wilson)')).toBeInTheDocument()
    expect(screen.getByText('below 3.7%')).toBeInTheDocument()
    expect(screen.getByText('0.9–4.3%')).toBeInTheDocument()

    // Draw sample
    fireEvent.click(screen.getByRole('button', { name: 'Draw sample and start' }))
    expect(await screen.findByText(/you edited 1 page drawn in this audit/i)).toBeInTheDocument()
    expect(screen.getByText('0 of 2 cells read')).toBeInTheDocument()

    // Blind reading never displays dataset text.
    expect(screen.queryByText(/SECRET_DATASET_120/)).not.toBeInTheDocument()

    const input = screen.getByPlaceholderText(/Type exactly what is printed/)
    fireEvent.change(input, { target: { value: '125' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit & next' }))
    expect(await screen.findByText('1 of 2 cells read')).toBeInTheDocument()
    // Still blind on next cell: dataset text from first cell is NOT shown in Read Blind view!
    expect(screen.queryByText(/SECRET_DATASET_120/)).not.toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText(/Type exactly what is printed/), {
      target: { value: 'Havre' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Submit & next' }))

    // Automatically transitions to Settle step showing the single disagreement side by side.
    expect(await screen.findByText('SECRET_DATASET_120')).toBeInTheDocument()
    expect(screen.getByText('125')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('checkbox', { name: /Apply correction to dataset/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Dataset is wrong' }))
    await waitFor(() => expect(onCorrected).toHaveBeenCalledTimes(1))
    expect(calls.posts.find((p) => p.url.endsWith('/cells/1/settle'))?.body).toEqual({
      verdict: 'dataset_wrong',
      apply_correction: true,
    })

    // Close audit and verify report & staleness warning.
    fireEvent.click(screen.getByRole('button', { name: '3. Report' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close audit and view report' }))
    expect(
      await screen.findByText(
        '2 cells drawn at random, 1 wrong: 50.0 %, 95 % interval 9.5–90.5 %.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByText(/older than the data: 1 sampled cell changed/i)).toBeInTheDocument()
    expect(screen.getByText('By column')).toBeInTheDocument()
    expect(screen.getByText('By period')).toBeInTheDocument()
  })

  it('hides empty-stratum hints during blind reading, renders ∅ for blank settle strings, caps seed input, and ignores stale series responses', async () => {
    let resolveS1!: (val: QualityAuditListResponse) => void
    calls.onGet = (url) => {
      if (url.includes('series_id=s1')) {
        return new Promise<QualityAuditListResponse>((resolve) => {
          resolveS1 = resolve
        })
      }
      return LIST_RESPONSE
    }
    calls.onPost = () => ({
      ...UNREAD_AUDIT,
      cells: [
        {
          ...UNREAD_AUDIT.cells[0],
          is_empty: true,
          stratum: '__empty__',
        },
      ],
    })

    const { rerender } = render(
      <QualityAuditPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
      />,
    )

    rerender(
      <QualityAuditPanel
        projectId={3}
        seriesId="s2"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
      />,
    )
    expect(await screen.findByText('What each size buys (95% Wilson)')).toBeInTheDocument()

    // Seed input enforces max 2147483647.
    expect(screen.getByPlaceholderText('Random')).toHaveAttribute('max', '2147483647')

    // Late list response for s1 must never populate s2.
    resolveS1({
      ...LIST_RESPONSE,
      items: [
        {
          ...UNREAD_AUDIT,
          id: 999,
          read_count: 0,
          total_drawn: 2,
        },
      ],
    })
    await waitFor(() => expect(screen.queryByText('#999')).not.toBeInTheDocument())

    // Empty-stratum hint must stay hidden during blind reading even if present in payload.
    fireEvent.click(screen.getByRole('button', { name: 'Draw sample and start' }))
    expect(await screen.findByText('0 of 1 cells read')).toBeInTheDocument()
    expect(screen.queryByText(/empty-cells stratum/i)).not.toBeInTheDocument()

    // Blank strings in Settle mode display ∅.
    calls.onPost = () => ({
      ...UNREAD_AUDIT,
      cells: [
        {
          ...UNREAD_AUDIT.cells[0],
          is_read: true,
          stratum: '__empty__',
          is_empty: true,
          text_at_draw: '',
          reading: '',
          matches: false,
          digits_differ: false,
          disagreement: true,
        },
      ],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Submit & next' }))
    const empties = await screen.findAllByText('∅')
    expect(empties.length).toBe(2)
  })
})
