/**
 * The recognition run being reviewed (`?run=`), followed while it is still going.
 *
 * A bulk run is persistent and the backend saves every block as soon as it is emitted. The Studio
 * observes the same resource, so "See in the studio" is a live surface even with a page still
 * being processed.
 */
import { useEffect } from 'react'
import { useSearchParams } from 'react-router'
import { apiGet } from '../lib/api'
import type { RecognitionRun } from '../lib/types'
import type { LivePrefillOutput } from './types'
import type { OpenPage } from './useOpenPage'

const POLL_MS = 1200

/** `?run=` in the URL: the recognition whose pages are being reviewed. */
export function useRequestedRun(): number | null {
  return Number(useSearchParams()[0].get('run')) || null
}

/** The run arrives without raw output (it weighed megabytes) except for the page asked for. */
export function fetchRun(projectId: number, runId: number, pageId: number | null): Promise<RecognitionRun> {
  return apiGet<RecognitionRun>(`/projects/${projectId}/recognition-runs/${runId}${pageId ? `?result_page=${pageId}` : ''}`)
}

function outputOf(run: RecognitionRun, pageId: number): LivePrefillOutput | null {
  const item = run.items?.find((candidate) => candidate.page_id === pageId)
  const text = (item?.result?.blocks ?? [])
    .map((block) => {
      const label = String(block.label ?? block.kind ?? '').trim()
      const content = String(block.content ?? '').trim()
      return content ? (label ? `[${label}]\n${content}` : content) : label
    })
    .filter(Boolean)
    .join('\n\n')
  return text ? { phase: item?.state === 'finished' ? 'completed' : 'streaming', text } : null
}

export function useReviewRun(
  { page, reviewRun, setReviewRun }: Pick<OpenPage, 'page' | 'reviewRun' | 'setReviewRun'>,
  setLiveOutput: (output: LivePrefillOutput | null) => void,
): void {
  const requestedRun = useRequestedRun()
  useEffect(() => {
    if (!reviewRun || !requestedRun || !page) return
    let stopped = false
    setLiveOutput(outputOf(reviewRun, page.id))
    const tick = async () => {
      try {
        const next = await fetchRun(reviewRun.project_id, reviewRun.id, page.id)
        if (stopped) return
        setReviewRun(next)
        setLiveOutput(outputOf(next, page.id))
      } catch {
        // The canvas stays usable even during a short interruption of the polling; the saved
        // result will reappear at the next tick.
      }
    }
    void tick()
    const alive = reviewRun.state === 'queued' || reviewRun.state === 'running'
    const timer = alive ? window.setInterval(() => void tick(), POLL_MS) : undefined
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [reviewRun?.id, reviewRun?.state, page?.id, requestedRun])
}
