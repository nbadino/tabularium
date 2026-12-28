// @vitest-environment jsdom
/** Tests for the collapsible ValueRulesPanel: suggestions, explicit nil choice, save, manual override, and clear. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLocale, setLocale } from '../i18n'
import type { SeriesValueRules } from '../lib/types'
import ValueRulesPanel from './ValueRulesPanel'

const calls = vi.hoisted(() => ({
  gets: [] as string[],
  puts: [] as { url: string; body: unknown }[],
  onGet: (_url: string): unknown => ({}),
  onPut: (_url: string, _body: unknown): unknown => ({}),
}))

vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(async (url: string) => {
    calls.gets.push(url)
    return calls.onGet(url)
  }),
  apiPut: vi.fn(async (url: string, body: unknown) => {
    calls.puts.push({ url, body })
    return calls.onPut(url, body)
  }),
}))

const BASE_RESPONSE: SeriesValueRules = {
  series_id: 's1',
  columns: ['Port', 'Tons'],
  rules: {},
  suggestions: { Tons: 'number' },
  unread: [],
  unread_total: 0,
}

const RULED_RESPONSE: SeriesValueRules = {
  series_id: 's1',
  columns: ['Port', 'Tons'],
  rules: {
    Tons: {
      type: 'number',
      nil_meaning: 'missing',
      thousands_sep: 'comma',
      ditto: false,
      ditto_across_continuations: false,
      unit: null,
      date_year_source: 'none',
      calendar: 'gregorian',
    },
  },
  suggestions: { Tons: 'number' },
  unread: [
    {
      text: 'l5O',
      count: 2,
      columns: ['Tons'],
      samples: [
        {
          block_id: 42,
          page_id: 7,
          r: 3,
          c: 1,
          table_row: 4,
          column: 'Tons',
          stale_manual: false,
        },
      ],
    },
  ],
  unread_total: 2,
}

describe('ValueRulesPanel', () => {
  let prevLocale = 'en'

  beforeEach(() => {
    prevLocale = getLocale()
    setLocale('en')
    calls.gets = []
    calls.puts = []
    calls.onGet = () => BASE_RESPONSE
    calls.onPut = (_url, body) => {
      const payload = body as { rules?: Record<string, unknown> }
      if (payload.rules && Object.keys(payload.rules).length > 0) {
        return RULED_RESPONSE
      }
      return BASE_RESPONSE
    }
  })

  afterEach(() => {
    cleanup()
    setLocale(prevLocale as 'it' | 'en' | 'fr')
  })

  it('does not fetch while collapsed, proposes types without applying them, saves rules, resolves unread cell, and clears rules', async () => {
    const onChanged = vi.fn()
    render(
      <MemoryRouter>
        <ValueRulesPanel
          projectId={3}
          seriesId="s1"
          verifiedOnly={false}
          continuations={true}
          canEditOverride={true}
          onChanged={onChanged}
        />
      </MemoryRouter>,
    )

    // Collapsed by default: zero network requests.
    expect(calls.gets).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: /Derived values and parsing rules/ }))
    expect(await screen.findByText('Suggested: Number')).toBeInTheDocument()

    // Suggestion is NOT auto-applied: Save rules has no rules yet.
    expect(screen.getByRole('button', { name: 'Clear all rules' })).toBeDisabled()

    // Apply suggested type -> nil_meaning remains unset (no default!).
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(screen.getByRole('combobox', { name: 'Tons: Dashes / nil' })).toHaveTextContent(
      'Unset (ask)',
    )

    // Explicitly pick "Missing" for dashes/nil.
    fireEvent.click(screen.getByRole('combobox', { name: 'Tons: Dashes / nil' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Missing' }))

    // Save rules -> sends PUT and triggers onChanged().
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }))
    await waitFor(() => expect(calls.puts).toHaveLength(1))
    expect(calls.puts[0]).toEqual({
      url: '/projects/3/table-series/s1/value-rules?verified_only=false&continuations=true',
      body: {
        rules: {
          Tons: {
            type: 'number',
            nil_meaning: 'missing',
            thousands_sep: 'comma',
            ditto: false,
            ditto_across_continuations: false,
            unit: null,
            date_year_source: 'none',
            calendar: 'gregorian',
          },
        },
      },
    })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // Unread cell group renders with Studio link and inline manual input.
    expect(await screen.findByText('l5O')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open in Studio' })).toHaveAttribute(
      'href',
      '/projects/3/studio?page=7&block=42',
    )

    calls.onGet = () => ({ ...RULED_RESPONSE, unread: [], unread_total: 0 })
    calls.onPut = (url) =>
      url.includes('/cell-values')
        ? {
            block_id: 42,
            r: 3,
            c: 1,
            value: '150',
            text_at_decision: 'l5O',
            user_id: 1,
            decided_at: '2026-12-28T00:00:00Z',
          }
        : BASE_RESPONSE

    fireEvent.change(screen.getByLabelText('Manual value… l5O'), { target: { value: '150' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(calls.puts).toHaveLength(2))
    expect(calls.puts[1]).toEqual({
      url: '/projects/3/blocks/42/cell-values',
      body: { r: 3, c: 1, value: '150', text_at_decision: 'l5O' },
    })
    expect(onChanged).toHaveBeenCalledTimes(2)
    expect(await screen.findByText('No unread cells under the active rules.')).toBeInTheDocument()

    // Clear all rules -> sends empty rules object and triggers onChanged().
    fireEvent.click(screen.getByRole('button', { name: 'Clear all rules' }))
    await waitFor(() => expect(calls.puts).toHaveLength(3))
    expect(calls.puts[2]).toEqual({
      url: '/projects/3/table-series/s1/value-rules?verified_only=false&continuations=true',
      body: { rules: {} },
    })
    expect(onChanged).toHaveBeenCalledTimes(3)
  })

  it('clears stale state on series change, ignores out-of-order responses, and reloads on refreshKey', async () => {
    let resolveS1!: (val: SeriesValueRules) => void
    calls.onGet = (url) => {
      if (url.includes('/table-series/s1/')) {
        return new Promise<SeriesValueRules>((resolve) => {
          resolveS1 = resolve
        })
      }
      return {
        series_id: 's2',
        columns: ['City'],
        rules: {},
        suggestions: {},
        unread: [],
        unread_total: 0,
      }
    }

    const { rerender } = render(
      <MemoryRouter>
        <ValueRulesPanel
          projectId={3}
          seriesId="s1"
          verifiedOnly={false}
          continuations={true}
          defaultOpen={true}
          canEditOverride={true}
          refreshKey={0}
          onChanged={() => {}}
        />
      </MemoryRouter>,
    )

    rerender(
      <MemoryRouter>
        <ValueRulesPanel
          projectId={3}
          seriesId="s2"
          verifiedOnly={false}
          continuations={true}
          defaultOpen={true}
          canEditOverride={true}
          refreshKey={0}
          onChanged={() => {}}
        />
      </MemoryRouter>,
    )
    expect(await screen.findByText('City')).toBeInTheDocument()

    // Late response for s1 must never overwrite s2.
    resolveS1(RULED_RESPONSE)
    await waitFor(() => expect(screen.queryByText('l5O')).not.toBeInTheDocument())
    expect(screen.getByText('City')).toBeInTheDocument()

    const beforeCount = calls.gets.filter((u) => u.includes('/table-series/s2/')).length
    rerender(
      <MemoryRouter>
        <ValueRulesPanel
          projectId={3}
          seriesId="s2"
          verifiedOnly={false}
          continuations={true}
          defaultOpen={true}
          canEditOverride={true}
          refreshKey={1}
          onChanged={() => {}}
        />
      </MemoryRouter>,
    )
    await waitFor(() =>
      expect(calls.gets.filter((u) => u.includes('/table-series/s2/')).length).toBeGreaterThan(
        beforeCount,
      ),
    )
  })
})
