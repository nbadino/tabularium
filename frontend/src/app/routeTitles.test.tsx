// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { LOCALES, setLocale, t } from '../i18n'
import {
  formatDocumentTitle,
  resolveRouteTitle,
  useDocumentTitle,
  useRouteDocumentTitle,
} from './routeTitles'

const ALL_APP_ROUTES = [
  '/progetti',
  '/progetti/1',
  '/progetti/1/riconoscimenti',
  '/progetti/1/riconoscimenti/42',
  '/progetti/1/studio',
  '/progetti/1/revisione',
  '/progetti/1/cerca',
  '/progetti/1/tabelle',
  '/progetti/1/avanzate',
  '/progetti/1/fine-tuning',
  '/progetti/1/fine-tuning/dati',
  '/progetti/1/fine-tuning/addestra',
  '/progetti/1/fine-tuning/valuta',
  '/progetti/1/fine-tuning/confronta',
  '/modelli',
  '/playground',
  '/impostazioni',
  '/about',
  '/utenti',
  '/tabella/9',
]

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
  it('resolves a distinct localized title for every application route in it, en, and fr', () => {
    for (const locale of LOCALES) {
      setLocale(locale)
      const titles = ALL_APP_ROUTES.map((path) =>
        formatDocumentTitle([resolveRouteTitle(path, t)], t('app.title')),
      )
      expect(new Set(titles).size).toBe(ALL_APP_ROUTES.length)
      for (const title of titles) {
        expect(title).toContain(t('app.title'))
        expect(title).not.toBe(t('app.title'))
      }
    }
  })

  it('falls back to the localized not-found title for unknown routes', () => {
    setLocale('en')
    expect(resolveRouteTitle('/does/not/exist', t)).toBe(t('notFound.title'))
  })

  it('lets page-level useDocumentTitle override route titles and restores them on unmount', () => {
    setLocale('en')
    const { rerender } = render(
      <MemoryRouter initialEntries={['/progetti/1']}>
        <Routes>
          <Route path="*" element={<RouteTitleHarness override={null} />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(document.title).toBe('Pages — Tabularium')

    rerender(
      <MemoryRouter initialEntries={['/progetti/1']}>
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
      <MemoryRouter initialEntries={['/progetti/1']}>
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
      <MemoryRouter initialEntries={['/modelli']}>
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
