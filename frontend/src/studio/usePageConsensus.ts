/**
 * The model comparison of the open page, as the server has it: the readings, the areas settled by
 * anyone on the project and the shared history of the decisions (who, what, when, why). Every
 * browser agrees because all of it comes from there.
 *
 * What the person does with it is in `useConsensusReview`.
 */
import { useEffect, useRef, useState } from 'react'
import { onConsensusDecision } from '../app/live'
import { apiGet, apiPost } from '../lib/api'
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
async function fetchConsensus(pageId: number, projectId: number | ''): Promise<PageConsensus> {
  const out = await apiGet<PageConsensus>(`/pages/${pageId}/consensus`)
  if (out.comparison || projectId === '') return out
  const runs = await apiGet<{ items: ConsensusRunRef[] }>(
    `/projects/${projectId}/consensus-runs`,
  ).catch(() => ({ items: [] }))
  const follow = activeRunToFollow(out, runs.items ?? [])
  if (follow == null) return out
  const current = await apiGet<PageConsensus>(`/pages/${pageId}/consensus?run_id=${follow}`).catch(
    () => null,
  )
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
  const [consensus, setConsensus] = useState<PageConsensus | null>(null)
  const [loading, setLoading] = useState(false)
  const [resolved, setResolved] = useState<Set<number>>(() => new Set())
  const [decisions, setDecisions] = useState<ConsensusDecision[]>([])

  // The comparison is read even with the mode off: the content says the page has one.
  useEffect(() => {
    setConsensus(null)
    if (!page) return
    let alive = true
    let timer: number | undefined
    const load = async () => {
      setLoading(true)
      try {
        const out = await fetchConsensus(page.id, projectId)
        if (!alive) return
        setConsensus(out)
        // Keep following while a model is still working on this page.
        if (out.models.some((m) => m.state === 'queued' || m.state === 'running'))
          timer = window.setTimeout(() => void load(), FOLLOW_MS)
      } catch (e) {
        if (alive) onError(e)
      } finally {
        if (alive) setLoading(false)
      }
    }
    void load()
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [page?.id, projectId])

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
