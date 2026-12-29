// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { useViewport } from './useViewport'

let mockWidth = 800
let mockHeight = 600

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => mockWidth,
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => mockHeight,
  })
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

afterEach(() => {
  cleanup()
  mockWidth = 800
  mockHeight = 600
})

function mountViewport(imageNatural = { w: 1000, h: 1200 }, resetKey = 'page-1') {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const hook = renderHook(
    ({ img, key }) => {
      const vp = useViewport(img, key)
      // Attach ref before effects run on first render
      ;(vp.containerRef as { current: HTMLDivElement | null }).current = host
      return vp
    },
    { initialProps: { img: imageNatural, key: resetKey } },
  )
  return { ...hook, host }
}

describe('useViewport block focus helpers', () => {
  it('centerOnBox centers the box midpoint while keeping the current zoom scale', () => {
    const { result, host } = mountViewport({ w: 1000, h: 1200 })
    act(() => {
      result.current.zoomTo100()
    })
    expect(result.current.viewport.k).toBe(1)

    act(() => {
      result.current.centerOnBox({ x: 400, y: 500, w: 200, h: 100 })
    })

    // Box center is (500, 550); container center is (400, 300) at k=1 => x=-100, y=-250
    expect(result.current.viewport.k).toBe(1)
    expect(result.current.viewport.x).toBeCloseTo(-100, 4)
    expect(result.current.viewport.y).toBeCloseTo(-250, 4)
    host.remove()
  })

  it('centerOnBox clamps edge-aligned blocks using clampViewport', () => {
    const { result, host } = mountViewport({ w: 1000, h: 1000 })
    act(() => {
      result.current.zoomTo100()
      result.current.zoomBy(2)
    })
    expect(result.current.viewport.k).toBe(2)

    // Block at the top-left corner (0, 0, 20, 20): center is (10, 10)
    // Raw target: x = 400 - 20 = 380, y = 300 - 20 = 280.
    // Both are well within clampViewport's [56 - 2000, 800 - 56] = [-1944, 744] and [-1744, 544].
    act(() => {
      result.current.centerOnBox({ x: 0, y: 0, w: 20, h: 20 })
    })
    expect(result.current.viewport.k).toBe(2)
    expect(result.current.viewport.x).toBeCloseTo(380, 4)
    expect(result.current.viewport.y).toBeCloseTo(280, 4)

    // Out-of-bounds box far past the right/bottom edge gets clamped so >= 56px of page stays visible
    act(() => {
      result.current.centerOnBox({ x: 2500, y: 2500, w: 100, h: 100 })
    })
    expect(result.current.viewport.x).toBe(56 - 2000)
    expect(result.current.viewport.y).toBe(56 - 2000)
    host.remove()
  })

  it('fitBox zooms to fit the box with comfortable padding and centers it', () => {
    const { result, host } = mountViewport({ w: 1000, h: 1000 })

    act(() => {
      result.current.fitBox({ x: 300, y: 400, w: 200, h: 100 }, 50)
    })

    // Available area: (800 - 100) x (600 - 100) = 700 x 500
    // Scale = min(700/200, 500/100) = min(3.5, 5) = 3.5
    // Center of box = (400, 450) => x = 400 - 400*3.5 = -1000, y = 300 - 450*3.5 = -1275
    expect(result.current.viewport.k).toBeCloseTo(3.5, 4)
    expect(result.current.viewport.x).toBeCloseTo(-1000, 4)
    expect(result.current.viewport.y).toBeCloseTo(-1275, 4)
    host.remove()
  })

  it('centerOnBox and fitBox are safe no-ops when containerSize or imageNatural is zero', () => {
    mockWidth = 0
    mockHeight = 0
    const { result, host } = mountViewport({ w: 1000, h: 1000 })
    const initial = { ...result.current.viewport }

    act(() => {
      result.current.centerOnBox({ x: 100, y: 100, w: 200, h: 100 })
      result.current.fitBox({ x: 100, y: 100, w: 200, h: 100 })
    })
    expect(result.current.viewport).toEqual(initial)
    host.remove()

    mockWidth = 800
    mockHeight = 600
    const zeroImg = mountViewport({ w: 0, h: 0 }, 'page-empty')
    const initialZero = { ...zeroImg.result.current.viewport }
    act(() => {
      zeroImg.result.current.centerOnBox({ x: 100, y: 100, w: 200, h: 100 })
      zeroImg.result.current.fitBox({ x: 100, y: 100, w: 200, h: 100 })
    })
    expect(zeroImg.result.current.viewport).toEqual(initialZero)
    zeroImg.host.remove()
  })
})
