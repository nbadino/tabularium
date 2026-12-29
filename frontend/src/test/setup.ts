import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// A component or hook left mounted keeps updating after jsdom is gone, and fails the run.
afterEach(cleanup)

// Handsontable observes the container's layout; jsdom does not implement the browser APIs it uses
// to adapt the sheet. They are global stubs, not local to a single test, because Vitest can run
// the files in parallel.
{
  class ResizeObserverStub {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
      this.callback(
        [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      )
    }
    unobserve() {}
    disconnect() {}
  }
  window.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
}

{
  class IntersectionObserverStub {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.callback(
        [{ target, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      )
    }
    unobserve() {}
    disconnect() {}
  }
  window.IntersectionObserver = IntersectionObserverStub as unknown as typeof IntersectionObserver
}

// jsdom does not implement pointer capture, which `TablePageImage` and `Splitter` use to keep
// receiving pointer movements during a drag.
{
  const proto = window.Element.prototype as unknown as Record<string, unknown>
  proto.setPointerCapture ??= () => {}
  proto.releasePointerCapture ??= () => {}
  proto.hasPointerCapture ??= () => false
}

// Node 24+ exposes a `localStorage` of its own, inert without `--localstorage-file`. Being a
// global of the runtime, it shadows jsdom's: access returns undefined and every test that touches
// the preferences fails, but only on those versions of Node. Here jsdom's implementation is
// restored when the global is absent or unusable, so the suite does not depend on the installed
// Node version.
{
  const usable = (store: unknown): boolean => {
    try {
      const s = store as Storage | undefined
      if (!s || typeof s.setItem !== 'function') return false
      s.setItem('__probe__', '1')
      s.removeItem('__probe__')
      return true
    } catch {
      return false
    }
  }

  if (!usable(globalThis.localStorage)) {
    const backing = new Map<string, string>()
    const shim: Storage = {
      get length() {
        return backing.size
      },
      key: (i: number) => Array.from(backing.keys())[i] ?? null,
      getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
      setItem: (k: string, v: string) => void backing.set(String(k), String(v)),
      removeItem: (k: string) => void backing.delete(k),
      clear: () => backing.clear(),
    }
    Object.defineProperty(globalThis, 'localStorage', {
      value: shim,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(window, 'localStorage', {
      value: shim,
      configurable: true,
      writable: true,
    })
  }
}

// The component tests were written against the Italian dictionary. A browser that
// never chose a language gets English (`DEFAULT_LOCALE`, covered by i18n.test.ts);
// here the suite stores Italian as the chosen language before any module loads.
try {
  globalThis.localStorage.setItem('tabularium.locale', 'it')
} catch {
  /* storage unavailable: i18n falls back to the default */
}

// Preload all three locale dictionaries after setting the test default locale so existing suites
// can call `t()`, `tn()`, and `setLocale()` synchronously.
const { preloadLocales } = await import('../i18n')
await preloadLocales()
