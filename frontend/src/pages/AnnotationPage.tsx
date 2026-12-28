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
import { useState } from 'react'
import { Link } from 'react-router'
import { ErrorBoundary } from '../app/ErrorBoundary'
import { useInference } from '../app/inference'
import { projectPath } from '../app/projectPaths'
import { useDocumentTitle } from '../app/routeTitles'
import { ErrorNotice } from '../app/ui'
import { tn, useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { cleanRelPath, pageLabel } from '../lib/pageLabel'
import type { LabelDef } from '../lib/types'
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
import Splitter from '../studio/components/Splitter'
import StudioHeader, { isTeamWork, type StudioFinish } from '../studio/components/StudioHeader'
import StudioToolbar from '../studio/components/StudioToolbar'
import TransformDrawer from '../studio/components/TransformDrawer'
import { isOpen, overlayRects } from '../studio/consensus'
import { summarizePage } from '../studio/prefill'
import StudioCanvas from '../studio/StudioCanvas'
import { useConsensusReview } from '../studio/useConsensusReview'
import { useDisplaySettings } from '../studio/useDisplaySettings'
import { useDraftActions } from '../studio/useDraftActions'
import { statusAfterWork, useOpenPage } from '../studio/useOpenPage'
import { usePageApproval } from '../studio/usePageApproval'
import { usePageBlocks } from '../studio/usePageBlocks'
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

export default function AnnotationPage() {
  return (
    <StudioShortcutsProvider>
      <AnnotationStudio />
    </StudioShortcutsProvider>
  )
}

function AnnotationStudio() {
  const { t } = useI18n()
  const inf = useInference()
  const [error, setError] = useState<unknown>(null)
  const [prefillBusy, setPrefillBusy] = useState(false)
  const [showFlow, setShowFlow] = useState(false)
  const [newLabelOpen, setNewLabelOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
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
  const confirmedBlockServerIds = new Set(
    ann.blocks.map((b) => b.serverId).filter((x): x is number => x != null),
  )
  const hasPendingDrafts = blocks.drafts.some((d) => !confirmedBlockServerIds.has(d.serverId))
  const selectedDraft = ann.selectedId?.startsWith('draft-')
    ? (blocks.drafts.find((d) => `draft-${d.serverId}` === ann.selectedId) ?? null)
    : null
  const draftPreview =
    selectedDraft?.points && selectedDraft.points.length >= 2
      ? {
          points: selectedDraft.points.map(([x, y]) => ({ x: x * ratio, y: y * ratio })),
          label: selectedDraft.label,
        }
      : null

  const deleteBlock = (id: string) => {
    const block = ann.blocks.find((x) => x.id === id)
    const step = ann.deleteBlock(id)
    deleteToast.show({ label: block ? labelName(block.label) : t('layers.tab'), step })
  }
  const deleteBlocks = (ids: string[]) => {
    if (ids.length === 0) return
    if (ids.length === 1) {
      deleteBlock(ids[0])
      return
    }
    const step = ann.deleteBlocks(ids)
    if (step != null) {
      deleteToast.show({ label: t('layers.tab'), count: ids.length, step })
    }
  }
  const onLabelCreated = (next: LabelDef[], name: string) => {
    open.setLabels(next)
    ann.setActiveLabel(name)
    setNewLabelOpen(false)
    labelToast.show(t('labels.createdToast', { name }))
  }

  // One way to finish a page (docs/UX_SIMPLIFICATION.md, Studio): verify it and
  // move on. An assigned page follows the review workflow, so it only moves on.
  const currentProject = nav.projects.find((p) => p.id === projectId)
  const canEdit = currentProject?.access ? currentProject.access.can_edit : true
  const assigned = Boolean(page?.work?.assignee_id || page?.work?.reviewer_id)
  const finish: StudioFinish | null = !page
    ? null
    : assigned || approval.approved
      ? { kind: 'next', onClick: nav.openNext, disabled: !nav.next || busy }
      : {
          kind: nav.next ? 'verify' : 'last',
          disabled: approval.approving || busy,
          onClick: () =>
            void approval.approve().then((done) => {
              if (done) nav.openNext()
            }),
        }

  const { mode, isCompact } = layout
  const allPanes = mode === 'all'
  const reviewScope = reviewRun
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
      : null
  const proposed =
    projectId === ''
      ? undefined
      : reviewRun
        ? nav.next?.rel_path
        : nextTask
          ? (nextTask.rel_path ?? pages.find((p) => p.id === nextTask.id)?.rel_path ?? '')
          : undefined

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <StudioHeader
        backTo={projectId === '' ? '/projects' : projectPath(Number(projectId))}
        pageName={page ? pageLabel(page) : null}
        index={nav.index}
        total={pages.length}
        finish={finish}
        onPrev={() => nav.step(-1)}
        onNext={() => nav.step(1)}
        sidebarOpen={layout.sidebarShown}
        mode={mode}
        onMode={layout.setMode}
        undo={{
          canUndo: ann.canUndo,
          canRedo: ann.canRedo,
          onUndo: ann.undo,
          onRedo: ann.redo,
          disabled: busy,
        }}
        history={{
          open: historyOpen,
          onToggle: () => setHistoryOpen((v) => !v),
          disabled: !page || busy,
        }}
        onToggleSidebar={layout.toggleSidebar}
      >
        {page &&
          isTeamWork(
            nav.projects.find((p) => p.id === projectId),
            page,
          ) && (
            <PageWorkControl
              key={page.id}
              page={page}
              revision={ann.getRevision()}
              disabled={busy}
              beforeAction={async () => {
                await blocks.flush()
                return ann.getRevision()
              }}
              onReview={() => layout.setMode('all')}
              onChanged={(work, mutated) =>
                open.patchPage(work.page_id, {
                  work,
                  status: statusAfterWork(page.status, work, mutated),
                })
              }
            />
          )}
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
            selectedCount={ann.selectedIds.length}
            canMerge={ann.canMerge}
            selectionHasTable={ann.selectionHasTable}
            onMerge={() => {
              ann.mergeBlocks()
            }}
            labels={labels}
            activeLabel={ann.activeLabel}
            onActiveLabel={ann.setActiveLabel}
            peers={remote.peers}
            navBusy={navBusy}
            prefillBusy={prefillBusy}
            transformOpen={transform.open}
            onTransform={() => (transform.open ? transform.closeDrawer() : transform.openDrawer())}
            onPrefill={() => prefill.setDialogOpen(true)}
            onStopPrefill={prefill.stop}
            consensusOn={review.on}
            onConsensus={() => review.setOn((on) => !on)}
            showFlow={showFlow}
            onShowFlow={() => setShowFlow((on) => !on)}
            onNewLabel={() => setNewLabelOpen(true)}
            onSave={() => void ann.saveNow()}
            canClear={blocks.drafts.length + ann.blocks.length > 0}
            onClear={() => void prefill.clearPage()}
            display={{
              settings: display.settings,
              onChange: display.update,
              onReset: () => display.resetViewing(true),
            }}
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
                    blocks={ann.blocks}
                    selectedId={ann.selectedId}
                    selectedIds={ann.selectedIds}
                    tool={ann.tool}
                    splitAxis={ann.splitAxis}
                    onSplitAxisChange={ann.setSplitAxis}
                    labels={labels}
                    activeLabel={ann.activeLabel}
                    showFlow={showFlow}
                    colorFor={ann.colorFor}
                    onSelect={(id, opts) => {
                      ann.selectBlock(id, opts)
                      if (id && !opts?.toggle && !opts?.range) review.selectFromBlock(id)
                    }}
                    onAddBlock={ann.addBlock}
                    onUpdateBlock={tables.moveBox}
                    onMoveBlocks={(ids, dx, dy) => {
                      tables.moveBoxes(ids, dx, dy, previewSize)
                    }}
                    onDeleteBlock={deleteBlock}
                    onDeleteBlocks={deleteBlocks}
                    onBulkLabel={(ids, label) => {
                      ann.setBlocksLabel(ids, label)
                    }}
                    onBulkConfirmed={(ids, confirmed) => {
                      ann.setBlocksConfirmed(ids, confirmed)
                    }}
                    onSplitBlock={(id, axis, cutCoord) =>
                      ann.splitBlock(id, axis, cutCoord) !== null
                    }
                    canMerge={ann.canMerge}
                    onMergeBlocks={() => {
                      ann.mergeBlocks()
                    }}
                    scanFilter={display.filter}
                    showOverlays={display.settings.showOverlays}
                    overlayOpacity={display.settings.overlayOpacity}
                    onToggleOverlays={() =>
                      display.update({ showOverlays: !display.settings.showOverlays })
                    }
                    draftPreview={draftPreview}
                    overlay={
                      review.on && review.consensus
                        ? {
                            rects: overlayRects(review.consensus, review.view, ratio, {
                              resolved: review.resolved,
                              covered: new Set(
                                review.clusters
                                  .filter((c) =>
                                    review.mineOf(c.id).some((item) => item.kind === 'block'),
                                  )
                                  .map((c) => c.id),
                              ),
                              tagOf: (cluster) =>
                                review.resolved.has(cluster.id)
                                  ? '✓'
                                  : isOpen(cluster, review.resolved) ||
                                      cluster.id === review.selected
                                    ? verdictTag(cluster, review.consensus!, t)
                                    : '',
                            }),
                            selected: review.selected,
                            onSelect: review.select,
                          }
                        : undefined
                    }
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
              pageImageSize={page ? { w: page.width, h: page.height } : null}
              labels={labels}
              selectedId={ann.selectedId}
              selectedIds={ann.selectedIds}
              onSelect={ann.selectBlock}
              canMerge={ann.canMerge}
              selectionHasTable={ann.selectionHasTable}
              onMergeBlocks={() => {
                ann.mergeBlocks()
              }}
              onContent={ann.setBlockContent}
              onLabel={ann.setBlockLabel}
              onBulkLabel={(ids, label) => {
                ann.setBlocksLabel(ids, label)
              }}
              onConfirmed={ann.setBlockConfirmed}
              onBulkConfirmed={(ids, confirmed) => {
                ann.setBlocksConfirmed(ids, confirmed)
              }}
              onDelete={deleteBlock}
              onDeleteBlocks={deleteBlocks}
              onSaveTable={tables.save}
              tableVersions={blocks.tableVersions}
              tableRedetect={tables.redetect}
              onDismissRedetect={tables.dismissRedetect}
              onRedetectNow={tables.redetectNow}
              onDraftContent={drafts.setContent}
              onDraftLabel={(id, label) => void drafts.setLabel(id, label)}
              onDraftGrid={drafts.setGrid}
              onSaveDraftGrid={drafts.saveGrid}
              onDraftConfirmed={drafts.setConfirmed}
              onConfirmAllDrafts={drafts.confirmAllDrafts}
              onDraftReject={(id) => void drafts.reject(id)}
              onMove={ann.moveBlock}
              onUpdateBlock={tables.moveBox}
              splitAxis={ann.splitAxis}
              onSplitAxisChange={ann.setSplitAxis}
              onSplitBlock={(id, axis, cutCoord) => ann.splitBlock(id, axis, cutCoord) !== null}
              canvasImageSize={previewSize}
              onReorderReset={ann.reorderReset}
              colorFor={ann.colorFor}
              projectId={projectId !== '' ? projectId : undefined}
              liveOutput={prefill.liveOutput}
              activeAdapterId={inf.adapterId}
              onLabelsSaved={open.setLabels}
              working={prefill.working}
              consensus={consensusContent(review)}
              fontSize={display.settings.fontSize}
              onFontSizeChange={(fontSize) => display.update({ fontSize })}
              onCreateTag={(blockId, input) => {
                const b = ann.blocks.find((x) => x.id === blockId)
                return blocks.createTag({ serverId: b?.serverId ?? null, clientId: blockId }, input)
              }}
              onUpdateTag={(blockId, tagId, patch) => {
                const b = ann.blocks.find((x) => x.id === blockId)
                return blocks.updateTag(
                  { serverId: b?.serverId ?? null, clientId: blockId },
                  tagId,
                  patch,
                )
              }}
              onDeleteTag={(blockId, tagId) => {
                const b = ann.blocks.find((x) => x.id === blockId)
                return blocks.deleteTag({ serverId: b?.serverId ?? null, clientId: blockId }, tagId)
              }}
              onCreateComment={(blockId, body) => {
                const b = ann.blocks.find((x) => x.id === blockId)
                return blocks.createComment(
                  { serverId: b?.serverId ?? null, clientId: blockId },
                  body,
                )
              }}
              onToggleCommentResolved={(blockId, commentId, resolved) => {
                const b = ann.blocks.find((x) => x.id === blockId)
                return blocks.toggleCommentResolved(
                  { serverId: b?.serverId ?? null, clientId: blockId },
                  commentId,
                  resolved,
                )
              }}
              onDeleteComment={(blockId, commentId) => {
                const b = ann.blocks.find((x) => x.id === blockId)
                return blocks.deleteComment(
                  { serverId: b?.serverId ?? null, clientId: blockId },
                  commentId,
                )
              }}
              sourceLabel={(source) => {
                // The saved model's name when the comparison knows it, else what the source says.
                const model = source.split(':')[1]
                return (
                  review.consensus?.models.find((m) => m.model_name === model)?.name ??
                  defaultSourceName(source)
                )
              }}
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
