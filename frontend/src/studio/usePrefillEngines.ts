/** Which engine the prefill uses: what the server can run now, and the person's choice. */
import { useEffect, useState } from 'react'
import { useInference } from '../app/inference'
import { apiGet } from '../lib/api'
import type { PrefillEngines } from '../lib/types'

export type PrefillEngine = 'off' | 'ocr' | 'model-native'

const PROBE_EVERY_MS = 30_000

const probe = () => apiGet<PrefillEngines>('/system/prefill-engines')

export function usePrefillEngines() {
  const inf = useInference()
  const [engine, setEngine] = useState<PrefillEngine>('ocr')
  const [engines, setEngines] = useState<PrefillEngines | null>(null)

  // The default cannot be fixed: `ocr` does not recognise tables, `model` does. When the
  // inference server answers it is the starting point, so the user does not fall back on the
  // worse engine out of forgetfulness.
  useEffect(() => {
    let alive = true
    probe()
      .then((out) => {
        if (!alive) return
        setEngines(out)
        if (out.recommended === 'model') setEngine('model-native')
        else if (out.recommended === 'ocr') setEngine('ocr')
      })
      .catch(() => {
        // No engine can be queried: stay on the default, the prefill will still answer with a
        // clear message.
      })
    return () => {
      alive = false
    }
  }, [])

  // Probe again when the inference configuration changes (deploy from Cloud, change of
  // endpoint/adapter in Settings): a debounce absorbs multiple saves of the same configuration. A
  // failed probe leaves the previous state (the GPU chip in the header is the visible source of
  // truth).
  useEffect(() => {
    let alive = true
    const timer = setTimeout(() => {
      probe()
        .then((out) => {
          if (!alive) return
          setEngines(out)
          // Disable the model prefill when the adapter does not have an integrated producer
          // workflow yet.
          setEngine((cur) => (cur === 'model-native' && out.model.supports_native === false ? 'off' : cur))
        })
        .catch(() => {})
    }, 800)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [inf.url, inf.enabled, inf.model])

  // A cold Modal (or one restarting after a deploy) does not answer for minutes: the probe at
  // mount would mark it "offline" forever. As long as the model is enabled but appears
  // unavailable, it is probed at intervals — the switch to online must appear by itself, without
  // forcing the user to reload the page.
  useEffect(() => {
    if (!inf.enabled || engines?.model.available !== false) return
    const id = setInterval(() => {
      probe().then(setEngines).catch(() => {})
    }, PROBE_EVERY_MS)
    return () => clearInterval(id)
  }, [inf.enabled, engines?.model.available])

  return {
    engine,
    setEngine,
    engines,
    canRun: engine === 'ocr'
      ? engines?.ocr.available !== false
      : engine !== 'off' && inf.enabled && engines?.model.available !== false,
  }
}

export type PrefillEngineChoice = ReturnType<typeof usePrefillEngines>
