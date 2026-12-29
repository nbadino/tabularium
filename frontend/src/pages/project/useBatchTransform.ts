import type { Dispatch, SetStateAction } from 'react'
import { useEffect, useMemo, useState } from 'react'
import { batchTransformActionLabel } from '../../app/BatchTransformBanner'
import { useLiveAnnounce } from '../../app/LiveAnnouncer'
import { useI18n } from '../../i18n'
import { apiGet, apiPost } from '../../lib/api'
import type {
  BatchTransformAngle,
  BatchTransformJob,
  BatchTransformOperation,
  BatchTransformStartResponse,
  PageItem,
} from '../../lib/types'

interface UseBatchTransformOptions {
  projectId: number
  pages: PageItem[]
  setPages: Dispatch<SetStateAction<PageItem[]>>
  selected: Set<number>
  setError: (error: unknown) => void
}

export function useBatchTransform({
  projectId,
  pages,
  setPages,
  selected,
  setError,
}: UseBatchTransformOptions) {
  const { t } = useI18n()
  const announce = useLiveAnnounce()
  const [transformJob, setTransformJob] = useState<BatchTransformJob | null>(null)
  const [transformCancelling, setTransformCancelling] = useState(false)
  const [thumbVersions, setThumbVersions] = useState<Record<number, number>>({})

  useEffect(() => {
    setTransformJob(null)
    setTransformCancelling(false)
    setThumbVersions({})
  }, [projectId])

  const selectedAnnotatedCount = useMemo(() => {
    let count = 0
    for (const p of pages) {
      if (selected.has(p.id) && (p.blocks ?? 0) > 0) count += 1
    }
    return count
  }, [pages, selected])

  const transformRunning = transformJob?.status === 'running'

  const startBatchTransform = async (
    pageIds: number[],
    operation: BatchTransformOperation,
    angle: BatchTransformAngle | null,
  ) => {
    setError(null)
    setTransformCancelling(false)
    try {
      const started = await apiPost<BatchTransformStartResponse>(
        `/projects/${projectId}/pages/transform`,
        {
          page_ids: pageIds,
          operation,
          ...(angle != null ? { angle } : {}),
        },
      )
      setTransformJob({
        id: started.job_id,
        project_id: projectId,
        status: 'running',
        operation,
        angle,
        current: 0,
        total: started.total,
        transformed_ids: [],
        skipped_ids: [],
        noop_ids: [],
        failed: [],
      })
    } catch (e) {
      setError(e)
    }
  }

  const requestBatchTransform = (
    operation: BatchTransformOperation,
    angle: BatchTransformAngle | null = null,
  ) => {
    const pageIds = [...selected]
    if (pageIds.length === 0 || transformRunning) return
    void startBatchTransform(pageIds, operation, angle)
  }

  const cancelBatchTransform = async () => {
    if (!transformJob || transformJob.status !== 'running' || transformCancelling) return
    setTransformCancelling(true)
    try {
      await apiPost(`/projects/${projectId}/pages/transform/${transformJob.id}/cancel`)
    } catch (e) {
      setError(e)
      setTransformCancelling(false)
    }
  }

  useEffect(() => {
    if (!transformJob || transformJob.status !== 'running') return
    let alive = true
    let timer: number | undefined
    const jobId = transformJob.id
    const poll = async () => {
      try {
        const next = await apiGet<BatchTransformJob>(
          `/projects/${projectId}/pages/transform/${jobId}`,
        )
        if (!alive) return
        setTransformJob(next)
        if (next.status === 'running') {
          timer = window.setTimeout(() => void poll(), 350)
          return
        }
        setTransformCancelling(false)
        if (next.transformed_ids.length > 0) {
          const stamp = Date.now()
          setThumbVersions((cur) => {
            const updated = { ...cur }
            for (const id of next.transformed_ids) {
              updated[id] = (cur[id] ?? 0) >= stamp ? cur[id] + 1 : stamp
            }
            return updated
          })
          apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)
            .then((r) => {
              if (alive) setPages(r.items)
            })
            .catch(() => {})
        }
        const action = batchTransformActionLabel(next.operation, next.angle, t)
        const headline =
          next.status === 'failed'
            ? t('batchTransform.failedHeadline', { action })
            : next.status === 'cancelled' || next.cancelled
              ? t('batchTransform.cancelledHeadline', { action })
              : t('batchTransform.doneHeadline', { action })
        announce(headline)
      } catch (e) {
        if (!alive) return
        setError(e)
        setTransformCancelling(false)
        setTransformJob((cur) => (cur && cur.id === jobId ? null : cur))
      }
    }
    timer = window.setTimeout(() => void poll(), 200)
    return () => {
      alive = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [transformJob?.id, transformJob?.status, projectId, announce, t])

  return {
    transformJob,
    transformCancelling,
    transformRunning,
    thumbVersions,
    selectedAnnotatedCount,
    requestBatchTransform,
    cancelBatchTransform,
    dismissTransform: () => setTransformJob(null),
  }
}
