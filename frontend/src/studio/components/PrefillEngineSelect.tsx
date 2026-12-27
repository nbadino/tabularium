/** The engine of the prefill, in its dialog: which ones exist and why one cannot be chosen. */
import { Link } from 'react-router'
import { useInference } from '../../app/inference'
import { useModelNames } from '../../app/models/names'
import { useI18n } from '../../i18n'
import type { PrefillEngine, PrefillEngineChoice } from '../usePrefillEngines'

export default function PrefillEngineSelect({
  engine,
  setEngine,
  engines,
  disabled,
}: PrefillEngineChoice & { disabled: boolean }) {
  const { t } = useI18n()
  const inf = useInference()
  const nameOf = useModelNames()
  const model = engines?.model
  const native = t('annotate.prefillEngineModelNative')
  const offline = Boolean(model && !model.available)
  const unsupported = model?.supports_native === false

  const modelText = !inf.enabled
    ? `${native} — ${t('annotate.gpuOff')}`
    : offline
      ? t('annotate.prefillEngineModelOff')
      : unsupported
        ? `${native} — ${t('annotate.prefillModeUnsupported')}`
        : `${native} — ${nameOf(model?.adapter_id ?? inf.adapterId) ?? inf.model} (${(model?.is_cloud ?? inf.isCloud) ? 'Cloud' : 'GPU'})`

  return (
    <div>
      <label className="block">
        <span className="lbl">{t('annotate.prefillEngine')}</span>
        <select
          value={engine}
          onChange={(e) => setEngine(e.target.value as PrefillEngine)}
          disabled={disabled}
          aria-label={t('annotate.prefillEngine')}
          className="fld !w-auto text-xs"
        >
          <option value="off">{t('annotate.prefillOff')}</option>
          <option value="ocr">{t('annotate.prefillEngineOcr')} (CPU)</option>
          <option value="model-native" disabled={!inf.enabled || offline || unsupported}>
            {modelText}
          </option>
        </select>
      </label>
      {(!inf.enabled || offline) && (
        <p className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">
          {t('recognition.activeModelUnavailableHint')}{' '}
          <Link to="/modelli" className="font-semibold underline underline-offset-2">
            {t('recognition.configureInModels')}
          </Link>
        </p>
      )}
    </div>
  )
}
