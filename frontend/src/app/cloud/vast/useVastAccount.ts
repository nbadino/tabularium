import { useEffect, useState } from 'react'
import { useI18n } from '../../../i18n'
import { apiDelete, apiGet, apiPost } from '../../../lib/api'
import { describeError } from '../../../lib/errors'
import { useConfirm } from '../../confirm'
import type { Feedback } from './feedback'
import type { VastAccount, VastSshKey } from './types'

/** Name of the Vast credential in the backend's vault: the key never comes back to the browser. */
const VAST_SECRET = 'vast_api_key'

interface Options extends Feedback {
  resolveMonkeyRef: () => Promise<string>
  /** The account has just been configured. */
  onSetup: () => Promise<void>
}

/** Step 1: the API key, the account behind it and the SSH key registered on it. */
export function useVastAccount({
  notify,
  reportError,
  setBusy,
  resolveMonkeyRef,
  onSetup,
}: Options) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const [apiKey, setApiKey] = useState('')
  const [keySaved, setKeySaved] = useState(false)
  const [info, setInfo] = useState<VastAccount | null>(null)
  /** Key in the vault but account not read yet: it is not "to be connected". */
  const [loading, setLoading] = useState(true)
  const [sshKey, setSshKey] = useState<VastSshKey | null>(null)
  const [editing, setEditing] = useState(false)

  /** Key just pasted, otherwise the one already encrypted in the vault. */
  const getCredential = (): Record<string, string> | null => {
    if (apiKey.trim()) return { api_key: apiKey.trim() }
    if (keySaved) return { credential_ref: `vault:${VAST_SECRET}` }
    return null
  }

  const refreshSshKey = async () => {
    try {
      setSshKey(await apiGet<VastSshKey>('/system/cloud/vast/ssh-key'))
    } catch {
      /* the key stays "not generated": the wizard creates it on the first click */
    }
  }

  const refreshKeyStatus = async () => {
    try {
      const res = await apiGet<{ configured: boolean }>(`/system/secrets/${VAST_SECRET}`)
      setKeySaved(res.configured)
      if (!res.configured) {
        setLoading(false)
        return
      }
      // Key already in the vault: the panel shows the real state without the user having to run
      // the first configuration again.
      const ref = `vault:${VAST_SECRET}`
      try {
        setInfo(await apiPost<VastAccount>('/system/cloud/vast/account', { credential_ref: ref }))
      } catch {
        /* account not reachable now: the badge stays absent */
      } finally {
        setLoading(false)
      }
      // The instances load by themselves as soon as the credential is ready (useVastInstances).
      await resolveMonkeyRef()
    } catch {
      /* vault not configured: the key has to be pasted at every session */
      setLoading(false)
    }
  }

  const forget = async () => {
    const ok = await confirm({
      title: t('cloud.control.forgetKeyTitle'),
      message: t('cloud.control.forgetKeyConfirm'),
      acceptLabel: t('cloud.control.forgetKey'),
    })
    if (!ok) return
    try {
      await apiDelete(`/system/secrets/${VAST_SECRET}`)
      setKeySaved(false)
      setApiKey('')
      notify(t('cloud.control.keyForgotten'))
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    }
  }

  /** First configuration: account preflight + SSH key registered on the account. */
  const setup = async () => {
    const credential = getCredential()
    if (!credential) {
      notify(t('cloud.control.missingKey'))
      return
    }
    setBusy(true)
    notify(null)
    try {
      const account = await apiPost<VastAccount>('/system/cloud/vast/account', credential)
      setInfo(account)
      const key = await apiPost<{ already_registered: boolean }>(
        '/system/cloud/vast/ssh-key',
        credential,
      )
      // Validated key: it is kept encrypted on the server side, so it does not have to be pasted
      // again at every session. The field is emptied right afterwards.
      if (apiKey.trim()) {
        try {
          await apiPost('/system/secrets', { name: VAST_SECRET, value: apiKey.trim() })
          setKeySaved(true)
          setApiKey('')
        } catch {
          /* vault not available: continue with the key in memory */
        }
      }
      await refreshSshKey()
      notify(
        key.already_registered
          ? t('cloud.control.setupKeyAlready')
          : t('cloud.control.setupKeyRegistered'),
      )
      await resolveMonkeyRef()
      await onSetup()
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void refreshSshKey()
    void refreshKeyStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return {
    apiKey,
    setApiKey,
    keySaved,
    info,
    loading,
    sshKey,
    refreshSshKey,
    editing,
    setEditing,
    getCredential,
    /** There is a key to use: typed now or saved in the vault. */
    credentialReady: Boolean(apiKey.trim()) || keySaved,
    setup,
    forget,
  }
}

export type VastAccountState = ReturnType<typeof useVastAccount>
