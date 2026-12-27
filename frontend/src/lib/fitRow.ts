import type { RefObject } from 'react'
import { useLayoutEffect } from 'react'

/**
 * Keeps the children of `ref` on a single row, shrinking by degrees.
 *
 * It tries the levels 0…`steps` in order and stops at the first in which all the visible children
 * are at the same height. The level is written as a cumulative list in `data-fit` ("1 2 3" at
 * level 3): the CSS decides what to remove at every step with `[data-fit~='n']`. Measuring
 * instead of fixing pixel thresholds holds for the three languages, whose labels have different
 * lengths. When not even the last level is enough, the row wraps as before.
 */
export function useFitOneRow(
  ref: RefObject<HTMLElement | null>,
  steps: number,
  deps: unknown[],
): void {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const collectVisible = (parent: HTMLElement): HTMLElement[] => {
      const out: HTMLElement[] = []
      for (const child of Array.from(parent.children) as HTMLElement[]) {
        if (child.offsetParent !== null) {
          out.push(child)
        } else if (
          typeof getComputedStyle === 'function' &&
          getComputedStyle(child).display === 'contents'
        ) {
          out.push(...collectVisible(child))
        }
      }
      return out
    }
    const oneRow = () => {
      const tops = collectVisible(el).map((c) => c.offsetTop)
      return tops.length === 0 || Math.max(...tops) - Math.min(...tops) < 4
    }
    const fit = () => {
      for (let level = 0; level <= steps; level++) {
        el.dataset.fit = Array.from({ length: level }, (_, i) => i + 1).join(' ')
        if (oneRow()) return
      }
    }
    fit()
    // On the first start the measurement can happen before the fonts: with the fallback font the
    // labels have another width, and the bar does not change size when the fonts arrive. It is
    // measured again once the fonts are ready.
    let alive = true
    void document.fonts?.ready.then(() => alive && fit())
    if (typeof ResizeObserver === 'undefined')
      return () => {
        alive = false
      }
    // Only the changes of width: the height changes precisely because `fit` works.
    let width = el.clientWidth
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return
      width = el.clientWidth
      fit()
    })
    ro.observe(el)
    return () => {
      alive = false
      ro.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
}
