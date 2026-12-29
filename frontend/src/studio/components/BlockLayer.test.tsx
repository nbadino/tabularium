// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react'
import type { Ref } from 'react'
import { useImperativeHandle } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { DisplayBlock } from '../types'

interface RecordedNode {
  type: string
  props: Record<string, unknown>
}

const recorded: RecordedNode[] = []
const transformerNodesCalls: unknown[][] = []
const groupPositions: Record<string, { x: number; y: number }> = {}

vi.mock('react-konva', () => {
  const makeLeaf =
    (type: string) =>
    ({ ref, ...props }: Record<string, unknown> & { ref?: Ref<unknown> }) => {
      recorded.push({ type, props })
      useImperativeHandle(ref, () => ({
        id: () => props.id,
        getClassName: () => type,
        x: () => (typeof props.x === 'number' ? props.x : 0),
        y: () => (typeof props.y === 'number' ? props.y : 0),
        position: (pos?: { x: number; y: number }) => {
          if (pos && typeof props.name === 'string') {
            groupPositions[props.name] = pos
          }
          return pos ?? { x: 0, y: 0 }
        },
        getLayer: () => ({ batchDraw: vi.fn() }),
      }))
      return null
    }

  const Group = ({ ref, ...props }: Record<string, unknown> & { ref?: Ref<unknown> }) => {
    recorded.push({ type: 'Group', props })
    useImperativeHandle(ref, () => ({
      position: (pos?: { x: number; y: number }) => {
        if (pos && typeof props.name === 'string') {
          groupPositions[props.name] = pos
        }
        return pos ?? { x: 0, y: 0 }
      },
    }))
    return <>{props.children as React.ReactNode}</>
  }

  const Transformer = ({ ref, ...props }: Record<string, unknown> & { ref?: Ref<unknown> }) => {
    recorded.push({ type: 'Transformer', props })
    useImperativeHandle(ref, () => ({
      nodes: (nodes: unknown[]) => {
        transformerNodesCalls.push(nodes)
      },
      getLayer: () => ({ batchDraw: vi.fn() }),
    }))
    return null
  }

  return {
    Arrow: makeLeaf('Arrow'),
    Circle: makeLeaf('Circle'),
    Group,
    Label: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    Line: makeLeaf('Line'),
    Rect: makeLeaf('Rect'),
    Tag: makeLeaf('Tag'),
    Text: makeLeaf('Text'),
    Transformer,
  }
})

import BlockLayer from './BlockLayer'

afterEach(() => {
  cleanup()
  recorded.length = 0
  transformerNodesCalls.length = 0
  for (const key of Object.keys(groupPositions)) delete groupPositions[key]
})

const rectBlock: DisplayBlock = {
  id: 'rect-1',
  serverId: 1,
  label: 'Text',
  kind: 'rect',
  points: [
    { x: 10, y: 20 },
    { x: 110, y: 80 },
  ],
  content: '',
  orderIdx: 0,
  confirmed: true,
}

const polyBlock: DisplayBlock = {
  id: 'poly-1',
  serverId: 2,
  label: 'Text',
  kind: 'polygon',
  points: [
    { x: 100, y: 100 },
    { x: 200, y: 100 },
    { x: 220, y: 200 },
    { x: 80, y: 200 },
  ],
  content: '',
  orderIdx: 1,
  confirmed: true,
}

const baseHandlers = () => ({
  colorFor: () => '#a3000e',
  onSelect: vi.fn(),
  onDragStart: vi.fn(),
  onDragMove: vi.fn(),
  onDragEnd: vi.fn(),
  onRectTransformEnd: vi.fn(),
  onLineTransformEnd: vi.fn(),
  onSelectVertex: vi.fn(),
  onMoveVertex: vi.fn(),
  onInsertVertex: vi.fn(),
  onDeleteVertex: vi.fn(),
})

describe('BlockLayer polygon vertex editing', () => {
  it('attaches Transformer for a selected rectangle and renders no polygon vertex handles', () => {
    render(
      <BlockLayer
        blocks={[rectBlock, polyBlock]}
        selectedId="rect-1"
        tool="select"
        viewportK={2}
        showFlow={false}
        imageNatural={{ w: 500, h: 400 }}
        {...baseHandlers()}
      />,
    )

    const lastNodes = transformerNodesCalls[transformerNodesCalls.length - 1]
    expect(lastNodes).toHaveLength(1)
    expect(
      recorded.filter((n) => String(n.props.name ?? '').startsWith('polygon-vertex-')),
    ).toHaveLength(0)
    expect(
      recorded.filter((n) => String(n.props.name ?? '').startsWith('polygon-midpoint-')),
    ).toHaveLength(0)
  })

  it('detaches Transformer for a selected polygon and renders zoom-scaled vertex and midpoint handles', () => {
    render(
      <BlockLayer
        blocks={[rectBlock, polyBlock]}
        selectedId="poly-1"
        tool="select"
        viewportK={2}
        showFlow={false}
        imageNatural={{ w: 500, h: 400 }}
        activeVertexIndex={1}
        {...baseHandlers()}
      />,
    )

    const lastNodes = transformerNodesCalls[transformerNodesCalls.length - 1]
    expect(lastNodes).toEqual([])

    const vertices = recorded.filter(
      (n) => n.type === 'Rect' && String(n.props.name ?? '').startsWith('polygon-vertex-'),
    )
    const midpoints = recorded.filter(
      (n) => n.type === 'Group' && String(n.props.name ?? '').startsWith('polygon-midpoint-'),
    )
    expect(vertices).toHaveLength(4)
    expect(midpoints).toHaveLength(4)

    // Inverse zoom scaling (viewportK = 2): inactive 12/2=6, active 14/2=7.
    expect(vertices[0].props.width).toBe(6)
    expect(vertices[0].props.fill).toBe('#ffffff')
    expect(vertices[1].props.width).toBe(7)
    expect(vertices[1].props.stroke).toBe('#ffffff')

    // First edge midpoint between (100,100) and (200,100) is (150,100).
    expect(midpoints[0].props.x).toBe(150)
    expect(midpoints[0].props.y).toBe(100)
  })

  it('clamps vertex drag to imageNatural, commits once on dragEnd, and wires insert/delete interactions', () => {
    const handlers = baseHandlers()
    render(
      <BlockLayer
        blocks={[polyBlock]}
        selectedId="poly-1"
        tool="select"
        viewportK={1}
        showFlow={false}
        imageNatural={{ w: 300, h: 250 }}
        {...handlers}
      />,
    )

    const vertex0 = recorded.find((n) => n.props.name === 'polygon-vertex-0')!
    const midpoint2 = recorded.find((n) => n.props.name === 'polygon-midpoint-2')!

    // Click midpoint inserts vertex on edge 2.
    ;(midpoint2.props.onClick as (e: { cancelBubble: boolean }) => void)({ cancelBubble: false })
    expect(handlers.onInsertVertex).toHaveBeenCalledWith('poly-1', 2)

    // Drag vertex 0 out of bounds: clamped to [0, 300] x [0, 250] and committed once on dragEnd.
    let pos = { x: -40, y: 999 }
    const fakeTarget = {
      x: () => pos.x,
      y: () => pos.y,
      position: (next: { x: number; y: number }) => {
        pos = next
      },
      getStage: () => ({ container: () => ({ style: { cursor: '' } }) }),
    }
    ;(vertex0.props.onDragStart as (e: unknown) => void)({
      cancelBubble: false,
      target: fakeTarget,
    })
    ;(vertex0.props.onDragMove as (e: unknown) => void)({ cancelBubble: false, target: fakeTarget })
    expect(handlers.onMoveVertex).not.toHaveBeenCalled()
    ;(vertex0.props.onDragEnd as (e: unknown) => void)({ cancelBubble: false, target: fakeTarget })
    expect(handlers.onMoveVertex).toHaveBeenCalledTimes(1)
    expect(handlers.onMoveVertex).toHaveBeenCalledWith('poly-1', 0, { x: 0, y: 250 })

    // Double-click and right-click request vertex deletion.
    ;(vertex0.props.onDblClick as (e: { cancelBubble: boolean }) => void)({ cancelBubble: false })
    expect(handlers.onDeleteVertex).toHaveBeenCalledWith('poly-1', 0)

    const preventDefault = vi.fn()
    ;(
      vertex0.props.onContextMenu as (e: {
        cancelBubble: boolean
        evt: { preventDefault: () => void }
      }) => void
    )({ cancelBubble: false, evt: { preventDefault } })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(handlers.onDeleteVertex).toHaveBeenCalledTimes(2)
  })

  it('keeps vertex handles synchronized while dragging the polygon interior', () => {
    const handlers = baseHandlers()
    render(
      <BlockLayer
        blocks={[polyBlock]}
        selectedId="poly-1"
        tool="select"
        viewportK={1}
        showFlow={false}
        imageNatural={{ w: 500, h: 400 }}
        {...handlers}
      />,
    )

    const polyLine = recorded.find((n) => n.type === 'Line' && n.props.id === 'poly-1')!
    const fakeLineTarget = {
      x: () => 25,
      y: () => -15,
      opacity: vi.fn(),
      getStage: () => ({ container: () => ({ style: { cursor: '' } }) }),
    }
    ;(polyLine.props.onDragMove as (e: unknown) => void)({ target: fakeLineTarget })
    expect(groupPositions['polygon-vertex-handles']).toEqual({ x: 25, y: -15 })
    ;(polyLine.props.onDragEnd as (e: unknown) => void)({ target: fakeLineTarget })
    expect(groupPositions['polygon-vertex-handles']).toEqual({ x: 0, y: 0 })
  })

  it('exposes at least 24x24 CSS px hit targets for polygon vertices and edge midpoints across zoom levels', () => {
    for (const viewportK of [0.5, 1, 2]) {
      recorded.length = 0
      const { unmount } = render(
        <BlockLayer
          blocks={[polyBlock]}
          selectedId="poly-1"
          tool="select"
          viewportK={viewportK}
          showFlow={false}
          imageNatural={{ w: 500, h: 400 }}
          activeVertexIndex={1}
          {...baseHandlers()}
        />,
      )

      const minSceneHit = 24 / viewportK

      // Midpoint hit circles have radius >= 12 / viewportK (diameter >= 24 CSS px)
      const midpointHits = recorded.filter(
        (n) => n.type === 'Circle' && String(n.props.name ?? '').startsWith('midpoint-hit-'),
      )
      expect(midpointHits).toHaveLength(4)
      for (const hit of midpointHits) {
        expect(Number(hit.props.radius) * 2).toBeGreaterThanOrEqual(minSceneHit)
        expect(hit.props.fill).toBe('transparent')
      }

      // Vertex hitFunc draws a centered >= 24 / viewportK square while visual Rect stays 12px/14px
      const vertices = recorded.filter(
        (n) => n.type === 'Rect' && String(n.props.name ?? '').startsWith('polygon-vertex-'),
      )
      expect(vertices).toHaveLength(4)
      for (const v of vertices) {
        const hitFunc = v.props.hitFunc as (
          ctx: {
            beginPath: () => void
            rect: (x: number, y: number, w: number, h: number) => void
            closePath: () => void
            fillStrokeShape: (shape: unknown) => void
          },
          shape: unknown,
        ) => void
        expect(typeof hitFunc).toBe('function')
        const rectSpy = vi.fn()
        const fakeCtx = {
          beginPath: vi.fn(),
          rect: rectSpy,
          closePath: vi.fn(),
          fillStrokeShape: vi.fn(),
        }
        hitFunc(fakeCtx, {})
        expect(rectSpy).toHaveBeenCalledTimes(1)
        const [, , w, h] = rectSpy.mock.calls[0] as [number, number, number, number]
        expect(w).toBeGreaterThanOrEqual(minSceneHit)
        expect(h).toBeGreaterThanOrEqual(minSceneHit)
      }

      unmount()
    }
  })
})
