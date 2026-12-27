import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// WCAG 2.2 SC 1.4.3 (4.5:1 normal text) & SC 1.4.11 (3:1 UI component boundaries).
const css = readFileSync('src/index.css', 'utf8')

function parseColorTokens(source: string): Map<string, string> {
  const tokens = new Map<string, string>()
  const regex = /--(color-[\w-]+):\s*([^;]+);/g
  for (let match = regex.exec(source); match !== null; match = regex.exec(source)) {
    tokens.set(match[1], match[2].trim())
  }
  return tokens
}

const rawTokens = parseColorTokens(css)

function resolveToken(name: string, seen = new Set<string>()): string {
  const key = name.startsWith('--') ? name.slice(2) : name
  if (seen.has(key)) throw new Error(`cyclic token reference: --${key}`)
  seen.add(key)
  const raw = rawTokens.get(key)
  if (!raw) throw new Error(`token --${key} not found in src/index.css`)
  const hex = raw.match(/^#[0-9a-fA-F]{6}$/)
  if (hex) return hex[0]
  const alias = raw.match(/^var\(--([\w-]+)\)$/)
  if (alias) return resolveToken(alias[1], seen)
  throw new Error(`token --${key} has unsupported value: ${raw}`)
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

function contrastRatio(fgToken: string, bgToken: string): number {
  const a = luminance(resolveToken(fgToken))
  const b = luminance(resolveToken(bgToken))
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

function walkSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...walkSourceFiles(full))
    } else if (/\.(ts|tsx|css)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

const INK_TOKENS = [
  'color-ink',
  'color-ink-2',
  'color-ink-3',
  'color-sig-text',
  'color-warn',
  'color-ok',
  'color-danger',
  'color-muted',
] as const

const SURFACE_TOKENS = [
  'color-sheet',
  'color-fill',
  'color-fill-2',
  'color-sig-wash',
  'color-warn-wash',
  'color-ok-wash',
  'color-table',
  'color-panel',
  'color-sheet-dim',
] as const

describe('palette text-surface contrast matrix (WCAG 2.2 SC 1.4.3)', () => {
  for (const ink of INK_TOKENS) {
    for (const surface of SURFACE_TOKENS) {
      it(`--${ink} on --${surface} achieves >= 4.5:1`, () => {
        expect(contrastRatio(ink, surface)).toBeGreaterThanOrEqual(4.5)
      })
    }
  }
})

describe('control and track borders (WCAG 2.2 SC 1.4.11)', () => {
  it('.fld border is visible at rest (>= 3:1 across all surfaces)', () => {
    const block = css.match(/\.fld \{([^}]*)\}/)
    const border = block?.[1].match(/border:\s*1px solid var\(--([\w-]+)\)/)?.[1]
    expect(border).toBeTruthy()
    for (const surface of SURFACE_TOKENS) {
      expect(contrastRatio(border!, surface)).toBeGreaterThanOrEqual(3)
    }
  })

  it('.btn default border is visible at rest (>= 3:1 across all surfaces)', () => {
    const block = css.match(/\.btn \{([^}]*)\}/)
    const border = block?.[1].match(/border:\s*1px solid var\(--([\w-]+)\)/)?.[1]
    expect(border).toBeTruthy()
    for (const surface of SURFACE_TOKENS) {
      expect(contrastRatio(border!, surface)).toBeGreaterThanOrEqual(3)
    }
  })

  it('Progress track border in ui.tsx is >= 3:1 on white', () => {
    const uiSrc = readFileSync('src/app/ui.tsx', 'utf8')
    const progressBlock = uiSrc.match(
      /export function Progress\([\s\S]*?return \([\s\S]*?\n {2}\)\n\}/,
    )?.[0]
    expect(progressBlock).toBeTruthy()
    const border = progressBlock?.match(/border-\[color:var\(--([\w-]+)\)\]/)?.[1]
    expect(border).toBeTruthy()
    expect(contrastRatio(border!, 'color-sheet')).toBeGreaterThanOrEqual(3)
  })

  it('Bar track border in ZipImportDialog.tsx is >= 3:1 on white', () => {
    const zipSrc = readFileSync('src/app/ZipImportDialog.tsx', 'utf8')
    const barBlock = zipSrc.match(/export function Bar\([\s\S]*?\n\}/)?.[0]
    expect(barBlock).toBeTruthy()
    const border = barBlock?.match(/border-\[color:var\(--([\w-]+)\)\]/)?.[1]
    expect(border).toBeTruthy()
    expect(contrastRatio(border!, 'color-sheet')).toBeGreaterThanOrEqual(3)
  })

  it('unselected option card border in DestinationPicker.tsx is >= 3:1 on white', () => {
    const pickerSrc = readFileSync('src/app/models/DestinationPicker.tsx', 'utf8')
    const match = pickerSrc.match(
      /isSelected\s*\?[^\n]*\n\s*:\s*'border-\[color:var\(--([\w-]+)\)\]/,
    )
    const border = match?.[1]
    expect(border).toBeTruthy()
    expect(contrastRatio(border!, 'color-sheet')).toBeGreaterThanOrEqual(3)
  })
})

describe('CSS color token integrity', () => {
  it('has zero undefined var(--color-*) references across frontend/src', () => {
    const undefinedRefs: string[] = []
    for (const file of walkSourceFiles('src')) {
      const content = readFileSync(file, 'utf8')
      const regex = /var\(--(color-[\w-]+)\)/g
      for (let match = regex.exec(content); match !== null; match = regex.exec(content)) {
        const tokenName = match[1]
        if (!rawTokens.has(tokenName)) {
          undefinedRefs.push(`${file}: --${tokenName}`)
        }
      }
    }
    expect(undefinedRefs).toEqual([])
  })
})

describe('btn-active', () => {
  it('uses --color-ink with white text at WCAG AAA contrast and preserves the focus-visible ring', () => {
    const block = css.match(/\.btn-active \{([^}]*)\}/)?.[1]
    expect(block).toBeTruthy()
    expect(block).toMatch(/background:\s*var\(--color-ink\)/)
    expect(block).toMatch(/color:\s*#ffffff/)
    const [ink, white] = [luminance(resolveToken('color-ink')), luminance('#ffffff')]
    expect((Math.max(ink, white) + 0.05) / (Math.min(ink, white) + 0.05)).toBeGreaterThanOrEqual(7)
    expect(css).toMatch(
      /:focus-visible \{[^}]*outline:\s*2px solid var\(--color-sig\)[^}]*box-shadow:\s*0 0 0 1px var\(--color-sheet\)/,
    )
  })
})
