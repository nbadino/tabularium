/**
 * Movement of changes of shape: what changes height or place gets there by sliding instead of
 * jumping. Web Animations API, only `height` and `transform`, and nothing under
 * `prefers-reduced-motion`.
 */

import type { RefObject } from 'react'
import { useLayoutEffect, useRef } from 'react'

/** The curve of the whole system (see DESIGN.md § Motion). */
export const EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)'
const DURATION = 260

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  )
}

/**
 * When `shape` changes (a row that closes into a single line and vice versa) the element slides
 * from the old height to the new one. The height is noted only when `shape` changes, not at every
 * render: text typed in between is not counted in the "old" height.
 */
export function useHeightTransition(ref: RefObject<HTMLElement | null>, shape: unknown): void {
  const height = useRef<number | null>(null)
  const lastShape = useRef(shape)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const next = el.getBoundingClientRect().height
    const prev = height.current
    height.current = next
    if (Object.is(lastShape.current, shape)) return
    lastShape.current = shape
    if (prev == null || Math.abs(prev - next) < 2 || prefersReducedMotion() || !el.animate) return
    el.style.overflow = 'hidden'
    const anim = el.animate([{ height: `${prev}px` }, { height: `${next}px` }], {
      duration: DURATION,
      easing: EASE_OUT,
    })
    const done = () => {
      el.style.overflow = ''
    }
    anim.onfinish = done
    anim.oncancel = done
  }, [ref, shape])
}

/**
 * The rows of a list that change place (a confirmed draft, a removed block, a reordering) glide
 * to the new place: FLIP technique — measure after the change, start from the old position,
 * arrive at zero. The rows are recognised by `data-block`. The list must be positioned
 * (`relative`): `offsetTop` is thus measured from the list and not from what is above it — the
 * model's stream, which by growing would make every row "move" at every token.
 */
export function useFlipList(ref: RefObject<HTMLElement | null>, orderKey: string): void {
  const tops = useRef(new Map<string, number>())
  useLayoutEffect(() => {
    const list = ref.current
    if (!list) return
    const next = new Map<string, number>()
    const animate = !prefersReducedMotion()
    list.querySelectorAll<HTMLElement>(':scope > [data-block]').forEach((row) => {
      const id = row.dataset.block as string
      const top = row.offsetTop
      next.set(id, top)
      const old = tops.current.get(id)
      if (animate && old != null && Math.abs(old - top) > 1 && row.animate)
        row.animate([{ transform: `translateY(${old - top}px)` }, { transform: 'none' }], {
          duration: DURATION,
          easing: EASE_OUT,
        })
    })
    tops.current = next
  }, [ref, orderKey])
}
