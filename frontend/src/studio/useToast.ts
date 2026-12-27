/** A notice that either goes away by itself or stays visible until dismissed (`timeoutMs: null`). */
import { useCallback, useEffect, useRef, useState } from 'react'

const TOAST_MS = 6000

export interface UseToastOptions {
  /** Auto-dismiss delay in milliseconds, or `null` for a persistent toast with no timer. */
  timeoutMs?: number | null
}

export function useToast<T>(options?: UseToastOptions) {
  const timeoutMs = options?.timeoutMs === undefined ? TOAST_MS : options.timeoutMs
  const [toast, setToast] = useState<T | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stop = useCallback(() => {
    if (timer.current != null) {
      clearTimeout(timer.current)
      timer.current = null
    }
  }, [])
  useEffect(() => stop, [stop])
  const show = useCallback(
    (value: T) => {
      stop()
      setToast(value)
      if (timeoutMs != null) {
        timer.current = setTimeout(() => setToast(null), timeoutMs)
      }
    },
    [stop, timeoutMs],
  )
  const hide = useCallback(() => {
    stop()
    setToast(null)
  }, [stop])
  return { toast, show, hide }
}
