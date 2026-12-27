// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { getLocale, type Locale, setLocale } from '../i18n'
import { TestQueryProvider } from '../test/queryWrapper'
import {
  chunkReloadKey,
  ErrorBoundary,
  isChunkLoadError,
  RouteErrorBoundary,
} from './ErrorBoundary'
import Layout from './Layout'

vi.mock('../lib/api', () => ({ apiGet: vi.fn(() => new Promise(() => {})) }))
vi.mock('./inference', () => ({
  syncInferenceFromBackend: vi.fn(async () => {}),
  useInference: () => ({
    enabled: false,
    available: false,
    configured: false,
    url: '',
    model: '',
    adapterId: '',
    provider: null,
  }),
}))
vi.mock('./models/names', () => ({ useModelNames: () => () => null }))
vi.mock('./auth', () => ({ useAuth: () => ({ user: null }), logout: vi.fn() }))

function ThrowOnRender({ error }: { error: Error }): never {
  throw error
}

function MaybeCrash({
  shouldCrash,
  label = 'Healthy content',
}: {
  shouldCrash: boolean
  label?: string
}) {
  if (shouldCrash) throw new Error('Simulated render crash')
  return <div data-testid="healthy">{label}</div>
}

describe('ErrorBoundary', () => {
  let prevLocale: Locale
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    prevLocale = getLocale()
    window.sessionStorage.clear()
    // Suppress expected React error boundary console.error noise in test output.
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    cleanup()
    setLocale(prevLocale)
    window.sessionStorage.clear()
    consoleErrorSpy.mockRestore()
  })

  it('detects stale chunk load errors accurately', () => {
    expect(isChunkLoadError(new Error('ChunkLoadError: Loading chunk 12 failed'))).toBe(true)
    expect(
      isChunkLoadError(new Error('Failed to fetch dynamically imported module: /assets/Foo.js')),
    ).toBe(true)
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false)
  })

  it.each([
    [
      'en',
      'Application recovery',
      'Something went wrong',
      'Reload page',
      'Return to projects',
      'Show technical details',
    ],
    [
      'it',
      'Ripristino applicazione',
      'Si è verificato un errore imprevisto',
      'Ricarica pagina',
      'Torna ai progetti',
      'Mostra dettagli tecnici',
    ],
    [
      'fr',
      'Récupération de l’application',
      'Une erreur inattendue s’est produite',
      'Recharger la page',
      'Retour aux projets',
      'Afficher les détails techniques',
    ],
  ] as const)(
    'renders localized root fallback in %s with Reload page, Return to projects, and collapsed details',
    (locale, tab, title, reloadLabel, homeLabel, detailsLabel) => {
      setLocale(locale)
      const onReload = vi.fn()

      render(
        <ErrorBoundary tier="root" onReload={onReload}>
          <ThrowOnRender error={new Error('Root crash boom')} />
        </ErrorBoundary>,
      )

      expect(screen.getByText(tab)).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument()

      const reloadBtn = screen.getByRole('button', { name: reloadLabel })
      fireEvent.click(reloadBtn)
      expect(onReload).toHaveBeenCalledTimes(1)

      const homeLink = screen.getByRole('link', { name: homeLabel })
      expect(homeLink).toHaveAttribute('href', expect.stringMatching(/\/progetti$/))

      // Technical details are collapsed by default.
      const summary = screen.getByText(detailsLabel)
      const details = summary.closest('details')
      expect(details).not.toBeNull()
      expect(details).not.toHaveAttribute('open')
      expect(screen.getByText('Root crash boom')).toBeInTheDocument()
    },
  )

  it('reloads once on a stale chunk error and falls back to a manual reload button if already reloaded', () => {
    setLocale('en')
    const key = chunkReloadKey()
    const firstReload = vi.fn()

    const { unmount } = render(
      <ErrorBoundary tier="root" onReload={firstReload}>
        <ThrowOnRender
          error={new Error('Failed to fetch dynamically imported module: /assets/Page.js')}
        />
      </ErrorBoundary>,
    )

    expect(window.sessionStorage.getItem(key)).toBe('1')
    expect(firstReload).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('heading', { name: 'Updating Tabularium…' })).toBeInTheDocument()
    unmount()

    // Second time with the reload guard already set: do not loop, show manual Reload page button.
    const secondReload = vi.fn()
    render(
      <ErrorBoundary tier="root" onReload={secondReload}>
        <ThrowOnRender
          error={new Error('Failed to fetch dynamically imported module: /assets/Page.js')}
        />
      </ErrorBoundary>,
    )

    expect(secondReload).not.toHaveBeenCalled()
    const manualReloadBtn = screen.getByRole('button', { name: 'Reload page' })
    fireEvent.click(manualReloadBtn)
    expect(secondReload).toHaveBeenCalledTimes(1)
  })

  it('isolates a route crash inside Layout, translates live on locale switch, and resets automatically on navigation', () => {
    setLocale('en')

    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={['/progetti/3/riconoscimenti']}>
          <Routes>
            <Route element={<Layout />}>
              <Route
                path="progetti/:id/riconoscimenti"
                element={<ThrowOnRender error={new Error('Route crash in recognitions')} />}
              />
              <Route
                path="progetti/:id"
                element={<div data-testid="project-pages">Pages OK</div>}
              />
              <Route path="modelli" element={<div data-testid="models-page">Models OK</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TestQueryProvider>,
    )

    // Header and ProjectNav remain visible and interactive.
    expect(screen.getByText('Tabularium')).toBeInTheDocument()
    const projectNav = screen.getByRole('navigation', { name: 'Project' })
    expect(within(projectNav).getByRole('link', { name: 'Pages' })).toBeInTheDocument()

    // Route fallback renders in English.
    expect(
      screen.getByRole('heading', { name: 'This page could not be displayed' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()

    // Switching language in the header updates the fallback live (fr, then it).
    const langGroup = screen.getByRole('group', { name: 'Language' })
    fireEvent.click(within(langGroup).getByRole('button', { name: 'Français' }))
    expect(
      screen.getByRole('heading', { name: 'Impossible d’afficher cette page' }),
    ).toBeInTheDocument()

    fireEvent.click(within(langGroup).getByRole('button', { name: 'Italiano' }))
    expect(
      screen.getByRole('heading', { name: 'Impossibile visualizzare questa pagina' }),
    ).toBeInTheDocument()

    // Navigating via the header clears the route error automatically without a full reload.
    fireEvent.click(screen.getByRole('link', { name: 'Modelli' }))
    expect(screen.getByTestId('models-page')).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: 'Impossibile visualizzare questa pagina' }),
    ).not.toBeInTheDocument()
  })

  it('catches errors on the standalone tabella/:blockId route via RouteErrorBoundary', () => {
    setLocale('en')

    render(
      <MemoryRouter initialEntries={['/tabella/42']}>
        <Routes>
          <Route
            path="tabella/:blockId"
            element={
              <RouteErrorBoundary>
                <ThrowOnRender error={new Error('Standalone table route crash')} />
              </RouteErrorBoundary>
            }
          />
          <Route path="progetti" element={<div data-testid="projects-home">Projects OK</div>} />
        </Routes>
      </MemoryRouter>,
    )

    expect(
      screen.getByRole('heading', { name: 'This page could not be displayed' }),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('link', { name: 'Return to projects' }))
    expect(screen.getByTestId('projects-home')).toBeInTheDocument()
  })

  it('remounts widget children on Retry canvas and resets when resetKeys change', () => {
    setLocale('en')
    let shouldCrash = true

    function DynamicCanvas() {
      return <MaybeCrash shouldCrash={shouldCrash} label="Canvas ready" />
    }

    const { rerender } = render(
      <ErrorBoundary tier="canvas" resetKeys={[1]}>
        <DynamicCanvas />
      </ErrorBoundary>,
    )

    expect(screen.getByText('Canvas recovery')).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Canvas could not be displayed' }),
    ).toBeInTheDocument()

    // Retry remounts cleanly when the underlying error is gone.
    shouldCrash = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry canvas' }))
    expect(screen.getByTestId('healthy')).toHaveTextContent('Canvas ready')

    // Changing resetKeys clears a subsequent error automatically.
    shouldCrash = true
    rerender(
      <ErrorBoundary tier="canvas" resetKeys={[1]}>
        <DynamicCanvas />
      </ErrorBoundary>,
    )
    expect(
      screen.getByRole('heading', { name: 'Canvas could not be displayed' }),
    ).toBeInTheDocument()

    shouldCrash = false
    rerender(
      <ErrorBoundary tier="canvas" resetKeys={[2]}>
        <DynamicCanvas />
      </ErrorBoundary>,
    )
    expect(screen.getByTestId('healthy')).toHaveTextContent('Canvas ready')
  })
})
