import { useState } from 'react'
import { useI18n } from '../../i18n'
import { apiPost } from '../../lib/api'
import { useConfirm } from '../confirm'
import { requireInferenceConnection, saveInferenceToBackend } from '../inference'
import { ErrorNotice, Field } from '../ui'
import type { ProviderPanelProps } from './CloudSetup'
import { CommandBox } from './CommandBox'
import { type PodAction, PodList } from './PodList'
import { ProviderSection } from './ProviderSection'
import type { RentedInstance } from './types'

const SETUP_COMMAND =
  'export MONKEYOCR_REF=VERIFIED_MONKEYOCR_COMMIT_OR_TAG; export TABULARIUM_REF=VERIFIED_TABULARIUM_COMMIT_OR_TAG; export TABULARIUM_SERVER_API_KEY=SERVER_TOKEN; curl -fsSL "https://raw.githubusercontent.com/nbadino/tabularium/${TABULARIUM_REF}/scripts/cloud/setup_cloud_vllm.sh" | bash -s -- --port 8888 --ref "$MONKEYOCR_REF"'

/** RunPod: the Pods already rented on the account, reached through RunPod's own proxy. */
export function RunpodPanel({ adapterId, modelLabel }: ProviderPanelProps) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const [apiKey, setApiKey] = useState('')
  const [pods, setPods] = useState<RentedInstance[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)

  const load = async () => {
    if (!apiKey.trim()) {
      setNotice(t('cloud.control.missingKey'))
      return
    }
    setBusy(true)
    setNotice(null)
    setError(null)
    try {
      const res = await apiPost<{ items: RentedInstance[] }>('/system/cloud/runpod/pods', {
        api_key: apiKey.trim(),
      })
      setPods(res.items)
      setNotice(
        res.items.length === 0
          ? t('cloud.control.noneFound')
          : t('cloud.control.found', { count: res.items.length }),
      )
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const control = async (podId: number | string, action: PodAction) => {
    if (action === 'delete') {
      const ok = await confirm({
        title: t('cloud.control.deleteResourceTitle'),
        message: t('cloud.control.deleteResourceConfirm', { id: String(podId) }),
        acceptLabel: t('cloud.control.deleteResourceTitle'),
      })
      if (!ok) return
    }
    setBusy(true)
    setError(null)
    try {
      await apiPost('/system/cloud/runpod/control', {
        api_key: apiKey.trim(),
        pod_id: podId,
        action,
      })
      setNotice(
        t('cloud.control.commandSent', {
          action:
            action === 'start'
              ? t('cloud.control.actionStart')
              : action === 'stop'
                ? t('cloud.control.actionPause')
                : t('cloud.control.actionDelete'),
        }),
      )
      await load()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const activate = async (pod: RentedInstance) => {
    const url = `https://${pod.id}-8888.proxy.runpod.net/v1`
    setError(null)
    try {
      await requireInferenceConnection({
        url,
        model: modelLabel,
        apiKey: apiKey.trim() || undefined,
        adapterId,
      })
      await saveInferenceToBackend({
        enabled: true,
        url,
        model: modelLabel,
        apiKey: apiKey.trim() || undefined,
        adapterId,
      })
      setNotice(t('cloud.control.runpodProxySet', { url }))
    } catch (e) {
      setError(e)
    }
  }

  return (
    <ProviderSection tab={t('cloud.control.tabRunpod')}>
      <div className="space-y-3">
        <p className="text-[12px] text-[color:var(--color-ink-2)]">
          {t('cloud.control.runpodBody')}
        </p>

        <div className="border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet-dim)] p-2 text-[12px]">
          <span className="lbl">{t('cloud.control.modelLabel')}</span>
          <div className="mt-1 font-semibold">{modelLabel}</div>
          <p className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">
            {t('cloud.control.guidedModelHint')}
          </p>
        </div>

        {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
        {notice && (
          <div className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px]">
            {notice}
          </div>
        )}

        <div className="flex gap-2">
          <div className="flex-1">
            <Field
              label={t('cloud.control.runpodKeyLabel')}
              hint={t('cloud.control.runpodKeyHint')}
            >
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={t('cloud.control.apiKeyPlaceholder')}
                className="fld fld-mono"
              />
            </Field>
          </div>
          <div className="flex items-end">
            <button
              type="button"
              onClick={() => void load()}
              disabled={busy}
              className="btn btn-primary"
            >
              {busy ? t('cloud.control.loading') : t('cloud.control.load')}
            </button>
          </div>
        </div>

        {pods.length > 0 && (
          <PodList
            pods={pods}
            busy={busy}
            onUse={(pod) => void activate(pod)}
            onControl={(id, action) => void control(id, action)}
          />
        )}

        <details>
          <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
            {t('cloud.control.runpodSetupTitle')}
          </summary>
          <div className="mt-2 space-y-2 text-[12px] text-[color:var(--color-ink-2)]">
            <p>{t('cloud.control.runpodSetupBody')}</p>
            <CommandBox command={SETUP_COMMAND} />
          </div>
        </details>
      </div>
    </ProviderSection>
  )
}
