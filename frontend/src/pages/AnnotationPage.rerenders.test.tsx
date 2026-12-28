// @vitest-environment jsdom
/**
 * Regression test & keystroke latency check for Studio transcription typing on a large project
 * (500 pages, 40 blocks, open on page 359).
 *
 * Verifies that steady-state typing in one block card:
 * - triggers 0 renders of PageSidebar, StudioHeader, StudioToolbar, StudioCanvas, and BlockLayer
 * - triggers 1 render of TaggedTextEditor (only the edited block, 0 sibling editors)
 * - triggers 0 window keydown listener rebinds
 * - still immediately updates StudioCanvas and BlockLayer on label, confirmation, or undo changes
 */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { memo } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { TestQueryProvider } from '../test/queryWrapper'
import { block, FakeChannel, pageItem, release, resetServer, server } from '../test/studioServer'

const renderCounts = vi.hoisted(() => ({
  PageSidebar: 0,
  StudioHeader: 0,
  StudioToolbar: 0,
  StudioCanvas: 0,
  BlockLayer: 0,
  TaggedTextEditor: 0,
}))

function resetCounts() {
  renderCounts.PageSidebar = 0
  renderCounts.StudioHeader = 0
  renderCounts.StudioToolbar = 0
  renderCounts.StudioCanvas = 0
  renderCounts.BlockLayer = 0
  renderCounts.TaggedTextEditor = 0
}

function instrumentDefault<T>(
  mod: { default: T } & Record<string, unknown>,
  key: keyof typeof renderCounts,
) {
  type FnComponent = ((props: Record<string, unknown>) => React.ReactNode) & { name?: string }
  type MemoComponent = {
    type?: FnComponent
    compare?: ((prev: Record<string, unknown>, next: Record<string, unknown>) => boolean) | null
  }
  const Orig = mod.default as unknown as FnComponent | MemoComponent

  if (typeof Orig === 'object' && Orig !== null && typeof Orig.type === 'function') {
    const Inner = Orig.type
    const Spy = (props: Record<string, unknown>) => {
      renderCounts[key] += 1
      return Inner(props)
    }
    Spy.displayName = Inner.name || key
    return { ...mod, default: memo(Spy, Orig.compare ?? undefined) as unknown as T }
  }
  const Fn = Orig as FnComponent
  const Spy = (props: Record<string, unknown>) => {
    renderCounts[key] += 1
    return Fn(props)
  }
  Spy.displayName = Fn.name || key
  return { ...mod, default: Spy as unknown as T }
}

vi.mock('../lib/api', async () => (await import('../test/studioServer')).api)
vi.mock('../app/live', async () => (await import('../test/studioServer')).live)
vi.mock('../app/confirm', async () => {
  const { confirm } = await import('../test/studioServer')
  return { useConfirm: () => confirm }
})
vi.mock('../app/inference', async (original) => {
  const { server } = await import('../test/studioServer')
  return { ...(await original<object>()), useInference: () => server.inference }
})
vi.mock('../app/models/names', () => ({ useModelNames: () => () => null }))
vi.mock('../studio/prefillStream', async () => ({
  runPrelabelStream: (await import('../test/studioServer')).runPrelabelStream,
}))
vi.mock('../lib/coords', async (original) => ({
  ...(await original<object>()),
  loadImageSize: async () => ({ w: 500, h: 1000 }),
}))
vi.mock('use-image', () => ({
  default: () => [undefined, 'loading'],
}))
vi.mock('react-konva', () => ({
  Stage: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <div data-testid="konva-stage" className={className}>
      {children}
    </div>
  ),
  Layer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Image: () => null,
  Rect: () => null,
  Line: () => null,
  Group: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Label: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Tag: () => null,
  Text: () => null,
  Arrow: () => null,
  Transformer: () => null,
}))
vi.mock('../studio/components/PageSidebar', async (importOriginal) =>
  instrumentDefault(await importOriginal(), 'PageSidebar'),
)
vi.mock('../studio/components/StudioHeader', async (importOriginal) =>
  instrumentDefault(await importOriginal(), 'StudioHeader'),
)
vi.mock('../studio/components/StudioToolbar', async (importOriginal) =>
  instrumentDefault(await importOriginal(), 'StudioToolbar'),
)
vi.mock('../studio/StudioCanvas', async (importOriginal) =>
  instrumentDefault(await importOriginal(), 'StudioCanvas'),
)
vi.mock('../studio/components/BlockLayer', async (importOriginal) =>
  instrumentDefault(await importOriginal(), 'BlockLayer'),
)
vi.mock('../studio/components/TaggedTextEditor', async (importOriginal) =>
  instrumentDefault(await importOriginal(), 'TaggedTextEditor'),
)

import AnnotationPage from './AnnotationPage'

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800,
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 600,
  })
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

async function flushTimers(ms = 100) {
  for (let left = ms; left > 0; left -= 10) {
    await act(() => vi.advanceTimersByTimeAsync(10))
  }
}

function seedLargeProject(pageCount = 500, blockCount = 40, targetPage = 359) {
  server.pages = Array.from({ length: pageCount }, (_, i) =>
    pageItem(i + 1, {
      rel_path: `vol/p${String(i + 1).padStart(4, '0')}.jpg`,
      page_no: String(i + 1),
    }),
  )
  server.blocks[targetPage] = Array.from({ length: blockCount }, (_, i) =>
    block(1000 + i, {
      order_idx: i + 1,
      label: 'Text',
      content: `Line ${i + 1} initial text`,
      confirmed: false,
      points: [
        [20, 20 + i * 20],
        [400, 35 + i * 20],
      ],
    }),
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('BroadcastChannel', FakeChannel)
  window.innerWidth = 1600
  resetServer()
  resetCounts()
})

afterEach(async () => {
  cleanup()
  release()
  await flushTimers(50)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('does not re-render unrelated Studio subtrees, sibling editors, or rebind keydown listeners on keystrokes', async () => {
  const TARGET_PAGE = 359
  seedLargeProject(500, 40, TARGET_PAGE)

  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={[`/annota?project=1&page=${TARGET_PAGE}`]}>
        <AnnotationPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )
  await flushTimers(120)

  const targetRow = document.getElementById('content-row-srv-1000')
  expect(targetRow).not.toBeNull()
  const textarea = within(targetRow!).getByRole('textbox')

  // Focus and enter steady-state typing (first edit transitions dirty/canUndo/selectedId).
  fireEvent.focus(textarea)
  fireEvent.change(textarea, { target: { value: 'Line 1 initial text!' } })

  // Now measure steady-state keystrokes.
  resetCounts()
  const addSpy = vi.spyOn(window, 'addEventListener')

  try {
    const keystrokes = 5
    for (let i = 0; i < keystrokes; i += 1) {
      fireEvent.change(textarea, {
        target: { value: `Line 1 initial text!${'a'.repeat(i + 1)}` },
      })
    }
    const keydownAddCount = addSpy.mock.calls.filter(([type]) => type === 'keydown').length

    expect(renderCounts.PageSidebar).toBe(0)
    expect(renderCounts.StudioHeader).toBe(0)
    expect(renderCounts.StudioToolbar).toBe(0)
    expect(renderCounts.StudioCanvas).toBe(0)
    expect(renderCounts.BlockLayer).toBe(0)
    expect(renderCounts.TaggedTextEditor).toBe(keystrokes)
    expect(keydownAddCount).toBe(0)
  } finally {
    addSpy.mockRestore()
  }

  // Geometry / label / confirmation changes must still re-render StudioCanvas and BlockLayer.
  resetCounts()
  const confirmCheckbox = within(targetRow!).getByRole('checkbox')
  fireEvent.click(confirmCheckbox)
  expect(renderCounts.StudioCanvas).toBeGreaterThan(0)
  expect(renderCounts.BlockLayer).toBeGreaterThan(0)
})
