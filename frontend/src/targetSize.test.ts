import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MIN_HANDLE_HIT_PX } from './studio/components/BlockLayer'

// WCAG 2.2 SC 2.5.8 (Target Size — Minimum, Level AA) via W3C Technique C42:
// shared compact interactive primitives must enforce at least a 24x24 CSS px box.
const css = readFileSync('src/index.css', 'utf8')

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(
    new RegExp(`(?:^|\\n)\\s*(?:[^{}]*,\\s*)?${escaped}(?:\\s*,[^{}]*)?\\s*\\{([^}]*)\\}`),
  )
  if (!match) throw new Error(`CSS rule ${selector} not found in src/index.css`)
  return match[1]
}

function pxValue(body: string, prop: string): number {
  const match = body.match(new RegExp(`${prop}:\\s*(\\d+(?:\\.\\d+)?)px`))
  if (!match) throw new Error(`${prop} not found in rule body`)
  return Number(match[1])
}

describe('target size minimum (WCAG 2.2 SC 2.5.8 / C42)', () => {
  for (const selector of [
    '.btn-sm',
    '.menu-choice',
    '.section-link',
    '.top-link',
    '.btn-icon-sm',
    '.check-target',
    'input[type="checkbox"]',
    'input[type="radio"]',
  ]) {
    it(`${selector} enforces at least 24x24px with centered flex alignment`, () => {
      const body = ruleBody(selector)
      expect(pxValue(body, 'min-width')).toBeGreaterThanOrEqual(24)
      expect(pxValue(body, 'min-height')).toBeGreaterThanOrEqual(24)
      expect(body).toMatch(/display:\s*inline-flex/)
      expect(body).toMatch(/align-items:\s*center/)
      expect(body).toMatch(/justify-content:\s*center/)
    })
  }

  it('details > summary enforces at least 24px min-height with vertical flex centering', () => {
    const body = ruleBody('details > summary')
    expect(pxValue(body, 'min-height')).toBeGreaterThanOrEqual(24)
    expect(body).toMatch(/display:\s*(?:inline-)?flex/)
    expect(body).toMatch(/align-items:\s*center/)
  })

  it('BlockLayer polygon handle hit target enforces at least 24 CSS px', () => {
    expect(MIN_HANDLE_HIT_PX).toBeGreaterThanOrEqual(24)
  })
})
