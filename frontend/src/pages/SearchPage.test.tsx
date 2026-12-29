// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { setLocale } from '../i18n'

const mockState = vi.hoisted(() => ({
  calls: [] as string[],
  searchResponse: {
    query: 'Aurora',
    fuzzy: false,
    blocks: 1,
    pages: 1,
    items: [
      {
        block_id: 1,
        page_id: 7,
        rel_path: '007.png',
        label: 'Text',
        draft: false,
        width: 1000,
        height: 1400,
        passage_count: 1,
        passages: [
          {
            segments: [
              { text: 'Nave ', hit: false },
              { text: 'Aurora', hit: true },
              { text: ' in porto', hit: false },
            ],
            box: [100, 200, 500, 260],
          },
        ],
      },
    ],
  },
  collectionsResponse: {
    collections: [
      { id: 10, name: 'Cronaca', pages: 3, with_drafts: 1, by_status: {} },
      { id: 11, name: 'Atti', pages: 2, with_drafts: 0, by_status: {} },
    ],
    unassigned: { key: 'none', pages: 1, with_drafts: 0, by_status: {} },
    total: { pages: 6, with_drafts: 1, by_status: {} },
  },
  labelsResponse: {
    labels: [
      {
        name: 'Text',
        color: '#2266aa',
        short: 'T',
        prompt_kind: 'text',
        prompt: '',
        origin: 'public',
        builtin: true,
        aliases: [],
        known_models: [],
      },
      {
        name: 'Table',
        color: '#aa6622',
        short: 'TB',
        prompt_kind: 'table',
        prompt: '',
        origin: 'public',
        builtin: true,
        aliases: [],
        known_models: [],
      },
    ],
  },
}))

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (url: string) => {
    mockState.calls.push(url)
    if (url.endsWith('/collections')) return mockState.collectionsResponse
    if (url.endsWith('/labels')) return mockState.labelsResponse
    return mockState.searchResponse
  }),
}))

import SearchPage from './SearchPage'

function LocationProbe() {
  const loc = useLocation()
  return <output data-testid="location-search">{loc.search}</output>
}

function renderSearch(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/progetti/:id/cerca"
          element={
            <>
              <SearchPage />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  setLocale('en')
  mockState.calls = []
  mockState.searchResponse = {
    query: 'Aurora',
    fuzzy: false,
    blocks: 1,
    pages: 1,
    items: [
      {
        block_id: 1,
        page_id: 7,
        rel_path: '007.png',
        label: 'Text',
        draft: false,
        width: 1000,
        height: 1400,
        passage_count: 1,
        passages: [
          {
            segments: [
              { text: 'Nave ', hit: false },
              { text: 'Aurora', hit: true },
              { text: ' in porto', hit: false },
            ],
            box: [100, 200, 500, 260],
          },
        ],
      },
    ],
  }
  mockState.collectionsResponse = {
    collections: [
      { id: 10, name: 'Cronaca', pages: 3, with_drafts: 1, by_status: {} },
      { id: 11, name: 'Atti', pages: 2, with_drafts: 0, by_status: {} },
    ],
    unassigned: { key: 'none', pages: 1, with_drafts: 0, by_status: {} },
    total: { pages: 6, with_drafts: 1, by_status: {} },
  }
})

afterEach(cleanup)

describe('SearchPage accessibility', () => {
  it('wraps the zoomed page preview in a keyboard-focusable ScrollRegion', async () => {
    renderSearch('/progetti/1/cerca?q=Aurora')

    const region = await screen.findByRole('region', { name: /Page preview/ })
    expect(region).toHaveAttribute('tabindex', '0')
  })
})

describe('SearchPage faceted filters', () => {
  it('reads URL filter params, forwards them to the API, and syncs updates back to the URL', async () => {
    renderSearch('/progetti/1/cerca?q=Aurora&collection=10&status=draft&label=Text&type=table')

    await waitFor(() => {
      const searchCalls = mockState.calls.filter((u) => u.startsWith('/projects/1/search?'))
      expect(searchCalls.length).toBeGreaterThan(0)
      const params = new URLSearchParams(searchCalls[0].split('?')[1])
      expect(params.get('q')).toBe('Aurora')
      expect(params.get('collection_id')).toBe('10')
      expect(params.get('status')).toBe('draft')
      expect(params.get('label')).toBe('Text')
      expect(params.get('content_type')).toBe('table')
      expect(params.get('offset')).toBe('0')
    })

    // Wait for collections and labels to populate
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'Collection' })).toHaveTextContent('Cronaca')
    })
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveTextContent('Needs review')
    expect(screen.getByRole('combobox', { name: 'Label' })).toHaveTextContent('Text')
    expect(screen.getByRole('combobox', { name: 'Content' })).toHaveTextContent('Tables only')

    // Changing a filter updates the URL and issues a new search from offset=0
    fireEvent.click(screen.getByRole('combobox', { name: 'Status' }))
    const statusListbox = await screen.findByRole('listbox', { name: 'Status' })
    fireEvent.click(within(statusListbox).getByRole('option', { name: 'Validated' }))
    await waitFor(() => {
      expect(screen.getByTestId('location-search').textContent).toContain('status=confirmed')
      const searchCalls = mockState.calls.filter((u) => u.startsWith('/projects/1/search?'))
      const last = new URLSearchParams(searchCalls[searchCalls.length - 1].split('?')[1])
      expect(last.get('status')).toBe('confirmed')
      expect(last.get('offset')).toBe('0')
    })

    // Reset filters clears all filter params while preserving q
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
    await waitFor(() => {
      expect(screen.getByTestId('location-search').textContent).toBe('?q=Aurora')
      const searchCalls = mockState.calls.filter((u) => u.startsWith('/projects/1/search?'))
      const last = new URLSearchParams(searchCalls[searchCalls.length - 1].split('?')[1])
      expect(last.get('collection_id')).toBeNull()
      expect(last.get('status')).toBeNull()
      expect(last.get('label')).toBeNull()
      expect(last.get('content_type')).toBeNull()
    })
  })

  it('shows Reset filters in empty results when filters are active and hides unassigned option when none exist', async () => {
    mockState.searchResponse = {
      query: 'Aurora',
      fuzzy: false,
      blocks: 0,
      pages: 0,
      items: [],
    }
    mockState.collectionsResponse = {
      collections: [{ id: 10, name: 'Cronaca', pages: 3, with_drafts: 1, by_status: {} }],
      unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
      total: { pages: 3, with_drafts: 1, by_status: {} },
    }

    renderSearch('/progetti/1/cerca?q=Aurora&status=draft')

    await screen.findByText(/No results for/)
    fireEvent.click(screen.getByRole('combobox', { name: 'Collection' }))
    const collectionListbox = await screen.findByRole('listbox', { name: 'Collection' })
    expect(
      within(collectionListbox).queryByRole('option', { name: /Unassigned|No collection/i }),
    ).toBeNull()
    const resetButtons = screen.getAllByRole('button', { name: 'Reset filters' })
    expect(resetButtons).toHaveLength(2)

    fireEvent.click(resetButtons[1])
    await waitFor(() => {
      expect(screen.getByTestId('location-search').textContent).toBe('?q=Aurora')
    })
  })

  it('falls back cleanly to all when URL filter parameters have invalid values', async () => {
    renderSearch('/progetti/1/cerca?q=Aurora&collection=bogus&status=nope&type=video')

    await waitFor(() => {
      const searchCalls = mockState.calls.filter((u) => u.startsWith('/projects/1/search?'))
      expect(searchCalls.length).toBeGreaterThan(0)
      const params = new URLSearchParams(searchCalls[0].split('?')[1])
      expect(params.get('collection_id')).toBeNull()
      expect(params.get('status')).toBeNull()
      expect(params.get('content_type')).toBeNull()
    })
    expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull()
  })
})
