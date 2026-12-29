// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { LOCALES, setLocale, t } from '../i18n'
import { CANONICAL_ROUTES, samplePathForPattern } from './routes'
import {
  formatDocumentTitle,
  resolveRouteTitle,
  useDocumentTitle,
  useRouteDocumentTitle,
} from './routeTitles'

const ALL_APP_ROUTES = CANONICAL_ROUTES.map((route) => samplePathForPattern(route.pattern))

function RouteTitleHarness({
  override,
  entity,
}: {
  override?: string | null
  entity?: string | null
}) {
  useRouteDocumentTitle()
  return override !== undefined ? <ChildTitle title={override} entity={entity} /> : null
}

function ChildTitle({ title, entity }: { title?: string | null; entity?: string | null }) {
  useDocumentTitle(title, entity)
  return null
}

afterEach(() => {
  cleanup()
  setLocale('it')
  document.title = ''
})

describe('routeTitles & useDocumentTitle', () => {
  it('resolves a distinct localized title for every canonical route in it, en, and fr without falling back to notFound', () => {
    for (const locale of LOCALES) {
      setLocale(locale)
      const notFoundTitle = t('notFound.title')
      const resolved = ALL_APP_ROUTES.map((path) => resolveRouteTitle(path, t))
      const titles = resolved.map((section) => formatDocumentTitle([section], t('app.title')))
      expect(new Set(titles).size).toBe(ALL_APP_ROUTES.length)
      for (const section of resolved) {
        expect(section).not.toBe(notFoundTitle)
      }
      for (const title of titles) {
        expect(title).toContain(t('app.title'))
        expect(title).not.toBe(t('app.title'))
      }
      expect(resolveRouteTitle('/', t)).toBe(t('projects.title'))
    }
  })

  it('falls back to the localized not-found title for unknown routes', () => {
    setLocale('en')
    expect(resolveRouteTitle('/does/not/exist', t)).toBe(t('notFound.title'))
  })

  it('lets page-level useDocumentTitle override route titles and restores them on unmount', () => {
    setLocale('en')
    const { rerender } = render(
      <MemoryRouter initialEntries={['/projects/1']}>
        <Routes>
          <Route path="*" element={<RouteTitleHarness override={null} />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(document.title).toBe('Pages — Tabularium')

    rerender(
      <MemoryRouter initialEntries={['/projects/1']}>
        <Routes>
          <Route
            path="*"
            element={<RouteTitleHarness override="Pages" entity="Historic Shipping Index" />}
          />
        </Routes>
      </MemoryRouter>,
    )
    expect(document.title).toBe('Historic Shipping Index — Pages — Tabularium')

    rerender(
      <MemoryRouter initialEntries={['/projects/1']}>
        <Routes>
          <Route path="*" element={<RouteTitleHarness />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(document.title).toBe('Pages — Tabularium')
  })

  it('updates document.title reactively when locale changes', () => {
    setLocale('it')
    render(
      <MemoryRouter initialEntries={['/models']}>
        <Routes>
          <Route path="*" element={<RouteTitleHarness />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(document.title).toBe('Modelli — Tabularium')

    act(() => setLocale('fr'))
    expect(document.title).toBe('Modèles — Tabularium')

    act(() => setLocale('en'))
    expect(document.title).toBe('Models — Tabularium')
  })
})
