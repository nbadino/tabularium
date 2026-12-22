import { useState } from 'react'
import { useI18n } from '../../../i18n'
import { apiGet } from '../../../lib/api'
import type { Feedback } from './feedback'

export function useMonkeyRef({ notify }: Feedback) {
  const { t } = useI18n()
  const [monkeyRef, setMonkeyRef] = useState('')

  /** Pin of the official runner: resolved once, then it stays explicit in the recipe. */
  const resolveMonkeyRef = async () => {
    if (monkeyRef.trim()) return monkeyRef.trim()
    try {
      const res = await apiGet<{ ref: string }>('/system/cloud/vast/monkeyocr-ref')
      setMonkeyRef(res.ref)
      return res.ref
    } catch (e) {
      notify(t('cloud.control.refResolveError', { error: String(e) }))
      return ''
    }
  }

  return { monkeyRef, setMonkeyRef, resolveMonkeyRef }
}
