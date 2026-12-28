/**
 * The model comparison of the open page, as the server has it: the readings, the areas settled by
 * anyone on the project and the shared history of the decisions (who, what, when, why). Every
 * browser agrees because all of it comes from there.
 *
 * What the person does with it is in `useConsensusReview`.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { onConsensusDecision } from '../app/live'
import { apiGet, apiPost } from '../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { PageItem } from '../lib/types'
import {
  activeRunToFollow,
  type ConsensusDecision,
  type ConsensusRunRef,
  type DecisionResult,
  type DecisionsOut,
  type PageConsensus,
  pageInRun,
} from './consensus'

const FOLLOW_MS = 3000

/**
 * A newer run still reading this page wins over an older one without a comparison: the content
 * then says which model is reading it instead of an old failure.
 */
async function fetchConsensus(
  pageId: number,
  projectId: number | '',
  signal?: AbortSignal,
): Promise<PageConsensus> {
  const opts = signal ? { signal } : undefined
  const out = await apiGet<PageConsensus>(`/pages/${pageId}/consensus`, opts)
  if (out.comparison || projectId === '') return out
  const runs = await apiGet<{ items: ConsensusRunRef[] }>(
    `/projects/${projectId}/consensus-runs`,
    opts,
  ).catch((e) => {
    if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) throw e
    return { items: [] }
  })
  const follow = activeRunToFollow(out, runs.items ?? [])
  if (follow == null) return out
  const current = await apiGet<PageConsensus>(
    `/pages/${pageId}/consensus?run_id=${follow}`,
    opts,
  ).catch((e) => {
    if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) throw e
    return null
  })
  return current && pageInRun(current) ? current : out
}

export function usePageConsensus({
  page,
  projectId,
  onError,
}: {
  page: PageItem | null
  projectId: number | ''
  onError: (error: unknown) => void
}) {
  const queryClient = useQueryClient()
  const [resolved, setResolved] = useState<Set<number>>(() => new Set())
  const [decisions, setDecisions] = useState<ConsensusDecision[]>([])
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  // The comparison is read even with the mode off: the content says the page has one.
  const queryKey = queryKeys.pageConsensus(page?.id ?? -1, projectId)
  const consensusQuery = useQuery<PageConsensus | null>({
    queryKey,
    enabled: Boolean(page),
    retry: false,
    queryFn: ({ signal }) => fetchConsensus(page!.id, projectId, signal),
    refetchInterval: (query) => {
      if (query.state.status === 'error') return false
      return query.state.data?.models.some((m) => m.state === 'queued' || m.state === 'running')
        ? FOLLOW_MS
        : false
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  const consensus = consensusQuery.data ?? null
  /** Replaces what is known of the open page; a read already on its way must not undo it. */
  const setConsensus = async (next: PageConsensus | null) => {
    await queryClient.cancelQueries({ queryKey })
    queryClient.setQueryData(queryKey, next)
  }

  useEffect(() => {
    if (page && consensusQuery.errorUpdatedAt > consensusQuery.dataUpdatedAt) {
      onErrorRef.current(consensusQuery.error)
    }
  }, [page?.id, consensusQuery.dataUpdatedAt, consensusQuery.error, consensusQuery.errorUpdatedAt])

  const loading = Boolean(page) && consensusQuery.isFetching

  useEffect(() => {
    setResolved(new Set(consensus?.resolved ?? []))
  }, [consensus])

  // The history follows the page and its run; a decision anyone records (a live
  // event, our own included) reads it again with the areas settled.
  const runId = consensus?.run_id ?? null
  const shown = useRef<string | null>(null)
  const loadDecisions = async (pageId: number, run: number) => {
    const out = await apiGet<DecisionsOut>(`/pages/${pageId}/consensus/decisions?run_id=${run}`)
    if (shown.current !== `${pageId}:${run}`) return
    setDecisions(out.items)
    setResolved(new Set(out.resolved))
  }
  const refreshDecisions = () => {
    // The history is a help: without it the comparison still works.
    if (page && runId != null) void loadDecisions(page.id, runId).catch(() => {})
  }
  useEffect(() => {
    setDecisions([])
    if (!page || runId == null) {
      shown.current = null
      return
    }
    const pageId = page.id
    shown.current = `${pageId}:${runId}`
    refreshDecisions()
    return onConsensusDecision((ev) => {
      if (ev.pageId !== pageId || (ev.runId != null && ev.runId !== runId)) return
      void loadDecisions(pageId, runId).catch(() => {})
    })
  }, [page?.id, runId])

  return {
    consensus,
    setConsensus,
    loading,
    resolved,
    setResolved,
    decisions,
    refreshDecisions,
    /**
     * Records a decision for everyone on the page; the local change is already applied. False
     * when it was not saved (the error is shown).
     */
    record: async (body: Record<string, unknown>): Promise<boolean> => {
      if (!page || runId == null) return false
      const pageId = page.id
      try {
        const out = await apiPost<DecisionResult>(`/pages/${pageId}/consensus/decisions`, {
          run_id: runId,
          ...body,
        })
        if (shown.current === `${pageId}:${runId}`) setResolved(new Set(out.resolved))
        refreshDecisions()
        return true
      } catch (e) {
        onError(e)
        return false
      }
    },
  }
}
