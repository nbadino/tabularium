/**
 * Centralized ARIA live announcer mounted at the application root.
 *
 * Pre-mounting empty polite (`role="status"`, ARIA22) and assertive (`role="alert"`, ARIA19)
 * containers avoids first-render skips in Safari/VoiceOver and Firefox/NVDA, centralizes polling
 * deduplication across pages, and clears/re-inserts identical strings on the next animation frame
 * so repeated clipboard confirmations re-announce reliably without moving focus.
 */

import type { ReactNode } from 'react'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'

export type LivePoliteness = 'polite' | 'assertive'

export interface LiveAnnounceOptions {
  politeness?: LivePoliteness
  /**
   * Optional key for deduplicating repeated polling updates. When provided, consecutive
   * announcements with the same key and identical text are ignored. Passing an empty string
   * with a `dedupeKey` clears the stored value without speaking.
   */
  dedupeKey?: string
  /**
   * When repeating an identical message already shown in the live region, clear and re-insert it
   * on the next animation frame so screen readers speak it again. Defaults to `true` when
   * `dedupeKey` is not provided.
   */
  reannounce?: boolean
}

export type LiveAnnounceFn = (message: string, options?: LiveAnnounceOptions) => void

const noopAnnounce: LiveAnnounceFn = () => {}

const LiveAnnouncerContext = createContext<LiveAnnounceFn>(noopAnnounce)

export function LiveAnnouncer({ children }: { children: ReactNode }) {
  const [politeText, setPoliteText] = useState('')
  const [assertiveText, setAssertiveText] = useState('')

  const currentRef = useRef<Record<LivePoliteness, string>>({ polite: '', assertive: '' })
  const rafRef = useRef<Record<LivePoliteness, number | null>>({ polite: null, assertive: null })
  const lastByKeyRef = useRef<Map<string, string>>(new Map())

  useEffect(() => {
    const rafs = rafRef.current
    return () => {
      if (rafs.polite != null) window.cancelAnimationFrame(rafs.polite)
      if (rafs.assertive != null) window.cancelAnimationFrame(rafs.assertive)
    }
  }, [])

  const announce = useCallback<LiveAnnounceFn>((rawMessage, options) => {
    const politeness: LivePoliteness = options?.politeness ?? 'polite'
    const dedupeKey = options?.dedupeKey
    const text = rawMessage.trim()

    if (!text) {
      if (dedupeKey) lastByKeyRef.current.delete(dedupeKey)
      return
    }

    if (dedupeKey) {
      if (lastByKeyRef.current.get(dedupeKey) === text) return
      lastByKeyRef.current.set(dedupeKey, text)
    }

    const setter = politeness === 'assertive' ? setAssertiveText : setPoliteText
    const shouldReannounce = options?.reannounce ?? !dedupeKey

    if (rafRef.current[politeness] != null) {
      window.cancelAnimationFrame(rafRef.current[politeness]!)
      rafRef.current[politeness] = null
    }

    if (currentRef.current[politeness] === text) {
      if (!shouldReannounce) return
      currentRef.current[politeness] = ''
      setter('')
      rafRef.current[politeness] = window.requestAnimationFrame(() => {
        rafRef.current[politeness] = null
        currentRef.current[politeness] = text
        setter(text)
      })
      return
    }

    currentRef.current[politeness] = text
    setter(text)
  }, [])

  return (
    <LiveAnnouncerContext.Provider value={announce}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-live-announcer="polite"
      >
        {politeText}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className="sr-only"
        data-live-announcer="assertive"
      >
        {assertiveText}
      </div>
    </LiveAnnouncerContext.Provider>
  )
}

/** Announces status or alert messages through the root `LiveAnnouncer` without moving focus. */
export function useLiveAnnounce(): LiveAnnounceFn {
  return useContext(LiveAnnouncerContext)
}
