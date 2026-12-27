import { describe, expect, it } from 'vitest'
import { scaleRatio, toPage } from './coords'

describe('coordinate workspace', () => {
  it('computes preview ratio and converts display coordinates back to page pixels', () => {
    const ratio = scaleRatio({ w: 800, h: 1200 }, { w: 2000, h: 3000 })
    expect(ratio).toBe(0.4)
    expect(scaleRatio({ w: 800, h: 1200 }, { w: 0, h: 3000 })).toBe(1)
    const pt = toPage({ x: 166.8, y: 368.4 }, ratio)
    expect(pt.x).toBeCloseTo(417)
    expect(pt.y).toBeCloseTo(921)
  })
})
