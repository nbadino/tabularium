// @vitest-environment jsdom
/**
 * UniverSheet keeps the document viewport meta tag zoomable (WCAG 2.2 SC 1.4.4)
 * and confines touch gestures to the `.sheet-host` element via `touch-action: none`.
 */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale, t } from '../../i18n'
import UniverSheet, { CellShading, type CellShadingKind, describeActiveCell } from './UniverSheet'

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

  it('draws distinct non-color canvas markers for all five CellShading states', () => {
    const opsByKind: Record<string, string[]> = {}
    const kinds: CellShadingKind[] = ['suspect', 'verified', 'partly', 'disagree', 'resolved']
    const skeleton = {
      getCellWithCoordByIndex: () => ({
        isMerged: false,
        isMergedMainCell: false,
        startX: 10,
        startY: 20,
        endX: 90,
        endY: 44,
        mergeInfo: { startX: 10, startY: 20, endX: 90, endY: 44 },
      }),
    }

    for (const kind of kinds) {
      const ops: string[] = []
      const ctx = {
        save: vi.fn(),
        restore: vi.fn(),
        fillRect: vi.fn((...a: number[]) => ops.push(`fillRect:${a.join(',')}`)),
        strokeRect: vi.fn((...a: number[]) => ops.push(`strokeRect:${a.join(',')}`)),
        setLineDash: vi.fn((d: number[]) => ops.push(`dash:${d.join(',')}`)),
        beginPath: vi.fn(() => ops.push('beginPath')),
        moveTo: vi.fn((x: number, y: number) => ops.push(`moveTo:${x},${y}`)),
        lineTo: vi.fn((x: number, y: number) => ops.push(`lineTo:${x},${y}`)),
        arc: vi.fn((x: number, y: number, r: number) => ops.push(`arc:${x},${y},${r}`)),
        closePath: vi.fn(() => ops.push('closePath')),
        fill: vi.fn(() => ops.push('fill')),
        stroke: vi.fn(() => ops.push('stroke')),
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
      }
      const ext = new CellShading(`test-${kind}`, [[0, 0]], 'rgba(0,0,0,0.1)', '#111', kind)
      ext.draw(ctx as never, { scaleX: 1, scaleY: 1 } as never, skeleton as never)
      opsByKind[kind] = ops
    }

    // All five states produce distinct geometric canvas drawing sequences
    const signatures = new Set(kinds.map((k) => opsByKind[k].join('|')))
    expect(signatures.size).toBe(5)
    expect(opsByKind.suspect).toContain('dash:4,3')
    expect(opsByKind.partly).toContain('dash:2,2')
    expect(opsByKind.verified).toContain('stroke')
    expect(opsByKind.disagree).toContain('fill')
    expect(opsByKind.resolved).toContain('fill')
  })

  it('renders an aria-live=polite status strip describing the active cell states', () => {
    setLocale('en')
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    const grid = {
      rows: 2,
      cols: 2,
      phantom_cols: [],
      cells: [
        { r: 0, c: 0, rowspan: 1, colspan: 1, text: '42', verified: true },
        { r: 0, c: 1, rowspan: 1, colspan: 1, text: '10', verified: false },
      ],
    }

    render(
      <UniverSheet
        grid={grid}
        suspects={[[0, 0]]}
        disagreements={{ partly: [], disagree: [[0, 1]], resolved: [[0, 0]] }}
        onGridChange={vi.fn()}
        onColumnOp={vi.fn()}
        onTrackOp={vi.fn()}
      />,
    )

    const status = screen.getByTestId('sheet-cell-status')
    expect(status).toHaveAttribute('role', 'status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent('Cell R1 C1: verified, arithmetic suspect, resolved')

    expect(
      describeActiveCell(0, 1, grid, [], { partly: [], disagree: [[0, 1]], resolved: [] }, t),
    ).toBe('Cell R1 C2: unverified, disagreed')

    raf.mockRestore()
    cancelRaf.mockRestore()
  })
})
