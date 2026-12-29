// @vitest-environment jsdom
/**
 * Integration tests for the single docked contextual Studio bar in AnnotationPage.
 *
 * Covers:
 * 1. Selecting a single rectangle block in All, Canvas only, and Transcription only modes
 *    renders exactly one BlockGeometryControls toolbar in the docked bar (zero duplicates).
 * 2. Selecting a polygon vertex switches the single docked BlockGeometryControls into vertex
 *    mode with X, Y, nudge, Add point, and Delete point controls.
 * 3. Selecting two or more blocks renders exactly one SelectionActionBar in the docked bar
 *    with zero duplicate bars in StudioCanvas or ContentPane across all Studio modes.
 * 4. New block and Finish polygon actions live in StudioToolbar with zero floating overlays
 *    on StudioCanvas.
 * 5. Geometry/vertex/bulk actions record undo history and emit LiveAnnouncer announcements.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { LiveAnnouncer } from '../app/LiveAnnouncer'
import { setLocale } from '../i18n'
import { TestQueryProvider } from '../test/queryWrapper'
import { block, FakeChannel, release, resetServer, seen, server } from '../test/studioServer'
import AnnotationPage from './AnnotationPage'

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

const mockAddDefaultBlock = vi.fn()
const mockFinishPolygon = vi.fn()

vi.mock('../studio/StudioCanvas', async () => {
  const { seen } = await import('../test/studioServer')
  return {
    default: (props: {
      actionsRef?: { current: { addDefaultBlock: () => void; finishPolygon: () => void } | null }
    }) => {
      seen.canvas = props
      if (props.actionsRef) {
        props.actionsRef.current = {
          addDefaultBlock: mockAddDefaultBlock,
          finishPolygon: mockFinishPolygon,
        }
      }
      return <div data-testid="studio-canvas" />
    },
  }
})

vi.mock('../studio/components/TableWorkspacePanel', () => ({
  TableWorkspacePanel: () => null,
}))

async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 10) await act(() => vi.advanceTimersByTimeAsync(10))
}

async function openStudio(url = '/annota?project=1&page=1') {
  render(
    <TestQueryProvider>
      <LiveAnnouncer>
        <MemoryRouter initialEntries={[url]}>
          <AnnotationPage />
        </MemoryRouter>
      </LiveAnnouncer>
    </TestQueryProvider>,
  )
  await pass(100)
}

beforeEach(() => {
  setLocale('en')
  vi.useFakeTimers()
  vi.stubGlobal('BroadcastChannel', FakeChannel)
  window.innerWidth = 1600
  localStorage.clear()
  mockAddDefaultBlock.mockReset()
  mockFinishPolygon.mockReset()
  resetServer()
})

afterEach(async () => {
  cleanup()
  release()
  await pass(50)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('AnnotationPage consolidated docked Studio bar', () => {
  it('renders exactly one docked BlockGeometryControls in All, Canvas only, and Transcription only modes', async () => {
    await openStudio()

    // Nothing selected initially -> no docked bar.
    expect(screen.queryByTestId('studio-docked-bar')).toBeNull()

    // Select first rectangle block.
    act(() => {
      seen.canvas.onSelect('srv-1')
    })

    const docked = screen.getByTestId('studio-docked-bar')
    expect(screen.getAllByRole('group', { name: 'Block position and size' })).toHaveLength(1)
    expect(within(docked).getByRole('group', { name: 'Block position and size' })).toBeVisible()
    expect(within(docked).getByRole('spinbutton', { name: 'X' })).toBeInTheDocument()
    expect(within(docked).getByRole('button', { name: 'Split' })).toBeInTheDocument()

    // A single block can be duplicated from the docked bar.
    const before = seen.canvas.blocks.length
    fireEvent.click(within(docked).getByRole('button', { name: 'Duplicate' }))
    expect(seen.canvas.blocks).toHaveLength(before + 1)

    // Switch to Canvas only mode -> still exactly one docked bar.
    fireEvent.click(screen.getByRole('button', { name: 'Canvas only' }))
    expect(screen.getAllByRole('group', { name: 'Block position and size' })).toHaveLength(1)
    expect(screen.getByTestId('studio-docked-bar')).toBeVisible()

    // Switch to Transcription only mode -> still exactly one docked bar.
    fireEvent.click(screen.getByRole('button', { name: 'Transcription only' }))
    expect(screen.getAllByRole('group', { name: 'Block position and size' })).toHaveLength(1)
    expect(screen.getByTestId('studio-docked-bar')).toBeVisible()
  })

  it('switches the single docked bar to vertex mode when a polygon vertex is active and supports add/delete/undo', async () => {
    server.blocks[1] = [
      block(10, {
        label: 'Text',
        kind: 'polygon',
        points: [
          [100, 100],
          [300, 100],
          [300, 300],
          [100, 300],
        ],
      }),
    ]
    await openStudio()

    fireEvent.click(screen.getByRole('button', { name: /Select/i }))
    act(() => {
      seen.canvas.onSelect('srv-10')
    })
    expect(screen.getAllByRole('group', { name: 'Block position and size' })).toHaveLength(1)

    // Activate vertex 1 from StudioCanvas -> docked bar switches to vertex mode.
    act(() => {
      seen.canvas.onSelectVertex(1)
    })
    expect(screen.queryByRole('group', { name: 'Block position and size' })).toBeNull()
    const vertexGroups = screen.getAllByRole('group', { name: 'Active vertex coordinates' })
    expect(vertexGroups).toHaveLength(1)
    expect(vertexGroups[0]).toHaveTextContent('Vertex 2 / 4')
    expect(
      within(vertexGroups[0]).getByRole('spinbutton', { name: 'Vertex X' }),
    ).toBeInTheDocument()
    expect(
      within(vertexGroups[0]).getByRole('spinbutton', { name: 'Vertex Y' }),
    ).toBeInTheDocument()

    // Add point -> 5 vertices, active vertex moves to 3 / 5, polite announcement emitted.
    fireEvent.click(within(vertexGroups[0]).getByRole('button', { name: 'Add point' }))
    expect(screen.getByRole('group', { name: 'Active vertex coordinates' })).toHaveTextContent(
      'Vertex 3 / 5',
    )
    expect(document.querySelector('[data-live-announcer="polite"]')?.textContent).toContain('5')

    // Delete point -> back to 4 vertices.
    fireEvent.click(screen.getByRole('button', { name: 'Delete point' }))
    expect(screen.getByRole('group', { name: 'Active vertex coordinates' })).toHaveTextContent(
      'Vertex 3 / 4',
    )

    // Undo restores the 5-vertex state.
    fireEvent.click(screen.getByRole('button', { name: /Undo/i }))
    expect(seen.canvas.blocks[0].points).toHaveLength(5)
  })

  it('renders exactly one docked SelectionActionBar for 2+ selected blocks with zero content-bulk-bar duplicates', async () => {
    server.blocks[1] = [
      block(1, { label: 'Text', confirmed: false }),
      block(2, { label: 'Text', confirmed: false }),
    ]
    await openStudio()

    act(() => {
      seen.canvas.onSelect('srv-1')
    })
    act(() => {
      seen.canvas.onSelect('srv-2', { toggle: true })
    })

    expect(screen.getAllByTestId('selection-action-bar')).toHaveLength(1)
    expect(screen.queryByTestId('content-bulk-bar')).toBeNull()
    const docked = screen.getByTestId('studio-docked-bar')
    expect(within(docked).getByTestId('selection-action-bar')).toHaveTextContent('2 selected')

    // Group move works from the docked bar and announces politely.
    const xBefore = seen.canvas.blocks.map((b: { points: { x: number }[] }) => b.points[0].x)
    fireEvent.click(within(docked).getByRole('button', { name: /right/i }))
    const xAfter = seen.canvas.blocks.map((b: { points: { x: number }[] }) => b.points[0].x)
    expect(xAfter).toEqual(xBefore.map((x: number) => x + 8))
    expect(document.querySelector('[data-live-announcer="polite"]')?.textContent).toMatch(/moved/i)

    // Bulk confirm works and announces politely.
    fireEvent.click(within(docked).getByRole('button', { name: 'Confirm' }))
    expect(document.querySelector('[data-live-announcer="polite"]')?.textContent).toContain(
      'Confirmed 2 blocks',
    )

    // Switch modes -> still one bulk bar and zero duplicates.
    fireEvent.click(screen.getByRole('button', { name: 'Transcription only' }))
    expect(screen.getAllByTestId('selection-action-bar')).toHaveLength(1)
    expect(screen.queryByTestId('content-bulk-bar')).toBeNull()

    // Deselect hides the docked bar.
    fireEvent.click(within(docked).getByRole('button', { name: 'Deselect' }))
    expect(screen.queryByTestId('studio-docked-bar')).toBeNull()
  })

  it('wires New block and Finish polygon from StudioToolbar to StudioCanvas actions', async () => {
    await openStudio()

    const newBlockBtn = screen.getByRole('button', { name: 'New block' })
    fireEvent.click(newBlockBtn)
    expect(mockAddDefaultBlock).toHaveBeenCalledTimes(1)

    // Finish polygon appears only when polygon tool is active with >= 3 draft vertices.
    expect(screen.queryByRole('button', { name: 'Finish polygon' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Polygon/i }))
    act(() => {
      seen.canvas.onPolygonDraftChange(3)
    })

    const finishBtn = screen.getByRole('button', { name: 'Finish polygon' })
    fireEvent.click(finishBtn)
    expect(mockFinishPolygon).toHaveBeenCalledTimes(1)
  })
})
