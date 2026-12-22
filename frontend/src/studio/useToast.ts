/** A notice that goes away by itself; a new one restarts the clock. */
import { useEffect, useRef, useState } from 'react'

const TOAST_MS = 6000

export function useToast<T>() {
  const [toast, setToast] = useState<T | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stop = () => {
    if (timer.current) clearTimeout(timer.current)
  }
  useEffect(() => stop, [])
  return {
    toast,
    show: (value: T) => {
      stop()
      setToast(value)
      timer.current = setTimeout(() => setToast(null), TOAST_MS)
    },
    hide: () => {
      stop()
      setToast(null)
    },
  }
}
