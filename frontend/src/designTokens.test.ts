import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const INDEX_CSS_PATH = 'src/index.css'
const SELF_FILE = 'designTokens.test.ts'

function walkSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(fullPath))
    } else if (/\.(ts|tsx|css)$/.test(entry.name) && entry.name !== SELF_FILE) {
      results.push(fullPath)
    }
  }
  return results
}

function collectDefinedColorTokens(css: string): Set<string> {
  const defined = new Set<string>()
  const pattern = /(--color-[a-z0-9-]+)\s*:/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(css)) !== null) {
    defined.add(match[1])
  }
  return defined
}

describe('design tokens and typography floor', () => {
  const indexCss = readFileSync(INDEX_CSS_PATH, 'utf8')
  const definedColorTokens = collectDefinedColorTokens(indexCss)
  const sourceFiles = walkSourceFiles('src')

  it('defines every var(--color-*) referenced in frontend/src', () => {
    const missing: string[] = []
    const varPattern = /var\((--color-[a-z0-9-]+)\)/g

    for (const file of sourceFiles) {
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        let match: RegExpExecArray | null
        varPattern.lastIndex = 0
        while ((match = varPattern.exec(lines[i])) !== null) {
          if (!definedColorTokens.has(match[1])) {
            missing.push(`${file}:${i + 1} references undefined ${match[1]}`)
          }
        }
      }
    }

    expect(missing).toEqual([])
  })

  it('enforces the 11px minimum typography floor on arbitrary text-[...px] classes', () => {
    const violations: string[] = []
    const textSizePattern = /\btext-\[(\d+(?:\.\d+)?)px\]/g

    for (const file of sourceFiles) {
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        let match: RegExpExecArray | null
        textSizePattern.lastIndex = 0
        while ((match = textSizePattern.exec(lines[i])) !== null) {
          const px = parseFloat(match[1])
          if (px < 11) {
            violations.push(`${file}:${i + 1} uses ${match[0]} (< 11px floor)`)
          }
        }
      }
    }

    expect(violations).toEqual([])
  })
})
