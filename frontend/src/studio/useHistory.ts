import { useCallback, useRef, useState } from 'react'

/**
 * Time window within which two changes with the same `coalesceKey` flow into a single history
 * step.
 */
const COALESCE_MS = 1000
const MAX_STEPS = 50

/**
 * A step whose content is not in the snapshots: a prefill draft lives in the panel and on the
 * server, not on the canvas. It takes its place in the same line, so undo follows the order in
 * which things were done.
 */
export interface OutsideStep {
  /** The server's block it writes to: once that is gone, so is the step (`dropSteps`). */
  blockId: number
  coalesceKey?: string
  /** They report their own errors. */
  undo: () => Promise<void>
  redo: () => Promise<void>
}

interface Entry<T> {
  id: number
  coalesceKey?: string
  /** Last change that flowed into it; 0 once undo or redo has passed by: the gesture is over. */
  at: number
  /** What the canvas goes back (or forward) to; absent for an outside step. */
  snapshot?: { value: T }
  step?: OutsideStep
}

interface History<T> {
  past: Entry<T>[]
  present: T
  future: Entry<T>[]
}

let lastId = 0

const closed = <T>(entries: Entry<T>[]): Entry<T>[] =>
  entries.map((e, i) => (i === entries.length - 1 ? { ...e, at: 0 } : e))

/** Does a change continue the latest step? Only if nothing else was done in between. */
const continues = <T>(
  top: Entry<T> | undefined,
  key: string | undefined,
  now: number,
): top is Entry<T> => key != null && top?.coalesceKey === key && now - top.at < COALESCE_MS

/**
 * Simple undo/redo history (limit 50 steps) for lists of blocks.
 *
 * With `set(value, { coalesceKey })` changes close together that share the same key (e.g. the
 * same transcription cell while typing) merge into a single step: so "Undo" takes back a thought,
 * not one letter at a time. `push` adds a step that does not touch the value (`OutsideStep`).
 */
export function useHistory<T>(initial: T) {
  const [state, setState] = useState<History<T>>({ past: [], present: initial, future: [] })
  const stateRef = useRef(state)
  stateRef.current = state

  /** Returns the step's id: as long as it is `lastStep`, undo takes back exactly this change. */
  const set = useCallback((val: T | ((prev: T) => T), opts?: { coalesceKey?: string }): number => {
    const id = ++lastId
    const now = Date.now()
    const key = opts?.coalesceKey
    setState((s) => {
      const next = typeof val === 'function' ? (val as (prev: T) => T)(s.present) : val
      if (next === s.present) return s
      const top = s.past[s.past.length - 1]
      const past = continues(top, key, now)
        ? [...s.past.slice(0, -1), { ...top, at: now }]
        : [...s.past, { id, coalesceKey: key, at: now, snapshot: { value: s.present } }].slice(
            -MAX_STEPS,
          )
      return { past, present: next, future: [] }
    })
    return id
  }, [])

  const push = useCallback((step: OutsideStep) => {
    const id = ++lastId
    const now = Date.now()
    setState((s) => {
      const top = s.past[s.past.length - 1]
      const past =
        continues(top, step.coalesceKey, now) && top.step
          ? [...s.past.slice(0, -1), { ...top, at: now, step: { ...step, undo: top.step.undo } }]
          : [...s.past, { id, coalesceKey: step.coalesceKey, at: now, step }].slice(-MAX_STEPS)
      return { ...s, past, future: [] }
    })
  }, [])

  /** When what it takes back is an outside step, it is returned: the caller runs it. */
  const undo = useCallback((): OutsideStep | undefined => {
    const step = stateRef.current.past[stateRef.current.past.length - 1]?.step
    setState((s) => {
      const top = s.past[s.past.length - 1]
      if (!top) return s
      return {
        past: closed(s.past.slice(0, -1)),
        present: top.snapshot ? top.snapshot.value : s.present,
        future: [top.snapshot ? { ...top, snapshot: { value: s.present } } : top, ...s.future],
      }
    })
    return step
  }, [])

  const redo = useCallback((): OutsideStep | undefined => {
    const step = stateRef.current.future[0]?.step
    setState((s) => {
      const [top, ...future] = s.future
      if (!top) return s
      return {
        past: closed([...s.past, top.snapshot ? { ...top, snapshot: { value: s.present } } : top]),
        present: top.snapshot ? top.snapshot.value : s.present,
        future,
      }
    })
    return step
  }, [])

  /** Rewrites every snapshot without creating a step: for changes that are not edits,
   * such as the ids the server assigns on save. Past and future need them too, or undo
   * and redo would bring back an id the server no longer has. */
  const mapAll = useCallback((fn: (snapshot: T) => T) => {
    const map = (e: Entry<T>) =>
      e.snapshot ? { ...e, snapshot: { value: fn(e.snapshot.value) } } : e
    setState((s) => ({ past: s.past.map(map), present: fn(s.present), future: s.future.map(map) }))
  }, [])

  /** Forgets the outside steps on blocks the server no longer has: they could only fail. */
  const dropSteps = useCallback((gone: (blockId: number) => boolean) => {
    const stays = (e: Entry<T>) => !e.step || !gone(e.step.blockId)
    setState((s) => ({ ...s, past: s.past.filter(stays), future: s.future.filter(stays) }))
  }, [])

  /** Starts over from `val`; the outside steps on the blocks `keep` accepts survive. */
  const reset = useCallback((val: T, keep: (blockId: number) => boolean = () => false) => {
    const stays = (e: Entry<T>) => e.step != null && keep(e.step.blockId)
    setState((s) => ({ past: s.past.filter(stays), present: val, future: s.future.filter(stays) }))
  }, [])

  /** Empties the history and leaves the value alone. */
  const clear = useCallback(
    () => setState((s) => ({ past: [], present: s.present, future: [] })),
    [],
  )

  return {
    present: state.present,
    set,
    push,
    mapAll,
    dropSteps,
    undo,
    redo,
    reset,
    clear,
    /** Id of the step the next undo takes back. */
    lastStep: state.past[state.past.length - 1]?.id ?? null,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
  }
}
