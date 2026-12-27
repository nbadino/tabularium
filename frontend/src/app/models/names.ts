/**
 * A model's name as the user knows it.
 *
 * The backend records the *served* name (`mlx-community/Qwen3-VL-8B-Instruct-4bit`,
 * `MonkeyOCRv2`): it is what the endpoint wants to be asked for, not what the library shows. The
 * global indicator and the lists of jobs printed it as it was, and the same model had two names
 * two screens apart. Here the adapter goes back to its catalog name.
 */
import { useEffect, useState } from 'react'
import { t } from '../../i18n'
import type { RecognitionRun } from '../../lib/types'
import { fetchModelRegistry, type ModelItem, readStoredModelRegistry } from './registry'

export type ModelNameOf = (adapterId: string | null | undefined) => string | null

export function useModelNames(): ModelNameOf {
  const [items, setItems] = useState<ModelItem[]>(readStoredModelRegistry)
  useEffect(() => {
    let alive = true
    fetchModelRegistry(false)
      .then((next) => alive && setItems(next))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  return (adapterId) => items.find((m) => m.adapter_id === adapterId)?.display_name ?? null
}

/** Whether a model reads whole documents (catalog flag `document_parsing`). */
export function useReadsDocuments(): (adapterId: string | null | undefined) => boolean {
  const [items, setItems] = useState<ModelItem[]>(readStoredModelRegistry)
  useEffect(() => {
    let alive = true
    fetchModelRegistry(false)
      .then((next) => alive && setItems(next))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  return (adapterId) => !!items.find((m) => m.adapter_id === adapterId)?.document_parsing
}

/** Title of a job: the OCR engine is called that, a model by its name. */
export function runTitle(
  run: Pick<RecognitionRun, 'engine' | 'adapter_id' | 'model_name'>,
  nameOf: ModelNameOf,
): string {
  if (run.engine === 'ocr') {
    return run.model_name
      ? `${t('recognition.localOcr')} · ${run.model_name}`
      : t('recognition.localOcr')
  }
  return nameOf(run.adapter_id) ?? run.model_name ?? t('recognition.servedModel')
}
