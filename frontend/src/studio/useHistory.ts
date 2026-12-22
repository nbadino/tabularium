import { useCallback, useRef, useState } from 'react'

/**
 * Time window within which two changes with the same `coalesceKey` flow into a single history
 * step.
 */
const COALESCE_MS = 1000

/**
 * Simple undo/redo history (limit 50 steps) for lists of blocks.
 *
 * With `set(value, { coalesceKey })` changes close together that share the same key (e.g. the
 * same transcription cell while typing) merge into a single step: so "Undo" takes back a thought,
 * not one letter at a time.
 */
export function useHistory<T>(initial: T) {
  const [state, setState] = useState<{
    past: T[]
    present: T
    future: T[]
  }>({ past: [], present: initial, future: [] })

  // Last coalescing key used and when: it serves to decide whether the next change continues the
  // same gesture (typing, drag) or opens a new one.
  const coalesceRef = useRef<{ key: string; at: number } | null>(null)

  const set = useCallback(
    (val: T | ((prev: T) => T), opts?: { coalesceKey?: string }) => {
      setState((s) => {
        const next =
          typeof val === 'function'
            ? (val as (prev: T) => T)(s.present)
            : val
        if (next === s.present) return s

        const capped = s.past.slice(-49)
        const key = opts?.coalesceKey
        let past = [...capped, s.present]
        if (key != null) {
          const last = coalesceRef.current
          if (last && last.key === key && Date.now() - last.at < COALESCE_MS) {
            past = capped // same gesture: no new step
          }
          coalesceRef.current = { key, at: Date.now() }
        } else {
          coalesceRef.current = null
        }
        return { past, present: next, future: [] }
      })
    },
    [],
  )

  const undo = useCallback(() => {
    coalesceRef.current = null
    setState((s) =>
      s.past.length === 0
        ? s
        : {
            past: s.past.slice(0, -1),
            present: s.past[s.past.length - 1],
            future: [s.present, ...s.future],
          },
    )
  }, [])

  const redo = useCallback(() => {
    coalesceRef.current = null
    setState((s) =>
      s.future.length === 0
        ? s
        : {
            past: [...s.past, s.present],
            present: s.future[0],
            future: s.future.slice(1),
          },
    )
  }, [])

  /**
   * Replace the present without creating history steps and without emptying them: meant for
   * "invisible" updates such as the mapping of the server ids after the save.
   */
  const replacePresent = useCallback(
    (val: T | ((prev: T) => T)) => {
      setState((s) => {
        const next =
          typeof val === 'function'
            ? (val as (prev: T) => T)(s.present)
            : val
        if (next === s.present) return s
        return { past: s.past, present: next, future: [] }
      })
    },
    [],
  )

  const reset = useCallback((val: T) => {
    coalesceRef.current = null
    setState({ past: [], present: val, future: [] })
  }, [])

  return {
    present: state.present,
    set,
    replacePresent,
    undo,
    redo,
    reset,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
  }
}
