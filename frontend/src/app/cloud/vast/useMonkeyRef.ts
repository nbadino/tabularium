import { useState } from 'react'
import { apiGet } from '../../../lib/api'
import { describeError } from '../../../lib/errors'
import type { Feedback } from './feedback'

export function useMonkeyRef({ notify, reportError }: Feedback) {
  const [monkeyRef, setMonkeyRef] = useState('')

  /** Pin of the official runner: resolved once, then it stays explicit in the recipe. */
  const resolveMonkeyRef = async () => {
    if (monkeyRef.trim()) return monkeyRef.trim()
    try {
      const res = await apiGet<{ ref: string }>('/system/cloud/vast/monkeyocr-ref')
      setMonkeyRef(res.ref)
      return res.ref
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
      return ''
    }
  }

  return { monkeyRef, setMonkeyRef, resolveMonkeyRef }
}
