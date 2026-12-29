/**
 * The Studio: one page, its scan on the left and its content on the right.
 *
 * This file only puts the parts together. Each responsibility has its own hook in `studio/`:
 *
 * - `useOpenPage` what is open; `useStudioNavigation` going from one page or project to another;
 * - `usePageBlocks` the blocks, the drafts and their autosave; `useDraftActions` what one does
 *   with a draft; undo and redo go through both (`useAnnotationState`);
 * - `useRemoteChanges` other people and other windows on the same page;
 * - `usePrefill` and `usePrefillEngines` the recognition; `useReviewRun` following a bulk one;
 * - `useTableGrids` the tables; `useConsensusReview` the model comparison;
 *   `usePageApproval` verifying the page; `usePanelLayout` the panes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ErrorBoundary } from '../app/ErrorBoundary'
import { useInference } from '../app/inference'
import { useLiveAnnounce } from '../app/LiveAnnouncer'
import { projectPath } from '../app/projectPaths'
import { useDocumentTitle } from '../app/routeTitles'
import { ErrorNotice } from '../app/ui'
import { tn, useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { cleanRelPath, pageLabel } from '../lib/pageLabel'
import type { BlockTagType, LabelDef } from '../lib/types'
import {
  defaultCenterRectPoints,
  insertPolygonVertex,
  removePolygonVertex,
  translateBlocksPoints,
} from '../studio/canvasGeometry'
import BlockGeometryControls from '../studio/components/BlockGeometryControls'
import {
  DeleteToast,
  DoneToast,
  PrefillNotice,
  RemoteChange,
  SaveState,
} from '../studio/components/CanvasNotices'
import { verdictTag } from '../studio/components/ConsensusPane'
import ContentPane, { defaultSourceName } from '../studio/components/ContentPane'
import { consensusContent } from '../studio/components/consensusContent'
import NewLabelDialog from '../studio/components/NewLabelDialog'
import NextPagePrompt from '../studio/components/NextPagePrompt'
import PageHistoryDrawer from '../studio/components/PageHistoryDrawer'
import PageSidebar from '../studio/components/PageSidebar'
import PageWorkControl from '../studio/components/PageWorkControl'
import PrefillDialog from '../studio/components/PrefillDialog'
import PrefillEngineSelect from '../studio/components/PrefillEngineSelect'
import SelectionActionBar from '../studio/components/SelectionActionBar'
import Splitter from '../studio/components/Splitter'
import StudioHeader, { isTeamWork, type StudioFinish } from '../studio/components/StudioHeader'
import StudioToolbar from '../studio/components/StudioToolbar'
import TransformDrawer from '../studio/components/TransformDrawer'
import { isOpen, overlayRects } from '../studio/consensus'
import { summarizePage } from '../studio/prefill'
import StudioCanvas, { type StudioCanvasActions } from '../studio/StudioCanvas'
import type { DisplayBlock } from '../studio/types'
import { useConsensusReview } from '../studio/useConsensusReview'
import { useDisplaySettings } from '../studio/useDisplaySettings'
import { useDraftActions } from '../studio/useDraftActions'
import { statusAfterWork, useOpenPage } from '../studio/useOpenPage'
import { usePageApproval } from '../studio/usePageApproval'
import { type BlockTagCreateInput, usePageBlocks } from '../studio/usePageBlocks'
import { usePageTransform } from '../studio/usePageTransform'
import { CONTENT_MIN, SIDEBAR_MAX, SIDEBAR_MIN, usePanelLayout } from '../studio/usePanelLayout'
import { usePrefill } from '../studio/usePrefill'
import { usePrefillEngines } from '../studio/usePrefillEngines'
import { useRemoteChanges } from '../studio/useRemoteChanges'
import { useReviewRun } from '../studio/useReviewRun'
import { useStudioNavigation } from '../studio/useStudioNavigation'
import { StudioShortcutsProvider } from '../studio/useStudioShortcuts'
import { useTableGrids } from '../studio/useTableGrids'
import { useToast } from '../studio/useToast'

function samePoints(a: DisplayBlock['points'], b: DisplayBlock['points']): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].x !== b[i].x || a[i].y !== b[i].y) return false
  }
  return true
}

/**
 * Keeps the previous block array reference when only text (`content`, `tags`, `comments`) changed,
 * so `StudioCanvas` and `BlockLayer` skip reconciliation during steady-state transcription typing.
 */
function sameCanvasBlocks(prev: DisplayBlock[], next: DisplayBlock[]): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (a === b) continue
    if (
      a.id !== b.id ||
      a.orderIdx !== b.orderIdx ||
      a.kind !== b.kind ||
      a.label !== b.label ||
      a.confirmed !== b.confirmed ||
      a.prefill !== b.prefill ||
      !samePoints(a.points, b.points)
    ) {
      return false
    }
  }
  return true
}

export default function AnnotationPage() {
  return (
    <StudioShortcutsProvider>
      <AnnotationStudio />
    </StudioShortcutsProvider>
  )
}

function AnnotationStudio() {
  const { t } = useI18n()
  const announce = useLiveAnnounce()
  const inf = useInference()
  const [error, setError] = useState<unknown>(null)
  const [prefillBusy, setPrefillBusy] = useState(false)
  const [showFlow, setShowFlow] = useState(false)
  const [newLabelOpen, setNewLabelOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [activeVertexIndex, setActiveVertexIndex] = useState<number | null>(null)
  const [polyDraftCount, setPolyDraftCount] = useState(0)
  const canvasActionsRef = useRef<StudioCanvasActions | null>(null)
  const deleteToast = useToast<{ label: string; count?: number; step: number }>({ timeoutMs: null })
  const labelToast = useToast<string>()
  const layout = usePanelLayout()
  const display = useDisplaySettings()

  const open = useOpenPage()
  const {
    projectId,
    pages,
    page,
    labels,
    previewUrl,
    previewSize,
    ratio,
    navBusy,
    reviewRun,
    nextTask,
  } = open
  useDocumentTitle(t('studio.title'), page ? pageLabel(page) : null)
  const busy = navBusy || prefillBusy
  const blocks = usePageBlocks({ page, ratio, labels, keyboardEnabled: !busy, onError: setError })
  const { ann } = blocks
  const reloadSums = () => open.loadSums(projectId)
  const drafts = useDraftActions({
    page,
    ratio,
    blocks,
    onTableSaved: reloadSums,
    onError: setError,
  })
  const remote = useRemoteChanges({
    page,
    ratio,
    pageIdRef: open.pageIdRef,
    blocks,
    onAdopted: (p) => review.reload(p),
    onError: setError,
  })
  const review = useConsensusReview({
    open,
    blocks,
    drafts,
    remote,
    onRemoved: (label, step) => deleteToast.show({ label, step }),
    onError: setError,
  })
  const transform = usePageTransform({
    open,
    blocks,
    onMutated: () => {
      review.drop()
      ann.clearHistory()
    },
  })
  const engines = usePrefillEngines()
  const prefill = usePrefill({
    open,
    blocks,
    engine: engines.engine,
    busy: prefillBusy,
    setBusy: setPrefillBusy,
    onReplaceAll: review.drop,
    onError: setError,
  })
  useReviewRun(open, prefill.setLiveOutput)
  const nav = useStudioNavigation({
    open,
    blocks,
    onLeavePage: () => {
      prefill.forget()
      ann.clearHistory()
      remote.dismiss()
    },
    onError: setError,
  })
  const tables = useTableGrids({
    page,
    blocks,
    remote,
    engines: engines.engines,
    onSaved: reloadSums,
  })
  const approval = usePageApproval({
    open,
    blocks,
    onDraftsAutoConfirmed: (count) =>
      labelToast.show(tn('annotate.draftsAutoConfirmedToast', count)),
    onError: setError,
  })
  const hasPendingDrafts = useMemo(() => {
    const confirmed = new Set(ann.blocks.map((b) => b.serverId))
    return blocks.drafts.some((d) => !confirmed.has(d.serverId))
  }, [ann.blocks, blocks.drafts])
  const selectedDraft = useMemo(
    () =>
      ann.selectedId?.startsWith('draft-')
        ? (blocks.drafts.find((d) => `draft-${d.serverId}` === ann.selectedId) ?? null)
        : null,
    [ann.selectedId, blocks.drafts],
  )
  const draftPreview = useMemo(
    () =>
      selectedDraft?.points && selectedDraft.points.length >= 2
        ? {
            points: selectedDraft.points.map(([x, y]) => ({ x: x * ratio, y: y * ratio })),
            label: selectedDraft.label,
          }
        : null,
    [selectedDraft, ratio],
  )

  const canvasBlocksRef = useRef<DisplayBlock[]>(ann.blocks)
  const canvasBlocks = useMemo(() => {
    if (sameCanvasBlocks(canvasBlocksRef.current, ann.blocks)) {
      return canvasBlocksRef.current
    }
    canvasBlocksRef.current = ann.blocks
    return ann.blocks
  }, [ann.blocks])

  const blocksRef = useRef(blocks)
  blocksRef.current = blocks
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  const reviewRef = useRef(review)
  reviewRef.current = review

  const deleteBlock = useCallback(
    (id: string) => {
      const block = blocksRef.current.ann.blocks.find((x) => x.id === id)
      const step = ann.deleteBlock(id)
      deleteToast.show({ label: block ? labelName(block.label) : t('layers.tab'), step })
    },
    [ann.deleteBlock, deleteToast.show, t],
  )
  const deleteBlocks = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return
      if (ids.length === 1) {
        deleteBlock(ids[0])
        return
      }
      const step = ann.deleteBlocks(ids)
      if (step != null) {
        deleteToast.show({ label: t('layers.tab'), count: ids.length, step })
      }
    },
    [ann.deleteBlocks, deleteBlock, deleteToast.show, t],
  )
  const onLabelCreated = (next: LabelDef[], name: string) => {
    open.setLabels(next)
    ann.setActiveLabel(name)
    setNewLabelOpen(false)
    labelToast.show(t('labels.createdToast', { name }))
  }

  // One way to finish a page (docs/UX_SIMPLIFICATION.md, Studio): verify it and
  // move on. An assigned page follows the review workflow, so it only moves on.
  const currentProject = useMemo(
    () => nav.projects.find((p) => p.id === projectId),
    [nav.projects, projectId],
  )
  const canEdit = currentProject?.access ? currentProject.access.can_edit : true
  const assigned = Boolean(page?.work?.assignee_id || page?.work?.reviewer_id)
  const finish: StudioFinish | null = useMemo(
    () =>
      !page
        ? null
        : assigned || approval.approved
          ? { kind: 'next', onClick: nav.openNext, disabled: !nav.next || busy }
          : {
              kind: nav.next ? 'verify' : 'last',
              disabled: approval.approving || busy,
              onClick: () => {
                // The page after the one being approved, even if the person moves meanwhile.
                const target = nav.next
                void approval.approve().then((done) => {
                  if (done && target) void nav.openPage(target.id)
                })
              },
            },
    [
      page,
      assigned,
      approval.approved,
      approval.approving,
      approval.approve,
      nav.openNext,
      nav.openPage,
      nav.next,
      busy,
    ],
  )

  const { mode, isCompact } = layout
  const allPanes = mode === 'all'
  const reviewScope = useMemo(
    () =>
      reviewRun
        ? {
            label: t('annotate.reviewRun', { id: reviewRun.id, count: pages.length }),
            backTo: projectPath(reviewRun.project_id, `recognitions/${reviewRun.id}`),
            backLabel: t('annotate.backToResults'),
          }
        : open.queued && projectId !== ''
          ? {
              label: tn('reviewQueue.scope', pages.length),
              backTo: projectPath(projectId, 'review'),
              backLabel: t('reviewQueue.back'),
            }
          : null,
    [reviewRun, pages.length, open.queued, projectId, t],
  )
  const proposed =
    projectId === ''
      ? undefined
      : reviewRun
        ? nav.next?.rel_path
        : nextTask
          ? (nextTask.rel_path ?? pages.find((p) => p.id === nextTask.id)?.rel_path ?? '')
          : undefined

  const onPrevPage = useCallback(() => nav.step(-1), [nav.step])
  const onNextPage = useCallback(() => nav.step(1), [nav.step])
  const onToggleHistory = useCallback(() => setHistoryOpen((v) => !v), [])
  const headerUndo = useMemo(
    () => ({
      canUndo: ann.canUndo,
      canRedo: ann.canRedo,
      onUndo: ann.undo,
      onRedo: ann.redo,
      disabled: busy,
    }),
    [ann.canUndo, ann.canRedo, ann.undo, ann.redo, busy],
  )
  const headerHistory = useMemo(
    () => ({
      open: historyOpen,
      onToggle: onToggleHistory,
      disabled: !page || busy,
    }),
    [historyOpen, onToggleHistory, page, busy],
  )
  const isTeam = Boolean(page && isTeamWork(currentProject, page))
  const teamRevision = ann.getRevision()
  const teamWorkControl = useMemo(
    () =>
      isTeam && page ? (
        <PageWorkControl
          key={page.id}
          page={page}
          revision={teamRevision}
          disabled={busy}
          beforeAction={async () => {
            await blocksRef.current.flush()
            return blocksRef.current.ann.getRevision()
          }}
          onReview={() => layout.setMode('all')}
          onChanged={(work, mutated) =>
            open.patchPage(work.page_id, {
              work,
              status: statusAfterWork(page.status, work, mutated),
            })
          }
        />
      ) : null,
    [isTeam, page, teamRevision, busy, layout.setMode, open.patchPage],
  )

  const onMergeBlocks = useCallback(() => {
    ann.mergeBlocks()
  }, [ann.mergeBlocks])
  const onTransform = useCallback(
    () => (transform.open ? transform.closeDrawer() : transform.openDrawer()),
    [transform.open, transform.closeDrawer, transform.openDrawer],
  )
  const onPrefillOpen = useCallback(() => prefill.setDialogOpen(true), [prefill.setDialogOpen])
  const onConsensusToggle = useCallback(() => review.setOn((on) => !on), [review.setOn])
  const onShowFlowToggle = useCallback(() => setShowFlow((on) => !on), [])
  const onNewLabelOpen = useCallback(() => setNewLabelOpen(true), [])
  const onSaveNow = useCallback(() => {
    void ann.saveNow()
  }, [ann.saveNow])
  const onClearPage = useCallback(() => {
    void prefill.clearPage()
  }, [prefill.clearPage])
  const onResetViewing = useCallback(() => display.resetViewing(true), [display.resetViewing])
  const toolbarDisplay = useMemo(
    () => ({
      settings: display.settings,
      onChange: display.update,
      onReset: onResetViewing,
    }),
    [display.settings, display.update, onResetViewing],
  )

  const [selectionOrigin, setSelectionOrigin] = useState<'canvas' | 'external'>('external')
  const [selectionSeq, setSelectionSeq] = useState(0)

  const onCanvasSelect = useCallback(
    (id: string | null, opts?: { toggle?: boolean; range?: boolean }) => {
      setSelectionOrigin('canvas')
      ann.selectBlock(id, opts)
      if (id && !opts?.toggle && !opts?.range) reviewRef.current.selectFromBlock(id)
    },
    [ann.selectBlock],
  )
  // Drawing selects the new block: it is already in view, so the canvas must not re-center on it.
  const onAddBlock = useCallback(
    (block: Parameters<typeof ann.addBlock>[0]) => {
      setSelectionOrigin('canvas')
      return ann.addBlock(block)
    },
    [ann.addBlock],
  )
  const onPaneSelect = useCallback(
    (id: string | null, opts?: { toggle?: boolean; range?: boolean }) => {
      setSelectionOrigin('external')
      if (id !== null) setSelectionSeq((n) => n + 1)
      ann.selectBlock(id, opts)
    },
    [ann.selectBlock],
  )
  const onMoveBlocks = useCallback(
    (ids: string[], dx: number, dy: number) => {
      tables.moveBoxes(ids, dx, dy, previewSize)
    },
    [tables.moveBoxes, previewSize],
  )
  const onSplitBlock = useCallback(
    (id: string, axis: 'horizontal' | 'vertical', cutCoord: number) =>
      ann.splitBlock(id, axis, cutCoord) !== null,
    [ann.splitBlock],
  )
  const onCopyBlocks = useCallback((ids: string[]) => ann.copyBlocks(ids), [ann.copyBlocks])
  const onPasteBlocks = useCallback(
    () => ann.pasteBlocks(previewSize),
    [ann.pasteBlocks, previewSize],
  )
  const onDuplicateBlocks = useCallback(
    (ids: string[]) => ann.duplicateBlocks(ids, previewSize),
    [ann.duplicateBlocks, previewSize],
  )
  const effectiveSelectedIds = useMemo(
    () => (ann.selectedIds.length > 0 ? ann.selectedIds : ann.selectedId ? [ann.selectedId] : []),
    [ann.selectedId, ann.selectedIds],
  )
  const selectedBlocks = useMemo(
    () =>
      effectiveSelectedIds
        .map((id) => ann.blocks.find((b) => b.id === id))
        .filter((b): b is DisplayBlock => Boolean(b)),
    [effectiveSelectedIds, ann.blocks],
  )
  const selectedBlock = selectedBlocks.length === 1 ? selectedBlocks[0] : null
  const isEditingPolygon =
    ann.tool === 'select' &&
    selectedBlocks.length === 1 &&
    selectedBlock?.kind === 'polygon' &&
    selectedBlock.points.length >= 3
  const effectiveActiveVertexIndex =
    isEditingPolygon && activeVertexIndex !== null && selectedBlock
      ? Math.min(activeVertexIndex, selectedBlock.points.length - 1)
      : null

  useEffect(() => {
    setActiveVertexIndex(null)
  }, [ann.selectedId, ann.tool, effectiveSelectedIds.length])

  const handleInsertVertex = useCallback(
    (id: string, edgeIndex: number) => {
      const block = blocksRef.current.ann.blocks.find((b) => b.id === id)
      if (!block || block.kind !== 'polygon') return
      const next = insertPolygonVertex(block.points, edgeIndex, previewSize)
      if (next.length <= block.points.length) return
      tables.moveBox(id, next)
      const insertedIndex = edgeIndex + 1
      setActiveVertexIndex(insertedIndex)
      announce(t('canvas.announceVertexAdded', { n: insertedIndex + 1, total: next.length }))
    },
    [announce, previewSize, tables.moveBox, t],
  )

  const handleDeleteVertex = useCallback(
    (id: string, index: number) => {
      const block = blocksRef.current.ann.blocks.find((b) => b.id === id)
      if (!block || block.kind !== 'polygon') return
      const next = removePolygonVertex(block.points, index)
      if (!next) {
        announce(t('canvas.announceMinVertices'))
        return
      }
      tables.moveBox(id, next)
      setActiveVertexIndex(Math.min(index, next.length - 1))
      announce(t('canvas.announceVertexDeleted', { total: next.length }))
    },
    [announce, tables.moveBox, t],
  )

  const onNewBlock = useCallback(() => {
    if (canvasActionsRef.current) {
      canvasActionsRef.current.addDefaultBlock()
      return
    }
    if (previewSize.w <= 0 || previewSize.h <= 0) return
    const points = defaultCenterRectPoints({ x: 0, y: 0, k: 1 }, previewSize, previewSize)
    ann.addBlock({ kind: 'rect', label: ann.activeLabel, points })
    announce(t('canvas.announceBlockAdded', { label: labelName(ann.activeLabel) }))
  }, [ann.activeLabel, ann.addBlock, announce, previewSize, t])

  const onFinishPolygon = useCallback(() => {
    canvasActionsRef.current?.finishPolygon()
  }, [])

  const onMoveSelectedBlocks = useCallback(
    (dx: number, dy: number) => {
      const moved = translateBlocksPoints(selectedBlocks, dx, dy, previewSize)
      if (!moved) return
      onMoveBlocks(effectiveSelectedIds, moved.dx, moved.dy)
      announce(
        t('canvas.announceBlocksMoved', {
          n: selectedBlocks.length,
          dx: Math.round(moved.dx),
          dy: Math.round(moved.dy),
        }),
      )
    },
    [announce, effectiveSelectedIds, onMoveBlocks, previewSize, selectedBlocks, t],
  )

  const onDeselectBlocks = useCallback(() => {
    ann.selectBlock(null)
  }, [ann.selectBlock])

  const onToggleOverlays = useCallback(
    () => display.update({ showOverlays: !display.settings.showOverlays }),
    [display.update, display.settings.showOverlays],
  )
  const canvasOverlay = useMemo(
    () =>
      review.on && review.consensus
        ? {
            rects: overlayRects(review.consensus, review.view, ratio, {
              resolved: review.resolved,
              covered: new Set(
                review.clusters
                  .filter((c) => review.mineOf(c.id).some((item) => item.kind === 'block'))
                  .map((c) => c.id),
              ),
              tagOf: (cluster) =>
                review.resolved.has(cluster.id)
                  ? '✓'
                  : isOpen(cluster, review.resolved) || cluster.id === review.selected
                    ? verdictTag(cluster, review.consensus!, t)
                    : '',
            }),
            selected: review.selected,
            onSelect: review.select,
          }
        : undefined,
    [
      review.on,
      review.consensus,
      review.view,
      ratio,
      review.resolved,
      review.clusters,
      review.on ? review.mineOf : null,
      review.selected,
      review.on ? review.select : null,
      t,
    ],
  )

  const pageWidth = page?.width
  const pageHeight = page?.height
  const pageImageSize = useMemo(
    () => (pageWidth != null && pageHeight != null ? { w: pageWidth, h: pageHeight } : null),
    [pageWidth, pageHeight],
  )
  const consensusPane = useMemo(
    () => consensusContent(review),
    [
      review.on,
      review.consensus,
      review.loading,
      review.view,
      review.clusters,
      review.resolved,
      review.decisions,
      review.selected,
      review.on ? review.mineOf : null,
    ],
  )
  const onFontSizeChange = useCallback(
    (fontSize: number) => display.update({ fontSize }),
    [display.update],
  )
  const onDraftLabel = useCallback((id: number, label: string) => {
    void draftsRef.current.setLabel(id, label)
  }, [])
  const onDraftReject = useCallback((id: number) => {
    void draftsRef.current.reject(id)
  }, [])
  const onCreateTag = useCallback((blockId: string, input: BlockTagCreateInput) => {
    const cur = blocksRef.current
    const b = cur.ann.blocks.find((x) => x.id === blockId)
    return cur.createTag({ serverId: b?.serverId ?? null, clientId: blockId }, input)
  }, [])
  const onUpdateTag = useCallback(
    (
      blockId: string,
      tagId: number,
      patch: { tag_type?: BlockTagType; attrs?: Record<string, string> },
    ) => {
      const cur = blocksRef.current
      const b = cur.ann.blocks.find((x) => x.id === blockId)
      return cur.updateTag({ serverId: b?.serverId ?? null, clientId: blockId }, tagId, patch)
    },
    [],
  )
  const onDeleteTag = useCallback((blockId: string, tagId: number) => {
    const cur = blocksRef.current
    const b = cur.ann.blocks.find((x) => x.id === blockId)
    return cur.deleteTag({ serverId: b?.serverId ?? null, clientId: blockId }, tagId)
  }, [])
  const onCreateComment = useCallback((blockId: string, body: string) => {
    const cur = blocksRef.current
    const b = cur.ann.blocks.find((x) => x.id === blockId)
    return cur.createComment({ serverId: b?.serverId ?? null, clientId: blockId }, body)
  }, [])
  const onToggleCommentResolved = useCallback(
    (blockId: string, commentId: number, resolved: boolean) => {
      const cur = blocksRef.current
      const b = cur.ann.blocks.find((x) => x.id === blockId)
      return cur.toggleCommentResolved(
        { serverId: b?.serverId ?? null, clientId: blockId },
        commentId,
        resolved,
      )
    },
    [],
  )
  const onDeleteComment = useCallback((blockId: string, commentId: number) => {
    const cur = blocksRef.current
    const b = cur.ann.blocks.find((x) => x.id === blockId)
    return cur.deleteComment({ serverId: b?.serverId ?? null, clientId: blockId }, commentId)
  }, [])
  const sourceLabel = useCallback(
    (source: string) => {
      // The saved model's name when the comparison knows it, else what the source says.
      const model = source.split(':')[1]
      return (
        review.consensus?.models.find((m) => m.model_name === model)?.name ??
        defaultSourceName(source)
      )
    },
    [review.consensus],
  )

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <StudioHeader
        backTo={projectId === '' ? '/projects' : projectPath(Number(projectId))}
        pageName={page ? pageLabel(page) : null}
        index={nav.index}
        total={pages.length}
        finish={finish}
        onPrev={onPrevPage}
        onNext={onNextPage}
        sidebarOpen={layout.sidebarShown}
        mode={mode}
        onMode={layout.setMode}
        undo={headerUndo}
        history={headerHistory}
        onToggleSidebar={layout.toggleSidebar}
      >
        {teamWorkControl}
      </StudioHeader>
      {error != null && (
        <div className="shrink-0 px-3 py-2">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}
      {/* The page list carries the review's name and the way back: without it, they go here. */}
      {reviewScope && !allPanes && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] px-2 py-1 text-[11px]">
          <b>{reviewScope.label}</b>
          <Link to={reviewScope.backTo} className="btn btn-sm no-underline">
            {reviewScope.backLabel}
          </Link>
        </div>
      )}
      {page &&
        !transform.open &&
        !canvasOverlay &&
        ((selectedBlock !== null && previewSize.w > 0 && previewSize.h > 0) ||
          selectedBlocks.length >= 2) && (
          <div
            data-testid="studio-docked-bar"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] px-3 py-1"
          >
            <fieldset
              disabled={busy}
              className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 border-0 p-0"
            >
              {selectedBlock !== null ? (
                <>
                  <BlockGeometryControls
                    docked
                    block={selectedBlock}
                    imageNatural={previewSize}
                    activeVertexIndex={effectiveActiveVertexIndex}
                    onSelectVertex={setActiveVertexIndex}
                    onInsertVertex={handleInsertVertex}
                    onDeleteVertex={handleDeleteVertex}
                    onUpdateBlock={tables.moveBox}
                    onAnnounce={announce}
                    splitAxis={ann.splitAxis}
                    onSplitAxisChange={ann.setSplitAxis}
                    onSplitBlock={onSplitBlock}
                  />
                  <SelectionActionBar
                    variant="docked"
                    selectedBlocks={selectedBlocks}
                    labels={labels}
                    canMerge={false}
                    onCopy={onCopyBlocks}
                    onDuplicate={onDuplicateBlocks}
                    onDelete={deleteBlocks}
                    onDeselect={onDeselectBlocks}
                    onAnnounce={announce}
                  />
                  <span className="mono hidden whitespace-nowrap text-[11px] text-[color:var(--color-ink-3)] sm:inline">
                    {t(selectedBlock.kind === 'polygon' ? 'annotate.polygon' : 'annotate.rect')} · #
                    {(selectedBlock.orderIdx ?? 0) + 1} · {labelName(selectedBlock.label)}
                  </span>
                </>
              ) : (
                <>
                  <SelectionActionBar
                    variant="docked"
                    selectedBlocks={selectedBlocks}
                    labels={labels}
                    canMerge={ann.canMerge}
                    onMove={onMoveSelectedBlocks}
                    onCopy={onCopyBlocks}
                    onDuplicate={onDuplicateBlocks}
                    onBulkLabel={ann.setBlocksLabel}
                    onBulkConfirmed={ann.setBlocksConfirmed}
                    onMerge={onMergeBlocks}
                    onDelete={deleteBlocks}
                    onDeselect={onDeselectBlocks}
                    onAnnounce={announce}
                  />
                  <span className="mono hidden whitespace-nowrap text-[11px] text-[color:var(--color-ink-3)] sm:inline">
                    {t('annotate.bulkActions')}
                  </span>
                </>
              )}
            </fieldset>
          </div>
        )}
      <div
        className={
          isCompact
            ? 'relative flex min-h-0 flex-1 flex-col overflow-y-auto'
            : 'relative flex min-h-0 flex-1 overflow-hidden'
        }
      >
        {layout.sidebarShown && (
          <PageSidebar
            projects={nav.projects}
            projectFixed={nav.projectFixed}
            projectId={projectId}
            pages={pages}
            currentPage={page}
            onProjectChange={nav.openProject}
            onPageSelect={nav.openPage}
            sums={open.sums}
            thumbVersions={transform.thumbVersions}
            loading={open.pagesLoading}
            width={isCompact ? undefined : layout.sidebarWidth}
            reviewScope={reviewScope}
          />
        )}
        {layout.sidebarShown && !isCompact && (
          <Splitter
            value={layout.sidebarWidth}
            min={SIDEBAR_MIN}
            max={SIDEBAR_MAX}
            side="left"
            label={t('annotate.splitSidebar')}
            onChange={(v) => layout.setPane('sidebar', v)}
            onReset={() => layout.resetPane('sidebar')}
          />
        )}

        <section
          aria-label={t('annotate.canvasPaneAria')}
          className={
            mode === 'transcription'
              ? 'hidden'
              : isCompact && allPanes
                ? 'flex h-[46vh] min-h-[260px] w-full shrink-0 flex-col border-b border-[color:var(--color-rule)]'
                : 'flex min-w-0 flex-1 flex-col'
          }
        >
          <StudioToolbar
            pageId={page?.id ?? null}
            tool={ann.tool}
            onTool={ann.setTool}
            splitAxis={ann.splitAxis}
            onSplitAxis={ann.setSplitAxis}
            onNewBlock={!canvasOverlay && !transform.open ? onNewBlock : undefined}
            canFinishPolygon={ann.tool === 'polygon' && polyDraftCount >= 3}
            onFinishPolygon={onFinishPolygon}
            selectedCount={ann.selectedIds.length}
            canMerge={ann.canMerge}
            selectionHasTable={ann.selectionHasTable}
            onMerge={onMergeBlocks}
            labels={labels}
            activeLabel={ann.activeLabel}
            onActiveLabel={ann.setActiveLabel}
            peers={remote.peers}
            navBusy={navBusy}
            prefillBusy={prefillBusy}
            transformOpen={transform.open}
            onTransform={onTransform}
            onPrefill={onPrefillOpen}
            onStopPrefill={prefill.stop}
            consensusOn={review.on}
            onConsensus={onConsensusToggle}
            showFlow={showFlow}
            onShowFlow={onShowFlowToggle}
            onNewLabel={onNewLabelOpen}
            onSave={onSaveNow}
            canClear={blocks.drafts.length + ann.blocks.length > 0}
            onClear={onClearPage}
            display={toolbarDisplay}
          />
          <div className="relative min-h-0 flex-1">
            {navBusy && (
              <div
                className="absolute inset-0 z-30 flex items-center justify-center bg-[color:var(--color-sheet)]/80"
                role="status"
              >
                {t('common.loading')}
              </div>
            )}
            <SaveState
              state={ann.save.state}
              dirty={blocks.dirty}
              onSave={() => void ann.saveNow()}
              onReload={() => void remote.reload()}
            />
            {remote.change && page && (
              <RemoteChange
                name={remote.change.username}
                onLoad={() => void remote.reload()}
                onDismiss={remote.dismiss}
              />
            )}
            {prefill.notice && (
              <PrefillNotice onClose={prefill.dismissNotice}>{prefill.notice}</PrefillNotice>
            )}
            {transform.notice && (
              <PrefillNotice onClose={transform.dismissNotice}>{transform.notice}</PrefillNotice>
            )}
            {/* Only while the deletion is the last thing done: later its button would undo something else. */}
            {deleteToast.toast?.step === ann.lastStep && (
              <DeleteToast
                label={deleteToast.toast.label}
                count={deleteToast.toast.count}
                onUndo={() => {
                  ann.undo()
                  deleteToast.hide()
                }}
                onDismiss={deleteToast.hide}
              />
            )}
            {labelToast.toast != null && <DoneToast>{labelToast.toast}</DoneToast>}
            {!page && (
              <NextPagePrompt
                hasProject={projectId !== ''}
                name={proposed}
                reason={reviewRun ? undefined : nextTask?.reason}
                onOpen={nav.openNext}
              />
            )}
            {page && previewUrl && (
              <div className={`h-full ${prefillBusy ? 'pointer-events-none' : ''}`}>
                <ErrorBoundary tier="canvas" resetKeys={[page.id]}>
                  <StudioCanvas
                    interactive={!busy && mode !== 'transcription' && !transform.open}
                    imageUrl={previewUrl}
                    imageNatural={previewSize}
                    blocks={canvasBlocks}
                    selectedId={ann.selectedId}
                    selectedIds={ann.selectedIds}
                    tool={ann.tool}
                    splitAxis={ann.splitAxis}
                    activeLabel={ann.activeLabel}
                    showFlow={showFlow}
                    colorFor={ann.colorFor}
                    onSelect={onCanvasSelect}
                    onAddBlock={onAddBlock}
                    onUpdateBlock={tables.moveBox}
                    onMoveBlocks={onMoveBlocks}
                    onDeleteBlock={deleteBlock}
                    onSplitBlock={onSplitBlock}
                    onDeleteBlocks={deleteBlocks}
                    hasClipboardBlocks={ann.hasClipboardBlocks}
                    onCopyBlocks={onCopyBlocks}
                    onPasteBlocks={onPasteBlocks}
                    onDuplicateBlocks={onDuplicateBlocks}
                    canMerge={ann.canMerge}
                    onMergeBlocks={onMergeBlocks}
                    activeVertexIndex={effectiveActiveVertexIndex}
                    onSelectVertex={setActiveVertexIndex}
                    onInsertVertex={handleInsertVertex}
                    onDeleteVertex={handleDeleteVertex}
                    actionsRef={canvasActionsRef}
                    onPolygonDraftChange={setPolyDraftCount}
                    scanFilter={display.filter}
                    showOverlays={display.settings.showOverlays}
                    overlayOpacity={display.settings.overlayOpacity}
                    onToggleOverlays={onToggleOverlays}
                    autoCenterSelection={display.settings.autoCenterSelection}
                    selectionOrigin={selectionOrigin}
                    selectionSeq={selectionSeq}
                    draftPreview={draftPreview}
                    overlay={canvasOverlay}
                  />
                </ErrorBoundary>
              </div>
            )}
          </div>
        </section>

        {allPanes && !isCompact && (
          <Splitter
            value={layout.contentWidth}
            min={CONTENT_MIN}
            max={layout.contentMax}
            side="right"
            label={t('annotate.splitContent')}
            onChange={(v) => layout.setPane('content', v)}
            onReset={() => layout.resetPane('content')}
          />
        )}
        <section
          aria-label={t('content.paneAria')}
          className={
            mode === 'canvas'
              ? 'hidden'
              : isCompact && allPanes
                ? 'flex w-full min-w-0 flex-col bg-[color:var(--color-sheet)] p-3'
                : `flex min-w-0 flex-col overflow-y-auto bg-[color:var(--color-sheet)] p-3 ${allPanes ? 'shrink-0' : 'flex-1'}${hasPendingDrafts ? ' scroll-pad-sticky-bar' : ''}`
          }
          style={!isCompact && allPanes ? { width: layout.contentWidth } : undefined}
        >
          <fieldset disabled={busy} className="min-w-0 border-0 p-0">
            <ContentPane
              blocks={ann.blocks}
              drafts={blocks.drafts}
              pageId={page?.id ?? null}
              pageTitle={
                page
                  ? `${cleanRelPath(page.rel_path)}${
                      page.pdf_page != null
                        ? ` · p. ${page.pdf_page}`
                        : page.page_no
                          ? ` · p. ${page.page_no}`
                          : ''
                    }`
                  : undefined
              }
              pageImageUrl={previewUrl}
              pageImageSize={pageImageSize}
              labels={labels}
              selectedId={ann.selectedId}
              selectedIds={ann.selectedIds}
              onSelect={onPaneSelect}
              canMerge={ann.canMerge}
              onMergeBlocks={onMergeBlocks}
              onContent={ann.setBlockContent}
              onLabel={ann.setBlockLabel}
              onConfirmed={ann.setBlockConfirmed}
              onDelete={deleteBlock}
              onDeleteBlocks={deleteBlocks}
              onSaveTable={tables.save}
              tableVersions={blocks.tableVersions}
              tableRedetect={tables.redetect}
              onDismissRedetect={tables.dismissRedetect}
              onRedetectNow={tables.redetectNow}
              onDraftContent={drafts.setContent}
              onDraftLabel={onDraftLabel}
              onDraftGrid={drafts.setGrid}
              onSaveDraftGrid={drafts.saveGrid}
              onDraftConfirmed={drafts.setConfirmed}
              onConfirmAllDrafts={drafts.confirmAllDrafts}
              onDraftReject={onDraftReject}
              onMove={ann.moveBlock}
              onReorderReset={ann.reorderReset}
              colorFor={ann.colorFor}
              projectId={projectId !== '' ? projectId : undefined}
              liveOutput={prefill.liveOutput}
              activeAdapterId={inf.adapterId}
              onLabelsSaved={open.setLabels}
              working={prefill.working}
              consensus={consensusPane}
              fontSize={display.settings.fontSize}
              onFontSizeChange={onFontSizeChange}
              onCreateTag={onCreateTag}
              onUpdateTag={onUpdateTag}
              onDeleteTag={onDeleteTag}
              onCreateComment={onCreateComment}
              onToggleCommentResolved={onToggleCommentResolved}
              onDeleteComment={onDeleteComment}
              sourceLabel={sourceLabel}
            />
          </fieldset>
        </section>

        {historyOpen && page && (
          <PageHistoryDrawer
            pageId={page.id}
            currentRevision={ann.getRevision()}
            canEdit={canEdit}
            beforeRestore={async () => {
              await blocks.flush()
              return ann.getRevision()
            }}
            expectOwnRevision={remote.expectOwnRevision}
            onRestored={async () => {
              await blocks.refresh(page, ratio)
              void reloadSums()
            }}
            onReloadRemote={async () => {
              await remote.reload()
            }}
            onClose={() => setHistoryOpen(false)}
          />
        )}

        {transform.open && page && (
          <TransformDrawer
            pageLabel={pageLabel(page)}
            state={transform.state}
            engine={transform.engine}
            onEngine={transform.setEngine}
            corners={transform.corners}
            onCorners={transform.setCorners}
            meshGrid={transform.meshGrid}
            onMeshGrid={transform.setMeshGrid}
            onResetPoints={transform.resetPoints}
            busy={transform.busy}
            error={transform.error}
            onDismissError={transform.dismissError}
            previewRev={transform.previewRev}
            onGenerate={() => void transform.generate()}
            onAccept={() => void transform.accept()}
            onReject={() => void transform.reject()}
            onRotate={(angle) => void transform.rotate(angle)}
            onReset={() => void transform.reset()}
            onClose={transform.closeDrawer}
          />
        )}
      </div>

      {prefill.dialogOpen && page && projectId !== '' && (
        <PrefillDialog
          canRun={engines.canRun}
          engineControl={<PrefillEngineSelect {...engines} disabled={prefillBusy} />}
          summary={summarizePage(ann.blocks, blocks.drafts)}
          busy={prefillBusy}
          onRun={(mode) => void prefill.run(mode)}
          onClose={() => prefill.setDialogOpen(false)}
        />
      )}

      {newLabelOpen && projectId !== '' && (
        <NewLabelDialog
          projectId={projectId}
          existingNames={labels.map((l) => l.name)}
          onClose={() => setNewLabelOpen(false)}
          onCreated={onLabelCreated}
        />
      )}
    </div>
  )
}
