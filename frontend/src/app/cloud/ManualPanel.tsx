import { useState } from 'react'
import { useI18n } from '../../i18n'
import { requireInferenceConnection, saveInferenceToBackend, useInference } from '../inference'
import { ErrorNotice, Field } from '../ui'
import type { ProviderPanelProps } from './CloudSetup'
import { ProviderSection } from './ProviderSection'

/**
 * Endpoint and model id of the OpenCode gateway for Gemini 4 Argon. They mirror
 * `backend/app/services/opencode_gateway.py`: they are a convenient prefill, not a truth — the
 * endpoint can still be edited by hand. The backend reads the key from opencode's store, so it is
 * not shown here.
 */
const OPENCODE_ARGON_URL = 'https://opencode.ai/inference/go/google/v1beta'
const OPENCODE_ARGON_MODEL = 'gemini-4-argon'

/** Any endpoint already running somewhere, given by hand. */
export function ManualPanel({ adapterId, modelLabel, onSaved }: ProviderPanelProps) {
  const { t } = useI18n()
  const inf = useInference()
  const argon = adapterId === 'gemini-argon'
  const [url, setUrl] = useState(argon ? OPENCODE_ARGON_URL : inf.url)
  const [model, setModel] = useState(argon ? OPENCODE_ARGON_MODEL : modelLabel || inf.model)
  const [apiKey, setApiKey] = useState(argon ? '' : inf.apiKey)
  const [error, setError] = useState<unknown>(null)

  const save = async () => {
    setError(null)
    try {
      const connection = {
        enabled: true,
        url,
        model,
        apiKey,
        adapterId,
      }
      await requireInferenceConnection(connection)
      await saveInferenceToBackend(connection)
      onSaved()
    } catch (e) {
      setError(e)
    }
  }

  return (
    <ProviderSection tab={t('cloud.control.tabManual')}>
      <div className="space-y-3">
        <p className="text-[12px] text-[color:var(--color-ink-2)]">
          {t('cloud.control.manualBody')}
        </p>
        {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field label={t('cloud.control.urlLabel')} hint={t('cloud.control.urlHint')}>
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://<POD_ID>-8888.proxy.runpod.net/v1"
                className="fld fld-mono"
              />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label={t('cloud.card.modelLabel')} hint={t('cloud.card.modelHint')}>
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="Unlimited-OCR-2"
                className="fld fld-mono"
              />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label={t('cloud.control.directKeyLabel')}>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={t('cloud.control.directKeyPlaceholder')}
                className="fld fld-mono"
              />
            </Field>
          </div>
          <div className="flex justify-end sm:col-span-2">
            <button type="button" onClick={() => void save()} className="btn btn-primary">
              {t('cloud.control.saveApply')}
            </button>
          </div>
        </div>
      </div>
    </ProviderSection>
  )
}
