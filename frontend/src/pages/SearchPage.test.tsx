// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { setLocale } from '../i18n'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async () => ({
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
  })),
}))

import SearchPage from './SearchPage'

afterEach(cleanup)

describe('SearchPage accessibility', () => {
  it('wraps the zoomed page preview in a keyboard-focusable ScrollRegion', async () => {
    setLocale('en')
    render(
      <MemoryRouter initialEntries={['/progetti/1/cerca?q=Aurora']}>
        <Routes>
          <Route path="/progetti/:id/cerca" element={<SearchPage />} />
        </Routes>
      </MemoryRouter>,
    )

    const region = await screen.findByRole('region', { name: /Page preview/ })
    expect(region).toHaveAttribute('tabindex', '0')
  })
})
