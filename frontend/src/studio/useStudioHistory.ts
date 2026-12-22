/**
 * One undo for the page: the canvas keeps its own history, the drafts (which are not on the
 * canvas) keep theirs here, and the header's two buttons go through both.
 *
 * It holds the drafts' steps; `useHistory` holds the canvas's.
 */
import { useRef, useState } from 'react'
import type { UseAnnotationStateReturn } from './useAnnotationState'

export interface DraftStep {
  /** Steps close together with the same key become one: typing is a single gesture. */
  coalesceKey?: string
  undo: () => Promise<void>
  redo: () => Promise<void>
}

type Source = 'ann' | 'draft'

const COALESCE_MS = 1000
const MAX_STEPS = 50

export function useStudioHistory(ann: UseAnnotationStateReturn, onError: (error: unknown) => void) {
  const undoSteps = useRef<Array<DraftStep & { at: number }>>([])
  const redoSteps = useRef<Array<DraftStep & { at: number }>>([])
  // Where the latest steps came from, to take them back in order.
  const undoSources = useRef<Source[]>([])
  const redoSources = useRef<Source[]>([])
  const [, setTick] = useState(0)
  const redraw = () => setTick((v) => v + 1)

  return {
    canUndo: ann.canUndo || undoSteps.current.length > 0,
    canRedo: ann.canRedo || redoSteps.current.length > 0,
    push: (step: DraftStep) => {
      const now = Date.now()
      const stack = undoSteps.current
      const top = stack[stack.length - 1]
      if (step.coalesceKey && top?.coalesceKey === step.coalesceKey && now - top.at < COALESCE_MS) {
        top.at = now
        top.redo = step.redo
      } else {
        stack.push({ ...step, at: now })
        if (stack.length > MAX_STEPS) stack.shift()
        undoSources.current.push('draft')
      }
      redoSteps.current = []
      redoSources.current = redoSources.current.filter((s) => s !== 'draft')
      redraw()
    },
    clear: () => {
      undoSteps.current = []
      redoSteps.current = []
      undoSources.current = []
      redoSources.current = []
      redraw()
    },
    undo: () => {
      const last = undoSources.current[undoSources.current.length - 1]
      if ((last === 'draft' || !ann.canUndo) && undoSteps.current.length > 0) {
        const step = undoSteps.current.pop()!
        if (last === 'draft') undoSources.current.pop()
        redoSteps.current.push(step)
        redoSources.current.push('draft')
        redraw()
        void step.undo().catch(onError)
        return
      }
      if (ann.canUndo) {
        redoSources.current.push('ann')
        ann.undo()
      }
    },
    redo: () => {
      const last = redoSources.current[redoSources.current.length - 1]
      if ((last === 'draft' || !ann.canRedo) && redoSteps.current.length > 0) {
        const step = redoSteps.current.pop()!
        if (last === 'draft') redoSources.current.pop()
        undoSteps.current.push(step)
        undoSources.current.push('draft')
        redraw()
        void step.redo().catch(onError)
        return
      }
      if (ann.canRedo) {
        undoSources.current.push('ann')
        ann.redo()
      }
    },
  }
}

export type StudioHistory = ReturnType<typeof useStudioHistory>
