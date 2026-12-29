// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { t } from '../i18n'
import { TestQueryProvider } from '../test/queryWrapper'
import Layout from './Layout'
import { CANONICAL_ROUTES, samplePathForPattern } from './routes'

vi.mock('../lib/api', () => ({ apiGet: vi.fn(() => new Promise(() => {})) }))
const inferenceState = vi.hoisted(() => ({
  value: {
    enabled: false,
    available: false,
    configured: false,
    url: '',
    model: '',
    adapterId: '',
    provider: null as string | null,
  },
}))
vi.mock('./inference', () => ({
  syncInferenceFromBackend: vi.fn(async () => {}),
  useInference: () => inferenceState.value,
}))
vi.mock('./models/names', () => ({ useModelNames: () => () => null }))
vi.mock('./auth', () => ({ useAuth: () => ({ user: null }), logout: vi.fn() }))

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}

describe('Layout', () => {
  afterEach(() => {
    cleanup()
    inferenceState.value = {
      enabled: false,
      available: false,
      configured: false,
      url: '',
      model: '',
      adapterId: '',
      provider: null,
    }
  })

  const renderAt = (path: string) =>
    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<Layout />}>
              <Route path="*" element={<Where />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TestQueryProvider>,
    )

  it('shows no model status before a model is chosen', () => {
    inferenceState.value = {
      ...inferenceState.value,
      enabled: true,
      model: 'MonkeyOCRv2',
      url: 'http://127.0.0.1:8888/v1',
    }
    renderAt('/')
    expect(screen.queryByText('Non disponibile')).not.toBeInTheDocument()
    expect(screen.queryByTitle('Cambia modello o esecuzione')).not.toBeInTheDocument()
  })

  it('the user menu leads to the help', () => {
    renderAt('/projects')
    expect(screen.getByRole('link', { name: 'Aiuto' })).toHaveAttribute(
      'href',
      'https://tabularium-ocr.org/',
    )
  })

  it('the language changes from the header, without opening a menu', () => {
    renderAt('/projects')
    const group = screen.getByRole('group', { name: 'Lingua' })
    expect(group.closest('.menu, [role="menu"], details')).toBeNull()
    const itBtn = within(group).getByRole('button', { name: 'IT (Italiano)' })
    const enBtn = within(group).getByRole('button', { name: 'EN (English)' })
    const frBtn = within(group).getByRole('button', { name: 'FR (Français)' })
    expect(itBtn.getAttribute('aria-label')).toMatch(/^IT\b/)
    expect(enBtn.getAttribute('aria-label')).toMatch(/^EN\b/)
    expect(frBtn.getAttribute('aria-label')).toMatch(/^FR\b/)
    expect(itBtn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(frBtn)
    expect(screen.getByRole('link', { name: 'Projets' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'IT (Italiano)' }))
    expect(screen.getByRole('link', { name: 'Progetti' })).toBeInTheDocument()
  })

  it('names the app Tabularium', () => {
    renderAt('/')
    const brand = screen.getByRole('link', { name: 'Tabularium' })
    expect(brand).toBeInTheDocument()
    expect(brand).toHaveClass('min-h-[24px]')
    expect(screen.queryByText('Lab')).not.toBeInTheDocument()
  })

  it('the main navigation is Progetti, Modelli and Informazioni', () => {
    renderAt('/projects')
    const nav = screen.getByRole('navigation', { name: 'Sezioni' })
    expect(within(nav).getByRole('link', { name: 'Progetti' })).toHaveAttribute('href', '/projects')
    expect(within(nav).getByRole('link', { name: 'Modelli' })).toHaveAttribute('href', '/models')
    expect(within(nav).getByRole('link', { name: 'Informazioni' })).toHaveAttribute(
      'href',
      '/about',
    )
    for (const old of ['Archivio', 'Riconosci', 'Annotazione', 'Fine-tuning']) {
      expect(within(nav).queryByRole('link', { name: old })).not.toBeInTheDocument()
    }
  })

  it('inside a project, its sections are tabs of the project', () => {
    renderAt('/projects/3/recognitions')
    const nav = screen.getByRole('navigation', { name: 'Progetto' })
    expect(within(nav).getByRole('link', { name: 'Pagine' })).toHaveAttribute('href', '/projects/3')
    expect(within(nav).getByRole('link', { name: 'Riconoscimenti' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(within(nav).getByRole('link', { name: 'Fine-tuning' })).toHaveAttribute(
      'href',
      '/projects/3/fine-tuning',
    )
    expect(screen.getByRole('link', { name: 'Progetti' })).toHaveAttribute('aria-current', 'page')
  })

  it('the fine-tuning steps sit under the project tab', () => {
    renderAt('/projects/3/fine-tuning/train')
    const steps = screen.getByRole('navigation', { name: 'Percorso di fine-tuning' })
    expect(within(steps).getByRole('link', { name: '2 · Addestra' })).toHaveAttribute(
      'href',
      '/projects/3/fine-tuning/train',
    )
    expect(within(steps).getByRole('link', { name: '1 · Prepara i dati' })).toHaveAttribute(
      'href',
      '/projects/3/fine-tuning/data',
    )
    expect(within(steps).getAllByRole('link')).toHaveLength(3)
  })

  it('comparing models is part of the evaluation step', () => {
    renderAt('/projects/3/fine-tuning/compare')
    const steps = screen.getByRole('navigation', { name: 'Percorso di fine-tuning' })
    expect(within(steps).getByRole('link', { name: '3 · Valuta la qualità' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(within(steps).queryByRole('link', { name: 'Benchmark' })).not.toBeInTheDocument()
    expect(within(steps).queryByRole('link', { name: 'Panoramica' })).not.toBeInTheDocument()
  })

  it('the model trial stays under Modelli', () => {
    renderAt('/playground')
    expect(screen.getByRole('link', { name: 'Modelli' })).toHaveAttribute('aria-current', 'page')
  })

  it('switches projects via keyboard-navigable Menu links without navigating on arrow traversal', async () => {
    const { apiGet } = await import('../lib/api')
    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path === '/projects') {
        return {
          items: [
            { id: 3, name: 'Archivio Notarile 1842' },
            { id: 7, name: 'Catasto Storico 1890' },
          ],
        }
      }
      return {}
    })

    renderAt('/projects/3/recognitions')
    const switcher = await screen.findByLabelText('Cambia progetto')
    expect(switcher.tagName).toBe('SUMMARY')
    expect(screen.queryByRole('combobox', { name: 'Cambia progetto' })).not.toBeInTheDocument()

    // Open with ArrowDown and step to the second project without navigating.
    fireEvent.keyDown(switcher, { key: 'ArrowDown' })
    const firstLink = screen.getByRole('link', { name: 'Archivio Notarile 1842' })
    const secondLink = screen.getByRole('link', { name: 'Catasto Storico 1890' })
    expect(firstLink).toHaveAttribute('aria-current', 'page')
    expect(firstLink).toHaveFocus()
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/3/recognitions')

    fireEvent.keyDown(firstLink, { key: 'ArrowDown' })
    expect(secondLink).toHaveFocus()
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/3/recognitions')

    // Activating the highlighted link navigates to the target project.
    fireEvent.click(secondLink)
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/7/recognitions')
  })

  it('announces backend unreachable badge with role="alert" when /health fails', async () => {
    const { apiGet } = await import('../lib/api')
    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path === '/health') throw new Error('network error')
      return {}
    })

    renderAt('/projects')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/non raggiungibile|unreachable/i)
  })

  it('gives main#contenuto tabIndex=-1, uses min-h-screen on standard routes, and updates document.title', () => {
    const { container } = renderAt('/projects')
    const main = screen.getByRole('main')
    const header = screen.getByRole('banner')
    const outletWrapper = screen.getByTestId('where').parentElement
    expect(main).toHaveAttribute('id', 'contenuto')
    expect(main).toHaveAttribute('tabindex', '-1')
    expect(container.firstElementChild).toHaveClass('min-h-screen')
    expect(container.firstElementChild).not.toHaveClass(
      'app-shell-canvas',
      'h-screen',
      'overflow-hidden',
    )
    expect(header).toHaveClass('app-header-sticky')
    expect(outletWrapper).toHaveClass('workspace-page')
    expect(outletWrapper).not.toHaveClass('h-full')
    expect(document.title).toBe('Progetti — Tabularium')
  })

  it('applies app-shell-canvas on English Studio and Table routes, omits sticky header, and clears --sticky-header-h', () => {
    document.documentElement.style.setProperty('--sticky-header-h', '88px')
    const studio = renderAt('/projects/3/studio')
    const studioOutlet = screen.getByTestId('where').parentElement
    expect(studio.container.firstElementChild).toHaveClass('app-shell-canvas')
    expect(screen.getByRole('banner')).not.toHaveClass('app-header-sticky')
    expect(screen.getByRole('main')).toHaveClass('app-main-canvas')
    expect(studioOutlet).toHaveClass('h-full')
    expect(studioOutlet).not.toHaveClass('workspace-page')
    expect(document.documentElement.style.getPropertyValue('--sticky-header-h')).toBe('')
    expect(document.title).toBe('Studio — Tabularium')
    studio.unmount()

    document.documentElement.style.setProperty('--sticky-header-h', '88px')
    const table = renderAt('/table/9')
    const tableOutlet = screen.getByTestId('where').parentElement
    expect(table.container.firstElementChild).toHaveClass('app-shell-canvas')
    expect(screen.getByRole('banner')).not.toHaveClass('app-header-sticky')
    expect(screen.getByRole('main')).toHaveClass('app-main-canvas')
    expect(tableOutlet).toHaveClass('h-full')
    expect(tableOutlet).not.toHaveClass('workspace-page')
    expect(document.documentElement.style.getPropertyValue('--sticky-header-h')).toBe('')
    expect(document.title).toBe('Tabella — Tabularium')
  })

  it('matches canvas shell mode and non-fallback document titles across every canonical route', () => {
    const notFoundTitle = t('notFound.title')
    for (const route of CANONICAL_ROUTES) {
      const path = samplePathForPattern(route.pattern)
      const { container, unmount } = renderAt(path)
      const main = screen.getByRole('main')
      const header = screen.getByRole('banner')
      const outletWrapper = screen.getByTestId('where').parentElement

      if (route.canvasWorkspace) {
        expect(container.firstElementChild).toHaveClass('app-shell-canvas')
        expect(main).toHaveClass('app-main-canvas')
        expect(header).not.toHaveClass('app-header-sticky')
        expect(outletWrapper).toHaveClass('h-full')
        expect(outletWrapper).not.toHaveClass('workspace-page')
      } else {
        expect(container.firstElementChild).not.toHaveClass('app-shell-canvas')
        expect(main).not.toHaveClass('app-main-canvas')
        expect(header).toHaveClass('app-header-sticky')
        expect(outletWrapper).toHaveClass('workspace-page')
        expect(outletWrapper).not.toHaveClass('h-full')
      }

      expect(document.title).not.toContain(notFoundTitle)
      unmount()
    }
  })

  it('syncs --sticky-header-h via ResizeObserver, gates duplicate writes, and cleans up', () => {
    let observerCallback: ResizeObserverCallback | null = null
    const observe = vi.fn()
    const disconnect = vi.fn()
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb
      }
      observe = observe
      unobserve = vi.fn()
      disconnect = disconnect
    }
    const origResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
    const setPropertySpy = vi.spyOn(document.documentElement.style, 'setProperty')

    try {
      const { unmount } = renderAt('/projects/3')
      expect(observe).toHaveBeenCalledTimes(1)
      const header = screen.getByRole('banner')
      expect(observe).toHaveBeenCalledWith(header)

      const triggerResize = (height: number) => {
        observerCallback?.(
          [
            {
              target: header,
              contentRect: { height } as DOMRectReadOnly,
              borderBoxSize: [{ blockSize: height, inlineSize: 1200 }] as ResizeObserverSize[],
              contentBoxSize: [{ blockSize: height, inlineSize: 1200 }] as ResizeObserverSize[],
              devicePixelContentBoxSize: [],
            },
          ],
          {} as ResizeObserver,
        )
      }

      triggerResize(92.4)
      expect(document.documentElement.style.getPropertyValue('--sticky-header-h')).toBe('92px')
      expect(setPropertySpy).toHaveBeenCalledTimes(1)

      // Same rounded height must not trigger another style write.
      triggerResize(92.2)
      expect(setPropertySpy).toHaveBeenCalledTimes(1)

      // Header growing to 3 rows updates the custom property.
      triggerResize(128.6)
      expect(document.documentElement.style.getPropertyValue('--sticky-header-h')).toBe('129px')
      expect(setPropertySpy).toHaveBeenCalledTimes(2)

      unmount()
      expect(disconnect).toHaveBeenCalledTimes(1)
      expect(document.documentElement.style.getPropertyValue('--sticky-header-h')).toBe('')
    } finally {
      setPropertySpy.mockRestore()
      globalThis.ResizeObserver = origResizeObserver
    }
  })
})
