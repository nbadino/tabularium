// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const srcDir = resolve(__dirname, '..')
const readSrc = (rel: string) => readFileSync(resolve(srcDir, rel), 'utf8')

describe('WCAG 2.2 SC 2.4.11 sticky scroll-padding invariants', () => {
  it('defines shared scroll-padding tokens, html offset, sticky utilities, and compact reset in index.css', () => {
    const css = readSrc('index.css')
    expect(css).toMatch(/--sticky-header-h:\s*\d+px;/)
    expect(css).toMatch(/--sticky-thead-h:\s*\d+px;/)
    expect(css).toMatch(/--sticky-bar-h:\s*\d+px;/)
    expect(css).toMatch(/--focus-clearance:\s*\d+px;/)

    expect(css).toMatch(
      /html\s*\{[^}]*scroll-padding-top:\s*calc\(var\(--sticky-header-h,\s*\d+px\)\s*\+\s*var\(--focus-clearance,\s*\d+px\)\);/s,
    )
    expect(css).toMatch(
      /@media\s*\(max-width:\s*640px\),\s*\(max-height:\s*480px\)\s*\{[^}]*html\s*\{[^}]*scroll-padding-top:\s*0;/s,
    )
    expect(css).toMatch(/\.scroll-pad-sticky-thead\s*\{[^}]*scroll-padding-top:/s)
    expect(css).toMatch(/\.scroll-pad-sticky-bar\s*\{[^}]*scroll-padding-top:/s)
    expect(css).toMatch(/:has\(>\s*\.dtable\)\s*\{[^}]*scroll-padding-top:/s)
  })

  it('wires sticky scroll-padding utilities and header-height offsets across all sticky views', () => {
    expect(readSrc('pages/TableSeriesPage.tsx')).toMatch(/<DataTable[\s\S]*?\bstickyHeader\b/)
    expect(readSrc('app/XmlImportDialog.tsx')).toContain('scroll-pad-sticky-thead')
    expect(readSrc('studio/components/LiveStream.tsx')).toContain('scroll-pad-sticky-thead')
    expect(readSrc('pages/AnnotationPage.tsx')).toContain('scroll-pad-sticky-bar')

    const searchSrc = readSrc('pages/SearchPage.tsx')
    expect(searchSrc).not.toMatch(/\bsticky\s+top-14\b/)
    expect(searchSrc).toContain(
      'lg:sticky lg:top-[calc(var(--sticky-header-h,52px)+var(--focus-clearance,12px))]',
    )

    const recognizeSrc = readSrc('pages/RecognizePage.tsx')
    expect(recognizeSrc).not.toMatch(/\bxl:sticky\s+xl:top-0\b/)
    expect(recognizeSrc).toContain(
      'xl:sticky xl:top-[calc(var(--sticky-header-h,52px)+var(--focus-clearance,12px))]',
    )
  })
})
