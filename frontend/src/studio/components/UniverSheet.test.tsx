// @vitest-environment jsdom
/**
 * UniverSheet keeps the document viewport meta tag zoomable (WCAG 2.2 SC 1.4.4)
 * and confines touch gestures to the `.sheet-host` element via `touch-action: none`.
 */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import UniverSheet from './UniverSheet'

vi.mock('@univerjs/presets', () => ({
  createUniver: vi.fn(() => {
    throw new Error('headless test stub')
  }),
  LocaleType: { EN_US: 'enUS', IT_IT: 'itIT', FR_FR: 'frFR' },
  mergeLocales: vi.fn((a) => a),
}))
vi.mock('@univerjs/preset-sheets-core', () => ({
  UniverSheetsCorePreset: vi.fn(),
  SheetExtension: class {},
  SheetInterceptorService: 'SheetInterceptorService',
}))
vi.mock('@univerjs/preset-sheets-core/locales/en-US', () => ({ default: {} }))
vi.mock('@univerjs/preset-sheets-core/locales/it-IT', () => ({ default: {} }))
vi.mock('@univerjs/preset-sheets-core/locales/fr-FR', () => ({ default: {} }))
vi.mock('@univerjs/preset-sheets-core/lib/index.css', () => ({}))
vi.mock('@univerjs/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  IUndoRedoService: 'IUndoRedoService',
}))
vi.mock('@univerjs/ui', () => ({
  IMenuManagerService: 'IMenuManagerService',
  MenuItemType: { BUTTON: 0 },
}))

afterEach(() => {
  cleanup()
  document.querySelector('meta[name="viewport"]')?.remove()
})

describe('UniverSheet viewport and touch-action', () => {
  it('does not mutate meta[name="viewport"] on mount or unmount and sets touch-action: none on sheet-host', () => {
    const meta = document.createElement('meta')
    meta.name = 'viewport'
    meta.content = 'width=device-width, initial-scale=1.0'
    document.head.appendChild(meta)

    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const { unmount } = render(
      <UniverSheet
        grid={{
          rows: 1,
          cols: 1,
          phantom_cols: [],
          cells: [{ r: 0, c: 0, rowspan: 1, colspan: 1, text: 'A', verified: true }],
        }}
        onGridChange={vi.fn()}
        onColumnOp={vi.fn()}
        onTrackOp={vi.fn()}
      />,
    )

    expect(meta.content).toBe('width=device-width, initial-scale=1.0')
    const host = screen.getByTestId('univer-host')
    expect(host).toHaveClass('sheet-host')
    expect(host.style.touchAction).toBe('none')

    unmount()
    expect(meta.content).toBe('width=device-width, initial-scale=1.0')

    raf.mockRestore()
    cancelRaf.mockRestore()
  })
})
