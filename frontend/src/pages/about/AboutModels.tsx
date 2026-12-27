/** The built-in models and how each one runs on the chosen hardware, as the backend derives it. */
import { useEffect, useState } from 'react'
import { ErrorNotice, SkeletonLines } from '../../app/ui'
import { useI18n } from '../../i18n'
import { apiGet } from '../../lib/api'

type Place = 'nvidia' | 'apple' | 'rented'
type Runs = 'vllm' | 'sglang' | 'mlx' | 'onnxruntime' | 'hosted' | 'rented' | 'unavailable'
type Training = 'verified' | 'experimental' | 'planned' | 'unavailable'

/** One row of `GET /api/models/support` (backend `services/model_support.py`). */
export type ModelSupport = {
  adapter_id: string
  display_name: string
  training: Training
} & Record<Place, Runs>

const PLACES: readonly Place[] = ['nvidia', 'apple', 'rented']
/** Product names, the same in every language; the other values are worded by the dictionary. */
const RUNTIMES: Partial<Record<Runs, string>> = {
  vllm: 'vLLM',
  sglang: 'SGLang',
  mlx: 'MLX',
  onnxruntime: 'ONNX Runtime',
}

export function AboutModels() {
  const { t } = useI18n()
  const [models, setModels] = useState<ModelSupport[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [place, setPlace] = useState<Place>('nvidia')

  useEffect(() => {
    let alive = true
    apiGet<{ items: ModelSupport[] }>('/models/support')
      .then((r) => alive && setModels(r.items))
      .catch((e) => alive && setError(e))
    return () => {
      alive = false
    }
  }, [])

  return (
    <section className="about-w about-models" id="models">
      <h2>{t('about.models')}</h2>
      <p className="about-lead">{t('about.modelsBody')}</p>
      {error != null && <ErrorNotice error={error} />}
      {!models && error == null && <SkeletonLines label={t('app.loadingModule')} />}
      {models && (
        <>
          <div className="about-bar">
            <div className="about-seg" role="group" aria-label={t('about.hardware')}>
              {PLACES.map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={p === place}
                  onClick={() => setPlace(p)}
                >
                  {t(`about.${p}`)}
                </button>
              ))}
            </div>
            <p role="status">
              {t('about.count', {
                ok: models.filter((m) => m[place] !== 'unavailable').length,
                all: models.length,
              })}
              {place !== 'apple' && ` ${t('about.countCustom')}`}
            </p>
          </div>
          <ul>
            {models.map((m) => (
              <li key={m.adapter_id} data-off={m[place] === 'unavailable' || undefined}>
                <span>
                  <b>{m.display_name}</b>
                  {m.training !== 'unavailable' && (
                    <small>{t(`about.training.${m.training}`)}</small>
                  )}
                </span>
                <small>{RUNTIMES[m[place]] ?? t(`about.runs.${m[place]}`)}</small>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
