// @vitest-environment jsdom
/**
 * UniverSheet keeps the document viewport meta tag zoomable (WCAG 2.2 SC 1.4.4)
 * and confines touch gestures to the `.sheet-host` element via `touch-action: none`.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { createUniver, LocaleType, mergeLocales } from '@univerjs/presets'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale, t } from '../../i18n'
import UniverSheet, {
  __testing,
  attachFormulaBarA11yPatch,
  CellShading,
  type CellShadingKind,
  describeActiveCell,
} from './UniverSheet'

vi.mock('@univerjs/presets', () => ({
  createUniver: vi.fn(() => {
    throw new Error('headless test stub')
  }),
  LocaleType: { EN_US: 'enUS', IT_IT: 'itIT', FR_FR: 'frFR' },
  mergeLocales: vi.fn((a, b) => ({ ...a, ...b })),
}))
vi.mock('@univerjs/preset-sheets-core', () => ({
  UniverSheetsCorePreset: vi.fn(),
  SheetExtension: class {},
  SheetInterceptorService: 'SheetInterceptorService',
}))
vi.mock('@univerjs/preset-sheets-core/locales/en-US', () => ({ default: { _locale: 'en-US' } }))
vi.mock('@univerjs/preset-sheets-core/locales/it-IT', () => ({ default: { _locale: 'it-IT' } }))
vi.mock('@univerjs/preset-sheets-core/locales/fr-FR', () => ({ default: { _locale: 'fr-FR' } }))
vi.mock('@univerjs/preset-sheets-core/lib/index.css', () => ({}))
vi.mock('@univerjs/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  IUndoRedoService: 'IUndoRedoService',
}))
vi.mock('@univerjs/ui', () => ({
  IMenuManagerService: 'IMenuManagerService',
  MenuItemType: { BUTTON: 0 },
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const SAMPLE_GRID = {
  rows: 1,
  cols: 1,
  phantom_cols: [],
  cells: [{ r: 0, c: 0, rowspan: 1, colspan: 1, text: 'A', verified: true }],
}

afterEach(() => {
  cleanup()
  __testing.resetLocaleCache()
  vi.mocked(createUniver).mockClear()
  vi.mocked(mergeLocales).mockClear()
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

describe('UniverSheet dynamic locale loading', () => {
  it('loads only the active locale pack and reuses the cached pack on remount', async () => {
    setLocale('fr')
    const enLoader = vi.fn(async () => ({ _locale: 'en-US' }))
    const frLoader = vi.fn(async () => ({ _locale: 'fr-FR' }))
    const itLoader = vi.fn(async () => ({ _locale: 'it-IT' }))
    __testing.resetLocaleCache({
      [LocaleType.EN_US]: enLoader,
      [LocaleType.FR_FR]: frLoader,
      [LocaleType.IT_IT]: itLoader,
    })

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0)
      return 1
    })
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const first = render(
      <UniverSheet
        grid={SAMPLE_GRID}
        onGridChange={vi.fn()}
        onColumnOp={vi.fn()}
        onTrackOp={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(createUniver).toHaveBeenCalledTimes(1)
    })

    expect(frLoader).toHaveBeenCalledTimes(1)
    expect(enLoader).not.toHaveBeenCalled()
    expect(itLoader).not.toHaveBeenCalled()
    expect(mergeLocales).toHaveBeenCalledWith(
      { _locale: 'fr-FR' },
      expect.objectContaining({ tabularium: expect.any(Object) }),
    )
    expect(createUniver).toHaveBeenCalledWith(
      expect.objectContaining({
        locale: LocaleType.FR_FR,
        locales: {
          [LocaleType.FR_FR]: expect.objectContaining({ _locale: 'fr-FR' }),
        },
      }),
    )

    first.unmount()

    // Remounting in the same locale reuses the cached pack without re-invoking the loader.
    render(
      <UniverSheet
        grid={SAMPLE_GRID}
        onGridChange={vi.fn()}
        onColumnOp={vi.fn()}
        onTrackOp={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(createUniver).toHaveBeenCalledTimes(2)
    })
    expect(frLoader).toHaveBeenCalledTimes(1)
    expect(enLoader).not.toHaveBeenCalled()
    expect(itLoader).not.toHaveBeenCalled()

    raf.mockRestore()
    cancelRaf.mockRestore()
    errorSpy.mockRestore()
  })

  it('skips createUniver when unmounted before the locale chunk resolves', async () => {
    setLocale('en')
    const pendingEn = deferred<Record<string, unknown>>()
    const enLoader = vi.fn(() => pendingEn.promise)
    const frLoader = vi.fn(async () => ({ _locale: 'fr-FR' }))
    const itLoader = vi.fn(async () => ({ _locale: 'it-IT' }))
    __testing.resetLocaleCache({
      [LocaleType.EN_US]: enLoader,
      [LocaleType.FR_FR]: frLoader,
      [LocaleType.IT_IT]: itLoader,
    })

    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0)
      return 1
    })
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const { unmount } = render(
      <UniverSheet
        grid={SAMPLE_GRID}
        onGridChange={vi.fn()}
        onColumnOp={vi.fn()}
        onTrackOp={vi.fn()}
      />,
    )

    expect(enLoader).toHaveBeenCalledTimes(1)
    expect(createUniver).not.toHaveBeenCalled()

    unmount()
    pendingEn.resolve({ _locale: 'en-US' })
    await Promise.resolve()
    await Promise.resolve()

    expect(createUniver).not.toHaveBeenCalled()
    expect(frLoader).not.toHaveBeenCalled()
    expect(itLoader).not.toHaveBeenCalled()

    raf.mockRestore()
    cancelRaf.mockRestore()
  })

  it('renders the table.univerFailed fallback when dynamic locale import rejects and allows retry', async () => {
    setLocale('en')
    let shouldFail = true
    const enLoader = vi.fn(async () => {
      if (shouldFail) throw new Error('chunk load failed')
      return { _locale: 'en-US' }
    })
    __testing.resetLocaleCache({
      [LocaleType.EN_US]: enLoader,
    })

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0)
      return 1
    })
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const first = render(
      <UniverSheet
        grid={SAMPLE_GRID}
        onGridChange={vi.fn()}
        onColumnOp={vi.fn()}
        onTrackOp={vi.fn()}
      />,
    )

    expect(await screen.findByText(t('table.univerFailed'))).toBeInTheDocument()
    expect(createUniver).not.toHaveBeenCalled()
    expect(enLoader).toHaveBeenCalledTimes(1)

    first.unmount()

    // Failed loads are not cached, so a subsequent mount retries the dynamic import.
    shouldFail = false
    render(
      <UniverSheet
        grid={SAMPLE_GRID}
        onGridChange={vi.fn()}
        onColumnOp={vi.fn()}
        onTrackOp={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(createUniver).toHaveBeenCalledTimes(1)
    })
    expect(enLoader).toHaveBeenCalledTimes(2)

    raf.mockRestore()
    cancelRaf.mockRestore()
    errorSpy.mockRestore()
  })
})

function buildDefinedNameBox(options?: { disabled?: boolean; withTrigger?: boolean }) {
  const box = document.createElement('div')
  box.setAttribute('data-u-comp', 'defined-name')

  const input = document.createElement('input')
  input.type = 'text'
  if (options?.disabled) {
    input.disabled = true
  }
  box.appendChild(input)

  let trigger: HTMLAnchorElement | null = null
  if (options?.withTrigger !== false) {
    trigger = document.createElement('a')
    trigger.setAttribute('data-slot', 'popover-trigger')
    trigger.setAttribute('aria-haspopup', 'dialog')
    trigger.setAttribute('aria-expanded', 'false')
    if (options?.disabled) {
      trigger.classList.add('univer-cursor-not-allowed')
    }
    box.appendChild(trigger)
  }

  return { box, input, trigger }
}

const TEST_LABELS = {
  definedNameInput: 'Cell or range reference',
  definedNameTrigger: 'Defined names',
}

describe('attachFormulaBarA11yPatch', () => {
  it('patches initial defined-name input and popover trigger attributes', () => {
    const container = document.createElement('div')
    const { box, input, trigger } = buildDefinedNameBox()
    container.appendChild(box)
    document.body.appendChild(container)

    const dispose = attachFormulaBarA11yPatch(container, TEST_LABELS)

    expect(input).toHaveAttribute('aria-label', TEST_LABELS.definedNameInput)
    expect(trigger).toHaveAttribute('role', 'button')
    expect(trigger).toHaveAttribute('aria-label', TEST_LABELS.definedNameTrigger)
    expect(trigger).toHaveAttribute('tabindex', '0')

    dispose()
    container.remove()
  })

  it('patches delayed DOM insertion via MutationObserver', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)

    const dispose = attachFormulaBarA11yPatch(container, TEST_LABELS)

    const { box, input, trigger } = buildDefinedNameBox()
    container.appendChild(box)

    await waitFor(() => {
      expect(input).toHaveAttribute('aria-label', TEST_LABELS.definedNameInput)
      expect(trigger).toHaveAttribute('role', 'button')
      expect(trigger).toHaveAttribute('aria-label', TEST_LABELS.definedNameTrigger)
      expect(trigger).toHaveAttribute('tabindex', '0')
    })

    dispose()
    container.remove()
  })

  it('is idempotent on repeated mutations without redundant writes or duplicate listeners', async () => {
    const container = document.createElement('div')
    const { box, input, trigger } = buildDefinedNameBox()
    container.appendChild(box)
    document.body.appendChild(container)

    const dispose = attachFormulaBarA11yPatch(container, TEST_LABELS)
    const inputSetAttr = vi.spyOn(input, 'setAttribute')
    const triggerSetAttr = vi.spyOn(trigger!, 'setAttribute')
    const onClick = vi.fn()
    trigger!.addEventListener('click', onClick)

    // Trigger unrelated subtree mutations to force observer re-runs.
    const sibling = document.createElement('span')
    container.appendChild(sibling)
    sibling.remove()
    await Promise.resolve()

    expect(inputSetAttr).not.toHaveBeenCalled()
    expect(triggerSetAttr).not.toHaveBeenCalled()

    trigger!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(onClick).toHaveBeenCalledTimes(1)

    dispose()
    container.remove()
  })

  it('activates the popover trigger on Enter and Space and prevents default scrolling', () => {
    const container = document.createElement('div')
    const { box, trigger } = buildDefinedNameBox()
    container.appendChild(box)
    document.body.appendChild(container)

    const dispose = attachFormulaBarA11yPatch(container, TEST_LABELS)
    const onClick = vi.fn()
    trigger!.addEventListener('click', onClick)

    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    trigger!.dispatchEvent(enterEvent)
    expect(enterEvent.defaultPrevented).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)

    const spaceEvent = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    })
    trigger!.dispatchEvent(spaceEvent)
    expect(spaceEvent.defaultPrevented).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(2)

    const tabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    trigger!.dispatchEvent(tabEvent)
    expect(tabEvent.defaultPrevented).toBe(false)
    expect(onClick).toHaveBeenCalledTimes(2)

    dispose()
    container.remove()
  })

  it('sets tabindex=-1 and blocks keyboard activation when the defined-name box is disabled', async () => {
    const container = document.createElement('div')
    const { box, input, trigger } = buildDefinedNameBox({ disabled: true })
    container.appendChild(box)
    document.body.appendChild(container)

    const dispose = attachFormulaBarA11yPatch(container, TEST_LABELS)
    const onClick = vi.fn()
    trigger!.addEventListener('click', onClick)

    expect(trigger).toHaveAttribute('role', 'button')
    expect(trigger).toHaveAttribute('aria-label', TEST_LABELS.definedNameTrigger)
    expect(trigger).toHaveAttribute('tabindex', '-1')

    const disabledEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    trigger!.dispatchEvent(disabledEnter)
    expect(disabledEnter.defaultPrevented).toBe(false)
    expect(onClick).not.toHaveBeenCalled()

    // Re-enabling the defined-name box restores tabindex=0 and keyboard activation.
    input.disabled = false
    trigger!.classList.remove('univer-cursor-not-allowed')

    await waitFor(() => {
      expect(trigger).toHaveAttribute('tabindex', '0')
    })

    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }),
    )
    expect(onClick).toHaveBeenCalledTimes(1)

    dispose()
    container.remove()
  })

  it('disconnects the observer and removes keydown listeners on dispose', async () => {
    const container = document.createElement('div')
    const { box, trigger } = buildDefinedNameBox()
    container.appendChild(box)
    document.body.appendChild(container)

    const dispose = attachFormulaBarA11yPatch(container, TEST_LABELS)
    const onClick = vi.fn()
    trigger!.addEventListener('click', onClick)

    dispose()

    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )
    expect(onClick).not.toHaveBeenCalled()

    const later = buildDefinedNameBox()
    container.appendChild(later.box)
    await Promise.resolve()

    expect(later.input).not.toHaveAttribute('aria-label')
    expect(later.trigger).not.toHaveAttribute('role')

    container.remove()
  })

  it('handles missing defined-name nodes or partial markup safely', () => {
    const container = document.createElement('div')
    const { box, input } = buildDefinedNameBox({ withTrigger: false })
    container.appendChild(box)
    document.body.appendChild(container)

    const dispose = attachFormulaBarA11yPatch(container, TEST_LABELS)
    expect(input).toHaveAttribute('aria-label', TEST_LABELS.definedNameInput)

    dispose()
    container.remove()
  })
})
