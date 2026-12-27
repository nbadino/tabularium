/** Drafts do not go through the canvas: navigation and hand-over must wait for their writes too. */
import { useEffect, useRef, useState } from 'react'
export function useDraftEdits(
  write: (id: number, content: string) => Promise<unknown>,
  onError: (error: unknown) => void,
) {
  const pending = useRef(new Map<number, string>())
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const queue = useRef<Promise<void>>(Promise.resolve())
  const latest = useRef(write)
  latest.current = write
  const fail = useRef(onError)
  fail.current = onError
  const [dirty, setDirty] = useState(false)
  const flush = () => {
    clearTimeout(timer.current)
    const operation = queue.current
      .catch(() => {})
      .then(async () => {
        for (const [id, content] of pending.current) {
          await latest.current(id, content)
          if (pending.current.get(id) === content) pending.current.delete(id)
        }
        setDirty(pending.current.size > 0)
      })
    queue.current = operation
    return operation
  }
  const flushRef = useRef(flush)
  flushRef.current = flush
  // Text typed less than a debounce ago is only here: closing the tab must ask first.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (pending.current.size) e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])
  useEffect(
    () => () => {
      clearTimeout(timer.current)
      void flushRef.current().catch((e) => fail.current(e))
    },
    [],
  )
  return {
    dirty,
    flush,
    async discard() {
      clearTimeout(timer.current)
      await queue.current.catch(() => {})
      pending.current.clear()
      setDirty(false)
    },
    schedule(id: number, content: string) {
      pending.current.set(id, content)
      setDirty(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => void flushRef.current().catch((e) => fail.current(e)), 800)
    },
  }
}
