/** Which engine the prefill uses: what the server can run now, and the person's choice. */

import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useInference } from '../app/inference'
import { apiGet } from '../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { PrefillEngines } from '../lib/types'

export type PrefillEngine = 'off' | 'ocr' | 'model-native'

const PROBE_EVERY_MS = 30_000

const probe = (signal?: AbortSignal) =>
  apiGet<PrefillEngines>('/system/prefill-engines', signal ? { signal } : undefined)

export function usePrefillEngines() {
  const inf = useInference()
  const [engine, setEngine] = useState<PrefillEngine>('ocr')
  const [engines, setEngines] = useState<PrefillEngines | null>(null)
  const initialized = useRef(false)

  // A cold Modal (or one restarting after a deploy) does not answer for minutes: the probe at
  // mount would mark it "offline" forever. As long as the model is enabled but appears
  // unavailable, it is probed at intervals — pausing while the tab is hidden.
  const query = useQuery({
    queryKey: queryKeys.prefillEngines(inf.url, inf.enabled, inf.model),
    queryFn: ({ signal }) => probe(signal),
    refetchInterval: (q) =>
      inf.enabled && q.state.data?.model.available === false ? PROBE_EVERY_MS : false,
    ...POLLING_QUERY_DEFAULTS,
  })

  // The default cannot be fixed: `ocr` does not recognise tables, `model` does. When the
  // inference server answers it is the starting point, so the user does not fall back on the
  // worse engine out of forgetfulness.
  useEffect(() => {
    const out = query.data
    if (!out) return
    setEngines(out)
    if (!initialized.current) {
      initialized.current = true
      if (out.recommended === 'model') setEngine('model-native')
      else if (out.recommended === 'ocr') setEngine('ocr')
      return
    }
    // Disable the model prefill when the adapter does not have an integrated producer
    // workflow yet.
    setEngine((cur) =>
      cur === 'model-native' && out.model.supports_native === false ? 'off' : cur,
    )
  }, [query.data])

  return {
    engine,
    setEngine,
    engines,
    canRun:
      engine === 'ocr'
        ? engines?.ocr.available !== false
        : engine !== 'off' && inf.enabled && engines?.model.available !== false,
  }
}

export type PrefillEngineChoice = ReturnType<typeof usePrefillEngines>
