/**
 * The recognition run being reviewed (`?run=`), followed while it is still going.
 *
 * A bulk run is persistent and the backend saves every block as soon as it is emitted. The Studio
 * observes the same resource, so "See in the studio" is a live surface even with a page still
 * being processed.
 */

import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useSearchParams } from 'react-router'
import { apiGet } from '../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { RecognitionRun } from '../lib/types'
import type { LivePrefillOutput } from './types'
import type { OpenPage } from './useOpenPage'

const POLL_MS = 1200

/** `?run=` in the URL: the recognition whose pages are being reviewed. */
export function useRequestedRun(): number | null {
  return Number(useSearchParams()[0].get('run')) || null
}

/** The run arrives without raw output (it weighed megabytes) except for the page asked for. */
export function fetchRun(
  projectId: number,
  runId: number,
  pageId: number | null,
  signal?: AbortSignal,
): Promise<RecognitionRun> {
  return apiGet<RecognitionRun>(
    `/projects/${projectId}/recognition-runs/${runId}${pageId ? `?result_page=${pageId}` : ''}`,
    signal ? { signal } : undefined,
  )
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
  const enabled = Boolean(reviewRun && requestedRun && page)

  useEffect(() => {
    if (!reviewRun || !requestedRun || !page) return
    setLiveOutput(outputOf(reviewRun, page.id))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewRun?.id, page?.id, requestedRun])

  const query = useQuery({
    queryKey: queryKeys.recognitionRun(
      reviewRun?.project_id ?? 0,
      reviewRun?.id ?? 0,
      page?.id ?? null,
    ),
    enabled,
    queryFn: ({ signal }) => fetchRun(reviewRun!.project_id, reviewRun!.id, page!.id, signal),
    refetchInterval: (q) => {
      const latest = q.state.data ?? reviewRun
      return latest && (latest.state === 'queued' || latest.state === 'running') ? POLL_MS : false
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    if (!query.data || !page) return
    setReviewRun(query.data)
    setLiveOutput(outputOf(query.data, page.id))
  }, [query.data, page, setReviewRun, setLiveOutput])
}
