import { describe, expect, it } from 'vitest'
import {
  clampDragDelta,
  clampPoints,
  clampViewport,
  defaultCenterRectPoints,
  moveBlockPoints,
  nudgeResizeBlockPoints,
  resizeBlockPoints,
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
