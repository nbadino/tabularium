// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../../i18n'
import type { TransformEngine, TransformState } from '../../lib/types'
import { defaultCorners, defaultMeshGrid, type MeshGrid, type NormPt } from '../usePageTransform'
import TransformDrawer, { type TransformDrawerProps } from './TransformDrawer'

beforeEach(() => {
  setLocale('en')
})

afterEach(cleanup)

const MOCK_STATE: TransformState = {
  page_id: 1,
  active: null,
  candidate: null,
  original_preview_url: '/api/pages/1/original',
  active_preview_url: null,
  candidate_preview_url: null,
  engines: {
    deskew: { available: true },
    monkeyocr: { available: true },
    perspective: { available: true },
    mesh: { available: true },
  },
}

function StatefulDrawer({
  initialEngine,
  initialCorners = defaultCorners(),
  initialMesh = defaultMeshGrid(),
  onCornersSpy,
  onMeshSpy,
}: {
  initialEngine: TransformEngine
  initialCorners?: NormPt[]
  initialMesh?: MeshGrid
  onCornersSpy?: (next: NormPt[]) => void
  onMeshSpy?: (next: MeshGrid) => void
}) {
  const [engine, setEngine] = useState<TransformEngine>(initialEngine)
  const [corners, setCorners] = useState<NormPt[]>(initialCorners)
  const [meshGrid, setMeshGrid] = useState<MeshGrid>(initialMesh)

  return (
    <TransformDrawer
      pageLabel="p. 1"
      state={MOCK_STATE}
      engine={engine}
      onEngine={setEngine}
      corners={corners}
      onCorners={(next) => {
        setCorners(next)
        onCornersSpy?.(next)
      }}
      meshGrid={meshGrid}
      onMeshGrid={(next) => {
        setMeshGrid(next)
        onMeshSpy?.(next)
      }}
      onResetPoints={() => {
        setCorners(defaultCorners())
        setMeshGrid(defaultMeshGrid())
      }}
      busy={null}
      error={null}
      onDismissError={vi.fn()}
      previewRev={1}
      onGenerate={vi.fn()}
      onAccept={vi.fn()}
      onReject={vi.fn()}
      onRotate={vi.fn()}
      onReset={vi.fn()}
      onClose={vi.fn()}
    />
  )
}

describe('TransformDrawer accessible handles and point geometry controls', () => {
  it('renders perspective corner handles as 24px focusable buttons with accessible names and keyboard stepping', () => {
    const onCornersSpy = vi.fn()
    render(<StatefulDrawer initialEngine="perspective" onCornersSpy={onCornersSpy} />)

    const tl = screen.getByTestId('corner-handle-TL')
    expect(tl.tagName).toBe('BUTTON')
    expect(tl).toHaveAttribute('type', 'button')
    expect(tl).toHaveAttribute('aria-label', 'Top-left corner (TL), X 5%, Y 5%')
    expect(tl.className).toContain('min-h-[24px]')
    expect(tl.className).toContain('min-w-[24px]')
    expect(tl.className).toContain('focus-visible:outline')

    // Fine step (+1%) on ArrowRight
    fireEvent.keyDown(tl, { key: 'ArrowRight' })
    expect(onCornersSpy).toHaveBeenLastCalledWith([
      [expect.closeTo(0.06, 5), expect.closeTo(0.05, 5)],
      [0.95, 0.05],
      [0.95, 0.95],
      [0.05, 0.95],
    ])
    expect(screen.getByRole('status')).toHaveTextContent('Top-left corner (TL) moved to X 6%, Y 5%')

    // Coarse step (+5%) on Shift+ArrowDown
    fireEvent.keyDown(tl, { key: 'ArrowDown', shiftKey: true })
    expect(onCornersSpy).toHaveBeenLastCalledWith([
      [expect.closeTo(0.06, 5), expect.closeTo(0.1, 5)],
      [0.95, 0.05],
      [0.95, 0.95],
      [0.05, 0.95],
    ])
    expect(screen.getByRole('status')).toHaveTextContent(
      'Top-left corner (TL) moved to X 6%, Y 10%',
    )
  })

  it('renders mesh vertices as 24px focusable buttons and clamps keyboard movement with MESH_MARGIN', () => {
    const onMeshSpy = vi.fn()
    // Center vertex (1,1) starts at [0.5, 0.5]; right neighbor (1,2) is at x=1.0, bottom neighbor (2,1) is at y=1.0
    const tightMesh: MeshGrid = [
      [
        [0, 0],
        [0.5, 0],
        [1, 0],
      ],
      [
        [0, 0.5],
        [0.96, 0.5],
        [1, 0.5],
      ],
      [
        [0, 1],
        [0.5, 1],
        [1, 1],
      ],
    ]
    render(<StatefulDrawer initialEngine="mesh" initialMesh={tightMesh} onMeshSpy={onMeshSpy} />)

    const center = screen.getByTestId('mesh-handle-1-1')
    expect(center.tagName).toBe('BUTTON')
    expect(center).toHaveAttribute('type', 'button')
    expect(center).toHaveAttribute('aria-label', 'Mesh vertex row 2, column 2, X 96%, Y 50%')
    expect(center.className).toContain('min-h-[24px]')
    expect(center.className).toContain('min-w-[24px]')
    expect(center.className).toContain('focus-visible:outline')

    // Shift+ArrowRight (+0.05) from 0.96 would be 1.01, must clamp to 1.0 - MESH_MARGIN (0.98)
    fireEvent.keyDown(center, { key: 'ArrowRight', shiftKey: true })
    const latestGrid = onMeshSpy.mock.calls[onMeshSpy.mock.calls.length - 1][0] as MeshGrid
    expect(latestGrid[1][1][0]).toBeCloseTo(0.98, 5)
    expect(latestGrid[1][1][1]).toBeCloseTo(0.5, 5)
    expect(screen.getByRole('status')).toHaveTextContent(
      'Mesh vertex row 2, column 2 moved to X 98%, Y 50%',
    )
  })

  it('supports single-pointer point selection, directional nudges, and numeric X/Y inputs without dragging', async () => {
    const onCornersSpy = vi.fn()
    render(<StatefulDrawer initialEngine="perspective" onCornersSpy={onCornersSpy} />)

    const selector = screen.getByRole('combobox', { name: 'Point' })
    expect(selector).toHaveAttribute('data-size', 'compact')
    fireEvent.click(selector)
    const pointListbox = await screen.findByRole('listbox', { name: 'Point' })
    fireEvent.click(
      pointListbox.querySelector<HTMLButtonElement>('[role="option"][data-value="corner-1"]')!,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Move point left' }))
    expect(onCornersSpy).toHaveBeenLastCalledWith([
      [0.05, 0.05],
      [expect.closeTo(0.94, 5), expect.closeTo(0.05, 5)],
      [0.95, 0.95],
      [0.05, 0.95],
    ])
    expect(screen.getByRole('status')).toHaveTextContent(
      'Top-right corner (TR) moved to X 94%, Y 5%',
    )

    const yInput = screen.getByRole('spinbutton', { name: 'Y (%)' })
    fireEvent.focus(yInput)
    fireEvent.change(yInput, { target: { value: '12' } })
    fireEvent.keyDown(yInput, { key: 'Enter' })
    expect(onCornersSpy).toHaveBeenLastCalledWith([
      [0.05, 0.05],
      [expect.closeTo(0.94, 5), expect.closeTo(0.12, 5)],
      [0.95, 0.95],
      [0.05, 0.95],
    ])
    expect(screen.getByRole('status')).toHaveTextContent(
      'Top-right corner (TR) moved to X 94%, Y 12%',
    )
  })

  it('preserves pointer drag behavior on perspective handles', () => {
    const onCornersSpy = vi.fn()
    render(<StatefulDrawer initialEngine="perspective" onCornersSpy={onCornersSpy} />)

    const tl = screen.getByTestId('corner-handle-TL')
    const frame = tl.parentElement?.parentElement as HTMLElement
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    fireEvent.pointerDown(tl, { pointerId: 1, clientX: 10, clientY: 5 })
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: 50, clientY: 25 })
    fireEvent.pointerUp(frame, { pointerId: 1 })

    expect(onCornersSpy).toHaveBeenLastCalledWith([
      [expect.closeTo(0.25, 5), expect.closeTo(0.25, 5)],
      [0.95, 0.05],
      [0.95, 0.95],
      [0.05, 0.95],
    ])
  })
})

function baseProps(over: Partial<TransformDrawerProps> = {}): TransformDrawerProps {
  return {
    pageLabel: 'p01.jpg',
    state: null,
    engine: 'deskew',
    onEngine: vi.fn(),
    corners: [],
    onCorners: vi.fn(),
    meshGrid: [],
    onMeshGrid: vi.fn(),
    onResetPoints: vi.fn(),
    busy: null,
    error: null,
    onDismissError: vi.fn(),
    previewRev: 1,
    onGenerate: vi.fn(),
    onAccept: vi.fn(),
    onReject: vi.fn(),
    onRotate: vi.fn(),
    onReset: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
}

describe('TransformDrawer', () => {
  it('moves focus inside, traps Tab, marks background inert, and restores trigger focus on Escape', () => {
    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <main>
            <button type="button" onClick={() => setOpen(true)}>
              Preprocess
            </button>
          </main>
          {open && <TransformDrawer {...baseProps({ onClose: () => setOpen(false) })} />}
        </>
      )
    }

    const { container } = render(<Host />)
    const trigger = screen.getByRole('button', { name: 'Preprocess' })
    trigger.focus()
    fireEvent.click(trigger)

    const drawer = screen.getByRole('dialog', {
      name: 'Page rectification — proposal and comparison',
    })
    expect(drawer).toHaveAttribute('aria-modal', 'true')
    expect(container).toHaveAttribute('inert')

    // Focus moves to the first content control, skipping the header close button.
    const closeBtn = within(drawer).getByRole('button', { name: 'Close' })
    expect(drawer.contains(document.activeElement)).toBe(true)
    expect(closeBtn).not.toHaveFocus()

    // Shift+Tab from the first focusable control (close button) wraps to the last enabled button.
    closeBtn.focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(drawer.contains(document.activeElement)).toBe(true)
    expect(closeBtn).not.toHaveFocus()

    // Escape closes the drawer, clears inert, and returns focus to trigger.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(container).not.toHaveAttribute('inert')
    expect(trigger).toHaveFocus()
  })

  it('preserves busy-state Escape guard and keeps focus inside when all controls are disabled', () => {
    const onClose = vi.fn()
    const { container } = render(
      <>
        <main>
          <button type="button">Background</button>
        </main>
        <TransformDrawer {...baseProps({ busy: 'loading', onClose })} />
      </>,
    )

    const drawer = screen.getByRole('dialog', {
      name: 'Page rectification — proposal and comparison',
    })
    expect(container).toHaveAttribute('inert')
    expect(drawer).toHaveFocus()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(
      screen.getByRole('dialog', { name: 'Page rectification — proposal and comparison' }),
    ).toBeInTheDocument()
  })
})
