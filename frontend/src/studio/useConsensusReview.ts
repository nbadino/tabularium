/**
 * Settling the model comparison: it replaces nothing by itself, it paints the disagreement over
 * the user's blocks, which stay editable, and each disputed area can be settled — a model's
 * reading, delete, keep — with the mouse or the keyboard.
 */
import { useEffect, useMemo, useState } from 'react'
import { useConfirm } from '../app/confirm'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { bboxPoints } from '../lib/coords'
import type { PageItem } from '../lib/types'
import type { ConsensusActions } from './components/ConsensusPane'
import {
  type AdoptResult,
  boxOf,
  type ConsensusCluster,
  type ConsensusDecision,
  type ConsensusView,
  type DecisionResult,
  isTableCluster,
  type MineItem,
  mineFor,
  nextOpen,
  type PageConsensus,
  partsOf,
} from './consensus'
import type { DraftActions } from './useDraftActions'
import type { OpenPage } from './useOpenPage'
import type { PageBlocks } from './usePageBlocks'
import { usePageConsensus } from './usePageConsensus'
import type { RemoteChanges } from './useRemoteChanges'
import { matchStudioShortcut, useStudioShortcuts } from './useStudioShortcuts'

/** The row of the panel that shows one of the user's readings. */
const rowOf = (item: MineItem) => (item.kind === 'block' ? item.id : `draft-${item.id}`)

function scrollToElement(id: string): void {
  document.getElementById(id)?.scrollIntoView?.({ block: 'nearest' })
}

export function useConsensusReview({
  open,
  blocks,
  drafts,
  remote,
  onRemoved,
  onError,
}: {
  open: Pick<OpenPage, 'page' | 'projectId' | 'ratio' | 'pageIdRef'>
  blocks: PageBlocks
  drafts: DraftActions
  remote: Pick<RemoteChanges, 'adopt'>
  /** Blocks were deleted: the page offers to undo, naming what went. */
  onRemoved: (what: string, step: number) => void
  onError: (error: unknown) => void
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const { page, projectId, ratio } = open
  const { ann } = blocks
  const {
    consensus,
    setConsensus,
    loading,
    resolved,
    setResolved,
    decisions,
    refreshDecisions,
    record,
  } = usePageConsensus({ page, projectId, onError })
  const [on, setOn] = useState(
    () => new URLSearchParams(window.location.search).get('consensus') === '1',
  )
  const [view, setView] = useState<ConsensusView>('disagreement')
  const [selected, setSelected] = useState<number | null>(null)
  useEffect(() => setSelected(null), [page?.id, projectId])
  const close = () => {
    setOn(false)
    setSelected(null)
  }
  /** The page's blocks were all replaced: the comparison no longer speaks of them. */
  const drop = () => {
    void setConsensus(null)
    close()
  }
  /** Read the comparison again after the page changed on the server; it may be gone. */
  const reload = async (p: PageItem) => {
    const latest = await apiGet<PageConsensus>(`/pages/${p.id}/consensus`).catch(() => null)
    if (!latest || open.pageIdRef.current !== p.id) return
    void setConsensus(latest)
    if (!latest.comparison) close()
  }

  // --- the user's own reading of each area --------------------------------------
  const clusters = consensus?.comparison?.clusters ?? []
  const mineItems = useMemo<MineItem[]>(
    () => [
      ...[...ann.blocks]
        .sort(
          (a, b) =>
            (a.orderIdx ?? Number.MAX_SAFE_INTEGER) - (b.orderIdx ?? Number.MAX_SAFE_INTEGER),
        )
        .filter((b) => b.points.length >= 2)
        .map((b): MineItem => {
          const bb = bboxPoints(b.points)
          return {
            kind: 'block',
            id: b.id,
            label: b.label,
            content: b.content,
            box: [bb.x / ratio, bb.y / ratio, (bb.x + bb.w) / ratio, (bb.y + bb.h) / ratio],
          }
        }),
      ...blocks.drafts
        .filter((d) => (d.points?.length ?? 0) >= 2)
        .map(
          (d): MineItem => ({
            kind: 'draft',
            id: String(d.serverId),
            label: d.label,
            content: d.content,
            box: boxOf(d.points!),
          }),
        ),
    ],
    [ann.blocks, blocks.drafts, ratio],
  )
  const mineByCluster = useMemo(
    () => new Map(clusters.map((cluster) => [cluster.id, mineFor(cluster, mineItems)])),
    [clusters, mineItems],
  )
  const mineOf = (id: number) => mineByCluster.get(id) ?? []

  // Each of the user's rows shows the verdict of the area it reads; the detail goes
  // under the first row of the area (several rows: the area was segmented differently).
  const clusterOfRow = new Map<string, ConsensusCluster>()
  for (const cluster of clusters) {
    for (const item of mineOf(cluster.id)) {
      if (!clusterOfRow.has(rowOf(item))) clusterOfRow.set(rowOf(item), cluster)
    }
  }

  // --- moving between the areas ---------------------------------------------------
  /** Selects an area in the panel and the user's block reading it on the canvas. */
  const select = (id: number | null) => {
    setSelected(id)
    const mine = id == null ? [] : mineOf(id)
    ann.setSelectedId(mine.find((item) => item.kind === 'block')?.id ?? null)
    if (id == null) return
    // The detail opens under the area's first row: bring it into view once drawn.
    const target = mine[0] ? `content-row-${rowOf(mine[0])}` : `consensus-area-${id}`
    window.requestAnimationFrame(() => scrollToElement(target))
  }
  const mark = (cluster: number, settled: boolean) => {
    setResolved((prev) => {
      const next = new Set(prev)
      if (settled) next.add(cluster)
      else next.delete(cluster)
      return next
    })
  }
  /** The area is settled: on to the next one still open. */
  const advance = (cluster: number) => {
    mark(cluster, true)
    select(nextOpen(clusters, new Set([...resolved, cluster]), cluster))
  }

  // --- settling an area -------------------------------------------------------------
  /** The block's server id for a decision (a revert writes there); a block not saved yet keeps its local id. */
  const decisionId = (item: MineItem) =>
    item.kind === 'draft'
      ? item.id
      : String(ann.blocks.find((b) => b.id === item.id)?.serverId ?? item.id)
  const asDecision = (mine: MineItem[]) => ({
    blocks: mine.map((item) => ({
      id: decisionId(item),
      label: item.label,
      content: item.content,
    })),
  })

  const applyReading = (cluster: ConsensusCluster, model: string) => {
    if (!consensus) return
    const parts = partsOf(consensus, cluster, model)
    const mine = mineOf(cluster.id)
    if (parts.length === 0 || isTableCluster(consensus, cluster, mine)) return
    const sameShape = mine.length === 1 && parts.length === 1
    void record({
      kind: 'use_model',
      cluster_id: cluster.id,
      model_key: model,
      before: asDecision(mine),
      after: {
        blocks: parts.map((part) => ({
          ...(sameShape ? { id: decisionId(mine[0]) } : {}),
          label: part.label,
          content: part.content,
        })),
      },
    })
    if (sameShape) {
      // Same area, one block each: the model's text and class, the user's box.
      const [item] = mine
      const [part] = parts
      if (item.kind === 'block')
        ann.applyReading({ patch: [{ id: item.id, label: part.label, content: part.content }] })
      else {
        drafts.setContent(Number(item.id), part.content)
        if (item.label !== part.label) void drafts.setLabel(Number(item.id), part.label)
      }
    } else {
      // Missing, or segmented differently: the model's blocks take the place of the user's.
      for (const item of mine) if (item.kind === 'draft') void drafts.reject(Number(item.id))
      ann.applyReading({
        remove: mine.filter((item) => item.kind === 'block').map((item) => item.id),
        add: parts.map((part) => {
          const [x1, y1, x2, y2] = boxOf(part.points)
          return {
            label: part.label,
            content: part.content,
            points: [
              { x: x1 * ratio, y: y1 * ratio },
              { x: x2 * ratio, y: y2 * ratio },
            ],
          }
        }),
      })
    }
    advance(cluster.id)
  }

  const removeMine = (cluster: ConsensusCluster) => {
    const mine = mineOf(cluster.id)
    if (mine.length === 0) return
    void record({ kind: 'removed', cluster_id: cluster.id, before: asDecision(mine) })
    for (const item of mine) if (item.kind === 'draft') void drafts.reject(Number(item.id))
    const removed = mine.filter((item) => item.kind === 'block')
    if (removed.length) {
      const step = ann.applyReading({ remove: removed.map((item) => item.id) })
      onRemoved(
        removed.length === 1 ? removed[0].label : tn('consensus.removedBlocks', removed.length),
        step,
      )
    }
    advance(cluster.id)
  }

  const toggleResolved = (cluster: ConsensusCluster) => {
    const settled = resolved.has(cluster.id)
    void record({ kind: settled ? 'reopened' : 'resolved', cluster_id: cluster.id })
    if (settled) mark(cluster.id, false)
    else advance(cluster.id)
  }

  // --- a model's reading taken as the page's drafts ---------------------------------
  /** The model's whole reading: the comparison doubles as the recognition. */
  const adoptModel = async (key: string) => {
    if (!page || projectId === '' || consensus?.run_id == null) return
    const name = consensus.models.find((m) => m.key === key)?.name ?? key
    if (
      !(await confirm({
        title: t('consensus.adoptTitle'),
        message: t('consensus.adoptConfirm', { name }),
        acceptLabel: t('consensus.adoptAccept'),
      }))
    )
      return
    onError(null)
    try {
      await blocks.flush()
      const url = `/projects/${projectId}/consensus-runs/${consensus.run_id}/adopt`
      let out = await apiPost<AdoptResult>(url, { model_key: key, page_ids: [page.id] })
      const human = out.skipped.find((item) => item.reason === 'human_work')
      if (human) {
        if (
          !(await confirm({
            title: t('consensus.adoptTitle'),
            message: tn('consensus.adoptHumanConfirm', human.blocks, { name }),
            acceptLabel: t('consensus.adoptReplace'),
          }))
        )
          return
        out = await apiPost<AdoptResult>(url, {
          model_key: key,
          page_ids: [page.id],
          replace_human: true,
        })
      }
      if (out.written.length) await blocks.apply(page, ratio)
      refreshDecisions()
    } catch (e) {
      onError(e)
    }
  }

  /** A table only the models read becomes a draft of the page, ready for the table editor. */
  const addModelBlock = async (cluster: ConsensusCluster, key: string) => {
    if (!page || projectId === '' || consensus?.run_id == null) return
    const index =
      cluster.parts?.[key]?.find((i) => consensus.outputs[key]?.[i]?.label === 'Table') ??
      cluster.parts?.[key]?.[0]
    if (index == null) return
    onError(null)
    try {
      await blocks.flush()
      const out = await apiPost<{ block_id: number }>(
        `/projects/${projectId}/consensus-runs/${consensus.run_id}/adopt-block`,
        { model_key: key, page_id: page.id, index },
      )
      await blocks.apply(page, ratio)
      refreshDecisions()
      setSelected(cluster.id)
      // The new draft row carries «Open the table»: bring it into view once drawn.
      window.setTimeout(() => scrollToElement(`content-row-draft-${out.block_id}`), 150)
    } catch (e) {
      onError(e)
    }
  }

  // --- the shared history -------------------------------------------------------------
  /** Takes a decision back for everyone; what it changed on the page is reloaded. */
  const revert = async (decision: ConsensusDecision, comment: string) => {
    if (!page) return
    onError(null)
    try {
      await blocks.flush()
      const out = await apiPost<DecisionResult>(
        `/pages/${page.id}/consensus/decisions/${decision.id}/revert`,
        comment ? { comment } : {},
      )
      setResolved(new Set(out.resolved))
      refreshDecisions()
      if (out.annotation_revision != null) await remote.adopt(page)
    } catch (e) {
      onError(e)
      throw e // the panel keeps the confirmation open
    }
  }
  const comment = async (text: string, aboutId: number | null) => {
    if (
      !(await record({
        kind: 'comment',
        comment: text,
        ...(aboutId != null ? { about_id: aboutId } : {}),
      }))
    ) {
      throw new Error('comment not saved') // the panel keeps the text
    }
  }

  const actions: ConsensusActions = {
    onAdopt: (key) => void adoptModel(key),
    onAddBlock: (cluster, key) => void addModelBlock(cluster, key),
    mine: (cluster) => mineOf(cluster.id),
    resolved,
    canEdit: true,
    onUse: applyReading,
    onRemove: removeMine,
    onToggleResolved: toggleResolved,
    onNext: () => select(nextOpen(clusters, resolved, selected)),
  }

  const { mode: shortcutMode } = useStudioShortcuts()

  // Keyboard of the comparison: 1–6 uses the model, X deletes one's own, A it is fine as is (or
  // reopens), N the next one to see. Never while typing. Routed through the shared shortcut mode.
  useEffect(() => {
    if (!on || !consensus?.comparison) return
    const models = consensus.comparison.models
    const onKey = (e: KeyboardEvent) => {
      if (shortcutMode === 'disabled') return
      const target = e.target
      if (
        target instanceof Element &&
        target.closest('input, textarea, select, [contenteditable="true"]')
      )
        return
      if (matchStudioShortcut(e, shortcutMode, 'n')) {
        e.preventDefault()
        actions.onNext()
        return
      }
      const cluster = clusters.find((c) => c.id === selected)
      if (!cluster) return
      const isTable = isTableCluster(consensus, cluster, mineOf(cluster.id))
      const digit = ['1', '2', '3', '4', '5', '6'].find((d) =>
        matchStudioShortcut(e, shortcutMode, d),
      )
      const model = digit ? models[Number.parseInt(digit, 10) - 1] : undefined
      if (model) {
        e.preventDefault()
        if (!isTable) applyReading(cluster, model)
      } else if (matchStudioShortcut(e, shortcutMode, 'x') && !isTable) {
        e.preventDefault()
        removeMine(cluster)
      } else if (matchStudioShortcut(e, shortcutMode, 'a')) {
        e.preventDefault()
        toggleResolved(cluster)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return {
    on,
    setOn,
    drop,
    reload,
    view,
    setView,
    consensus,
    loading,
    clusters,
    resolved,
    decisions,
    selected,
    select,
    mineOf,
    clusterOfRow: (rowId: string) => clusterOfRow.get(rowId) ?? null,
    /** The detail of an area opens under its first row only. */
    isFirstRow: (cluster: ConsensusCluster, rowId: string) =>
      mineOf(cluster.id).some((item, i) => i === 0 && rowOf(item) === rowId),
    /** A click on one's own block, with the comparison on, opens its disagreement. */
    selectFromBlock: (blockId: string) => {
      const cluster = clusterOfRow.get(blockId)
      if (on && cluster) setSelected(cluster.id)
    },
    actions,
    revert,
    comment,
  }
}

export type ConsensusReview = ReturnType<typeof useConsensusReview>
