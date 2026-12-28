import { describe, expect, it } from 'vitest'
import {
  clampDragDelta,
  clampPoints,
  clampViewport,
  cutGuideSegment,
  defaultCenterRectPoints,
  insertPolygonVertex,
  mergeBlocksGeometry,
  moveBlockPoints,
  movePolygonVertex,
  nudgePolygonVertex,
  nudgeResizeBlockPoints,
  pointInBlock,
  polygonEdgeMidpoints,
  removePolygonVertex,
  resizeBlockPoints,
  splitBlockGeometry,
  splitPolygonPoints,
  splitRectPoints,
  splitTextByRatio,
  translateBlocksPoints,
  unionBbox,
  wheelDeltaPixels,
  wheelZoomFactor,
} from './canvasGeometry'

describe('interactive geometry of the canvas', () => {
  it('always leaves an edge of the page visible during the pan', () => {
    expect(
      clampViewport({ x: -900, y: 500, k: 1 }, { w: 500, h: 400 }, { w: 800, h: 600 }),
    ).toEqual({ x: -744, y: 344, k: 1 })
  })

  it('prevents dragging a block outside the page', () => {
    expect(clampDragDelta({ x: 20, y: 30, w: 100, h: 80 }, -50, 600, { w: 400, h: 500 })).toEqual({
      x: -20,
      y: 390,
    })
  })

  it('limits the points the resize produces', () => {
    expect(
      clampPoints(
        [
          { x: -3, y: 10 },
          { x: 120, y: 90 },
        ],
        { w: 100, h: 80 },
      ),
    ).toEqual([
      { x: 0, y: 10 },
      { x: 100, y: 80 },
    ])
  })

  it('normalises the wheel delta to pixels for every deltaMode', () => {
    // Touchpad: fractional pixels, no conversion.
    expect(wheelDeltaPixels({ deltaX: -2.5, deltaY: 4, deltaMode: 0 }, 400)).toEqual({
      x: -2.5,
      y: 4,
    })
    // Firefox mouse: lines → ×16px.
    expect(wheelDeltaPixels({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 400)).toEqual({ x: 0, y: 48 })
    // Whole page → viewport height.
    expect(wheelDeltaPixels({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 400)).toEqual({ x: 0, y: 400 })
  })

  it('the wheel zoom is continuous with the pinch and moderate on the mouse notch', () => {
    // Pinch lento (pochi pixel): fattore prossimo a 1, gesto morbido.
    expect(wheelZoomFactor(2)).toBeGreaterThan(0.99)
    expect(wheelZoomFactor(-2)).toBeLessThan(1.01)
    // Mouse notch (100px): limited to ~±15%, never a violent jump.
    expect(wheelZoomFactor(-100)).toBeCloseTo(1.18)
    expect(wheelZoomFactor(100)).toBeCloseTo(0.85)
    // Monotonic: more delta (in both directions), more effect.
    expect(wheelZoomFactor(-40)).toBeGreaterThan(wheelZoomFactor(-10))
    expect(wheelZoomFactor(40)).toBeLessThan(wheelZoomFactor(10))
  })

  it('moves block points without leaving the page bounds', () => {
    const pts = [
      { x: 10, y: 15 },
      { x: 110, y: 75 },
    ]
    expect(moveBlockPoints(pts, -30, 500, { w: 200, h: 200 })).toEqual([
      { x: 0, y: 140 },
      { x: 100, y: 200 },
    ])
  })

  it('resizes rectangles and polygons proportionally within image bounds', () => {
    const rect = [
      { x: 10, y: 10 },
      { x: 60, y: 60 },
    ]
    expect(
      resizeBlockPoints(rect, 'rect', { x: 180, y: 180, w: 100, h: 100 }, { w: 200, h: 200 }),
    ).toEqual([
      { x: 180, y: 180 },
      { x: 200, y: 200 },
    ])

    const poly = [
      { x: 10, y: 10 },
      { x: 110, y: 10 },
      { x: 60, y: 110 },
    ]
    expect(nudgeResizeBlockPoints(poly, 'polygon', -50, -50, { w: 200, h: 200 })).toEqual([
      { x: 10, y: 10 },
      { x: 60, y: 10 },
      { x: 35, y: 60 },
    ])
  })

  it('creates a clamped default rectangle centered in the viewport', () => {
    const pts = defaultCenterRectPoints(
      { x: 0, y: 0, k: 1 },
      { w: 400, h: 300 },
      { w: 1000, h: 800 },
    )
    expect(pts).toEqual([
      { x: 100, y: 110 },
      { x: 300, y: 190 },
    ])
  })
})

describe('split and merge geometry helpers', () => {
  it('splits rectangles horizontally and vertically into two non-overlapping children', () => {
    const rect = [
      { x: 10, y: 20 },
      { x: 110, y: 120 },
    ]
    const horiz = splitRectPoints(rect, 'horizontal', 60)
    expect(horiz).toEqual([
      [
        { x: 10, y: 20 },
        { x: 110, y: 60 },
      ],
      [
        { x: 10, y: 60 },
        { x: 110, y: 120 },
      ],
    ])

    const vert = splitRectPoints(rect, 'vertical', 45)
    expect(vert).toEqual([
      [
        { x: 10, y: 20 },
        { x: 45, y: 120 },
      ],
      [
        { x: 45, y: 20 },
        { x: 110, y: 120 },
      ],
    ])
  })

  it('rejects rectangle splits that produce children smaller than MIN_SIZE or miss the block', () => {
    const rect = [
      { x: 10, y: 20 },
      { x: 110, y: 120 },
    ]
    expect(splitRectPoints(rect, 'horizontal', 22, 3)).toBeNull()
    expect(splitRectPoints(rect, 'horizontal', 118, 3)).toBeNull()
    expect(splitRectPoints(rect, 'horizontal', 5, 3)).toBeNull()
    expect(splitRectPoints(rect, 'vertical', 12, 3)).toBeNull()
    expect(splitRectPoints(rect, 'vertical', 200, 3)).toBeNull()
  })

  it('clips polygon blocks into two valid closed polygons along horizontal and vertical cuts', () => {
    const diamond = [
      { x: 50, y: 0 },
      { x: 100, y: 50 },
      { x: 50, y: 100 },
      { x: 0, y: 50 },
    ]
    const horiz = splitPolygonPoints(diamond, 'horizontal', 50, 3)
    expect(horiz).not.toBeNull()
    const [top, bottom] = horiz!
    expect(top.length).toBeGreaterThanOrEqual(3)
    expect(bottom.length).toBeGreaterThanOrEqual(3)
    expect(top.every((p) => p.y <= 50 + 1e-6)).toBe(true)
    expect(bottom.every((p) => p.y >= 50 - 1e-6)).toBe(true)

    const vert = splitPolygonPoints(diamond, 'vertical', 50, 3)
    expect(vert).not.toBeNull()
    expect(vert![0].every((p) => p.x <= 50 + 1e-6)).toBe(true)
    expect(vert![1].every((p) => p.x >= 50 - 1e-6)).toBe(true)

    // Cut outside or too close to apex is rejected
    expect(splitPolygonPoints(diamond, 'horizontal', 1, 3)).toBeNull()
    expect(splitPolygonPoints(diamond, 'horizontal', 120, 3)).toBeNull()
  })

  it('computes split ratio and splits multi-line text proportionally by line count', () => {
    const rect = [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
    ]
    const res = splitBlockGeometry('rect', rect, 'horizontal', 25)
    expect(res?.ratio).toBeCloseTo(0.25)

    expect(splitTextByRatio('L1\nL2\nL3\nL4', 0.25)).toEqual(['L1', 'L2\nL3\nL4'])
    expect(splitTextByRatio('L1\nL2\nL3\nL4', 0.5)).toEqual(['L1\nL2', 'L3\nL4'])
    expect(splitTextByRatio('Single line', 0.5)).toEqual(['Single line', ''])
    expect(splitTextByRatio('', 0.5)).toEqual(['', ''])
  })

  it('hit-tests blocks and clips cut guide segments to the hovered block', () => {
    const rectBlock = {
      kind: 'rect' as const,
      points: [
        { x: 10, y: 20 },
        { x: 110, y: 80 },
      ],
    }
    expect(pointInBlock({ x: 50, y: 50 }, rectBlock)).toBe(true)
    expect(pointInBlock({ x: 5, y: 50 }, rectBlock)).toBe(false)
    expect(cutGuideSegment(rectBlock, 'horizontal', 50)).toEqual([
      { x: 10, y: 50 },
      { x: 110, y: 50 },
    ])
    expect(cutGuideSegment(rectBlock, 'vertical', 60)).toEqual([
      { x: 60, y: 20 },
      { x: 60, y: 80 },
    ])
    expect(cutGuideSegment(rectBlock, 'horizontal', 100)).toBeNull()

    const polyBlock = {
      kind: 'polygon' as const,
      points: [
        { x: 50, y: 0 },
        { x: 100, y: 50 },
        { x: 50, y: 100 },
        { x: 0, y: 50 },
      ],
    }
    expect(pointInBlock({ x: 50, y: 50 }, polyBlock)).toBe(true)
    expect(pointInBlock({ x: 5, y: 5 }, polyBlock)).toBe(false)
    expect(cutGuideSegment(polyBlock, 'horizontal', 25)).toEqual([
      { x: 25, y: 25 },
      { x: 75, y: 25 },
    ])
  })

  it('computes the union bounding box when merging two or more blocks', () => {
    const b1 = {
      kind: 'rect' as const,
      points: [
        { x: 10, y: 20 },
        { x: 50, y: 40 },
      ],
    }
    const b2 = {
      kind: 'polygon' as const,
      points: [
        { x: 40, y: 35 },
        { x: 120, y: 35 },
        { x: 100, y: 90 },
      ],
    }
    expect(mergeBlocksGeometry([b1])).toBeNull()
    expect(mergeBlocksGeometry([b1, b2])).toEqual({
      kind: 'rect',
      points: [
        { x: 10, y: 20 },
        { x: 120, y: 90 },
      ],
    })
  })

  it('computes unionBbox and translates multiple blocks with a single union-clamped delta', () => {
    const b1 = {
      id: 'b1',
      points: [
        { x: 10, y: 20 },
        { x: 50, y: 40 },
      ],
    }
    const b2 = {
      id: 'b2',
      points: [
        { x: 80, y: 50 },
        { x: 110, y: 80 },
      ],
    }
    expect(unionBbox([b1, b2])).toEqual({ x: 10, y: 20, w: 100, h: 60 })

    // Image is 120x100: union right edge is 110 (max +dx = 10), bottom edge is 80 (max +dy = 20)
    const moved = translateBlocksPoints([b1, b2], 40, 35, { w: 120, h: 100 })
    expect(moved).not.toBeNull()
    expect(moved!.dx).toBe(10)
    expect(moved!.dy).toBe(20)
    // Both blocks shift by exact same (+10, +20), preserving relative spacing (30px gap on X)
    expect(moved!.pointsById.get('b1')).toEqual([
      { x: 20, y: 40 },
      { x: 60, y: 60 },
    ])
    expect(moved!.pointsById.get('b2')).toEqual([
      { x: 90, y: 70 },
      { x: 120, y: 100 },
    ])
  })
})

describe('polygon vertex editing helpers', () => {
  const image = { w: 200, h: 150 }
  const quad = [
    { x: 20, y: 20 },
    { x: 120, y: 20 },
    { x: 120, y: 100 },
    { x: 20, y: 100 },
  ]

  it('moves and nudges a single vertex clamped within image bounds', () => {
    expect(movePolygonVertex(quad, 1, { x: 250, y: -10 }, image)).toEqual([
      { x: 20, y: 20 },
      { x: 200, y: 0 },
      { x: 120, y: 100 },
      { x: 20, y: 100 },
    ])
    // Referentially unchanged when target equals current point or index is out of range.
    expect(movePolygonVertex(quad, 0, { x: 20, y: 20 }, image)).toBe(quad)
    expect(movePolygonVertex(quad, 9, { x: 50, y: 50 }, image)).toBe(quad)

    expect(nudgePolygonVertex(quad, 2, -15, 80, image)).toEqual([
      { x: 20, y: 20 },
      { x: 120, y: 20 },
      { x: 105, y: 150 },
      { x: 20, y: 100 },
    ])
  })

  it('inserts a vertex at an edge midpoint (including wrap-around edge) clamped to image bounds', () => {
    expect(insertPolygonVertex(quad, 0, image)).toEqual([
      { x: 20, y: 20 },
      { x: 70, y: 20 },
      { x: 120, y: 20 },
      { x: 120, y: 100 },
      { x: 20, y: 100 },
    ])
    // Closing edge (index 3 -> index 0) inserts at index 4.
    expect(insertPolygonVertex(quad, 3, image)).toEqual([
      { x: 20, y: 20 },
      { x: 120, y: 20 },
      { x: 120, y: 100 },
      { x: 20, y: 100 },
      { x: 20, y: 60 },
    ])
    // Explicit point is clamped to image bounds.
    expect(insertPolygonVertex(quad, 1, image, { x: 300, y: -5 })[2]).toEqual({ x: 200, y: 0 })
  })

  it('removes a vertex only when at least 4 vertices exist and computes edge midpoints', () => {
    const tri = removePolygonVertex(quad, 1)
    expect(tri).toEqual([
      { x: 20, y: 20 },
      { x: 120, y: 100 },
      { x: 20, y: 100 },
    ])
    // Cannot drop below 3 vertices.
    expect(removePolygonVertex(tri!, 0)).toBeNull()
    expect(removePolygonVertex(quad, -1)).toBeNull()

    expect(polygonEdgeMidpoints(quad)).toEqual([
      { x: 70, y: 20 },
      { x: 120, y: 60 },
      { x: 70, y: 100 },
      { x: 20, y: 60 },
    ])
    expect(polygonEdgeMidpoints(quad.slice(0, 2))).toEqual([])
  })
})
