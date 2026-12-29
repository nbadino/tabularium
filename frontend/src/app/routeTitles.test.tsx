// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { LOCALES, setLocale, t } from '../i18n'
import {
  isAdminProtectedPath,
  isCanvasWorkspacePath,
  ROUTE_METADATA,
  ROUTE_PATHS,
} from './routeMetadata'
import {
  formatDocumentTitle,
  ROUTE_TITLES,
  resolveRouteTitle,
  useDocumentTitle,
  useRouteDocumentTitle,
} from './routeTitles'

const ALL_APP_ROUTES = [
  '/projects',
  '/projects/1',
  '/projects/1/recognitions',
  '/projects/1/recognitions/42',
  '/projects/1/studio',
  '/projects/1/review',
  '/projects/1/search',
  '/projects/1/tables',
  '/projects/1/advanced',
  '/projects/1/fine-tuning',
  '/projects/1/fine-tuning/data',
  '/projects/1/fine-tuning/train',
  '/projects/1/fine-tuning/evaluate',
  '/projects/1/fine-tuning/compare',
  '/models',
  '/playground',
  '/settings',
  '/about',
  '/users',
  '/table/9',
]

function extractCanonicalAppRoutes(appSource: string): string[] {
  const routes: string[] = []
  const routeTagRe = /<Route\b[^>]*>/g
  for (const match of appSource.matchAll(routeTagRe)) {
    const tag = match[0]
    if (tag.includes('LegacyRedirect') || tag.includes('LEGACY_PATHS')) continue
    if (/\bpath=["']\*["']/.test(tag)) continue

    const exprPath = /\bpath=\{ROUTE_PATHS\.([A-Za-z0-9_]+)\}/.exec(tag)
    if (exprPath) {
      const key = exprPath[1] as keyof typeof ROUTE_PATHS
      expect(ROUTE_PATHS[key], `Unknown ROUTE_PATHS.${key} in App.tsx`).toBeDefined()
      routes.push(ROUTE_PATHS[key])
      continue
    }

    const literalPath = /\bpath=["']([^"']+)["']/.exec(tag)
    if (literalPath) {
      const raw = literalPath[1]
      routes.push(raw.startsWith('/') ? raw : `/${raw}`)
    }
  }
  return routes
}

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

describe('routeTitles, routeMetadata & useDocumentTitle', () => {
  it('resolves a distinct localized title for every canonical English route and / in it, en, and fr', () => {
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

      const rootTitle = resolveRouteTitle('/', t)
      expect(rootTitle).toBe(t('projects.title'))
      expect(rootTitle).not.toBe(notFoundTitle)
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

  it('identifies canvas workspace routes for Studio and Table Workspace only', () => {
    expect(isCanvasWorkspacePath('/projects/3/studio')).toBe(true)
    expect(isCanvasWorkspacePath('/projects/3/studio/')).toBe(true)
    expect(isCanvasWorkspacePath('/table/9')).toBe(true)
    expect(isCanvasWorkspacePath('/table/9/')).toBe(true)

    expect(isCanvasWorkspacePath('/')).toBe(false)
    expect(isCanvasWorkspacePath('/projects')).toBe(false)
    expect(isCanvasWorkspacePath('/projects/3')).toBe(false)
    expect(isCanvasWorkspacePath('/projects/3/tables')).toBe(false)
    expect(isCanvasWorkspacePath('/projects/3/studio/extra')).toBe(false)
    expect(isCanvasWorkspacePath('/models')).toBe(false)
    expect(isCanvasWorkspacePath('/does/not/exist')).toBe(false)
  })

  it('identifies canonical and legacy Italian admin-protected routes', () => {
    for (const path of [
      '/settings',
      '/settings/',
      '/settings/environment',
      '/users',
      '/users/',
      '/users/42',
      '/impostazioni',
      '/impostazioni/',
      '/utenti',
      '/utenti/',
    ]) {
      expect(isAdminProtectedPath(path), path).toBe(true)
    }

    for (const path of ['/', '/projects', '/models', '/users-guide', '/settings-help']) {
      expect(isAdminProtectedPath(path), path).toBe(false)
    }
  })

  it('keeps App.tsx canonical routes in exact parity with ROUTE_METADATA and ROUTE_TITLES', () => {
    const appSource = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8')
    const appRoutes = extractCanonicalAppRoutes(appSource)
    const metadataPatterns = ROUTE_METADATA.map((entry) => entry.pattern).filter((p) => p !== '/')

    expect(appRoutes.length).toBe(ALL_APP_ROUTES.length)
    expect(new Set(appRoutes)).toEqual(new Set(metadataPatterns))
    expect(ROUTE_TITLES.map((entry) => entry.pattern)).toEqual(
      ROUTE_METADATA.map((entry) => entry.pattern),
    )
  })
})
