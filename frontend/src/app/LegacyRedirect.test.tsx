// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { LegacyRedirect } from './LegacyRedirect'

afterEach(cleanup)

function LocationEcho() {
  const { pathname, search, hash } = useLocation()
  return <div data-testid="loc">{`${pathname}${search}${hash}`}</div>
}

describe('LegacyRedirect', () => {
  it('redirects Italian routes to canonical English while preserving query params and hash fragments', () => {
    render(
      <MemoryRouter initialEntries={['/progetti/2/riconoscimenti/24?foo=bar#section']}>
        <Routes>
          <Route path="/progetti/*" element={<LegacyRedirect />} />
          <Route path="/projects/*" element={<LocationEcho />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByTestId('loc')).toHaveTextContent(
      '/projects/2/recognitions/24?foo=bar#section',
    )
  })

  it('redirects Italian top-level routes while preserving query params and hash fragments', () => {
    render(
      <MemoryRouter initialEntries={['/impostazioni?s=ambiente#gpu']}>
        <Routes>
          <Route path="/impostazioni" element={<LegacyRedirect />} />
          <Route path="/settings" element={<LocationEcho />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByTestId('loc')).toHaveTextContent('/settings?s=ambiente#gpu')
  })
})
