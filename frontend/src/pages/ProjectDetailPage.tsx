import { useQuery } from '@tanstack/react-query'
import type { InputHTMLAttributes } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { writeActiveProject } from '../app/activeProject'
import { useAuth, useCanAdminister } from '../app/auth'
import BatchTransformBanner from '../app/BatchTransformBanner'
import { BulkWorkResultBanner, useBulkWorkAssign } from '../app/BulkWorkAssign'
import { CollectionNameDialog, DeleteCollectionDialog } from '../app/CollectionDialogs'
import CollectionsPanel from '../app/CollectionsPanel'
import { matchesCollection, parseCollectionFilter, useCollections } from '../app/collections'
import ExportDialog from '../app/ExportDialog'
import IiifImportDialog from '../app/IiifImportDialog'
import IngestionActivityBar from '../app/IngestionActivityBar'
import { useLiveAnnounce } from '../app/LiveAnnouncer'
import MovePositionDialog from '../app/MovePositionDialog'
import { ManageTagsDialog, PageTagFilterStrip } from '../app/PageTagComponents'
import { PageWall } from '../app/PageWall'
import { projectAccess } from '../app/projectAccess'
import { useDocumentTitle } from '../app/routeTitles'
import ShareDialog from '../app/ShareDialog'
import { PageTrashDrawer } from '../app/TrashDrawer'
import { ErrorNotice, PageSkeleton } from '../app/ui'
import XmlImportDialog from '../app/XmlImportDialog'
import ZipImportDialog from '../app/ZipImportDialog'
import { useI18n } from '../i18n'
import { apiGet } from '../lib/api'
import type { BulkWorkTarget } from '../lib/bulkWork'
import { pageLabel, sortPagesByOrder } from '../lib/pageLabel'
import { lastPageId, mergeNewPages } from '../lib/pageList'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import { applyRangeSelection } from '../lib/rangeSelect'
import type {
  PageItem,
  PageTagListResponse,
  PrefillEngines,
  Project,
  TrashedPageItem,
  WorkMember,
} from '../lib/types'
import { carriesFiles } from './project/helpers'
import { ProjectDeleteModal } from './project/ProjectDeleteModal'
import { ProjectHeader } from './project/ProjectHeader'
import { ProjectPagesTable } from './project/ProjectPagesTable'
import { ProjectPrimaryActionBar } from './project/ProjectPrimaryActionBar'
import { ProjectReportsSection } from './project/ProjectReportsSection'
import { ProjectSelectionBar } from './project/ProjectSelectionBar'
import { ProjectToolbar } from './project/ProjectToolbar'
import { useBatchTransform } from './project/useBatchTransform'
import { useProjectCollectionsAndOrder } from './project/useProjectCollectionsAndOrder'
import { useProjectImportJobs } from './project/useProjectImportJobs'
import { useProjectPageActions } from './project/useProjectPageActions'
import { useProjectTags } from './project/useProjectTags'
import { useProjectUploads } from './project/useProjectUploads'

export default function ProjectDetailPage() {
  const { t } = useI18n()
  const { id } = useParams<{ id: string }>()
  const projectId = Number(id)
  const auth = useAuth()
  const canAdminister = useCanAdminister()
  const announce = useLiveAnnounce()
  const reportUserId = auth.user?.id ?? 'local'

  const [project, setProject] = useState<Project | null>(null)
  useDocumentTitle(project ? t('nav.pages') : null, project?.name)
  const [projectLoading, setProjectLoading] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)
  const [pages, setPages] = useState<PageItem[]>([])
  const [pagesLoading, setPagesLoading] = useState(true)
  const [pageQuery, setPageQuery] = useState('')
  const [pageLimit, setPageLimit] = useState(50)
  const [error, setError] = useState<unknown>(null)
  const [engines, setEngines] = useState<PrefillEngines | null>(null)
  const [dragging, setDragging] = useState(false)

  const [selected, setSelected] = useState<Set<number>>(new Set())
  const selectionAnchorRef = useRef<number | null>(null)
  const [workMembers, setWorkMembers] = useState<WorkMember[]>([])
  const [assigneeFilter, setAssigneeFilter] = useState('')

  const [iiifOpen, setIiifOpen] = useState(false)
  const [xmlImportOpen, setXmlImportOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const [trashedPages, setTrashedPages] = useState<TrashedPageItem[]>([])
  const [trashLoading, setTrashLoading] = useState(false)
  const [trashError, setTrashError] = useState<unknown>(null)
  const [trashRetentionDays, setTrashRetentionDays] = useState(14)

  const [params, setParams] = useSearchParams()
  const view =
    params.get('view') === 'table' || params.get('vista') === 'tabella' ? 'table' : 'thumbs'
  const collectionFilter = parseCollectionFilter(
    params.get('collection') ?? params.get('collezione'),
  )
  const { overview: collections, refresh: refreshCollections } = useCollections(projectId)
  const hasCollections = (collections?.collections.length ?? 0) > 0

  const setParam = (key: string, value: string | null, legacyKey?: string) => {
    const next = new URLSearchParams(params)
    if (legacyKey) next.delete(legacyKey)
    if (value == null) next.delete(key)
    else next.set(key, value)
    setParams(next, { replace: true })
  }

  const refreshPages = async () => {
    const r = await apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)
    setPages(r.items)
  }

  const refreshProjectAndPages = () => {
    void refreshPages()
    void refreshCollections()
    apiGet<Project>(`/projects/${projectId}`)
      .then(setProject)
      .catch(() => undefined)
  }

  const refreshTrash = async () => {
    setTrashLoading(true)
    try {
      const r = await apiGet<{ items: TrashedPageItem[]; retention_days?: number }>(
        `/projects/${projectId}/trash/pages`,
      )
      setTrashedPages(r.items)
      setTrashError(null)
      if (r.retention_days != null) setTrashRetentionDays(r.retention_days)
    } catch (e) {
      // Keep the main workspace responsive if trash fails to load.
      setTrashError(e)
    } finally {
      setTrashLoading(false)
    }
  }

  const uploads = useProjectUploads({
    projectId,
    reportUserId,
    collectionFilter,
    setPages,
    setProject,
    setError,
    refreshCollections,
  })

  const importJobs = useProjectImportJobs({
    projectId,
    reportUserId,
    setPages,
    setProject,
    setError,
    refreshCollections,
  })

  const colOrder = useProjectCollectionsAndOrder({
    projectId,
    pages,
    setPages,
    selected,
    setSelected,
    clearSelectionAnchor: () => {
      selectionAnchorRef.current = null
    },
    collectionFilter,
    collections,
    refreshCollections,
    refreshPages,
    refreshTrash,
    setError,
    setParam,
  })

  const actions = useProjectPageActions({
    projectId,
    reportUserId,
    project,
    setProject,
    engines,
    canAdminister,
    selected,
    setSelected,
    setPages,
    setError,
    refreshPages,
    refreshCollections,
    refreshTrash,
  })

  useEffect(() => {
    const key = `project-scan:${projectId}`
    announce(uploads.busy ? t('project.scanningTitle') : '', { dedupeKey: key })
  }, [uploads.busy, projectId, announce, t])

  const tags = useProjectTags({
    projectId,
    setPages,
    selected,
    resetPageLimit: () => setPageLimit(50),
    setError,
  })
  const transform = useBatchTransform({ projectId, pages, setPages, selected, setError })

  const access = project ? projectAccess(project, auth) : null
  const canManage = access?.can_manage === true
  const canEdit = access?.can_edit === true

  useEffect(() => {
    if (!auth.enabled || !canManage) {
      setWorkMembers([])
      return
    }
    let alive = true
    apiGet<{ items: WorkMember[] }>(`/projects/${projectId}/work-members`)
      .then((res) => {
        if (alive) setWorkMembers(res.items)
      })
      .catch(() => {
        if (alive) setWorkMembers([])
      })
    return () => {
      alive = false
    }
  }, [auth.enabled, canManage, projectId])

  // A file dropped beside the drop area must not replace the app with the file.
  useEffect(() => {
    const cancel = (e: DragEvent) => {
      if (e.dataTransfer && carriesFiles(e.dataTransfer)) e.preventDefault()
    }
    window.addEventListener('dragover', cancel)
    window.addEventListener('drop', cancel)
    return () => {
      window.removeEventListener('dragover', cancel)
      window.removeEventListener('drop', cancel)
    }
  }, [])

  const selectedBulkTargets = useMemo<BulkWorkTarget[]>(
    () =>
      pages
        .filter((p) => selected.has(p.id))
        .map((p) => ({
          pageId: p.id,
          state: p.work?.state ?? 'annotation',
          assigneeId: p.work?.assignee_id ?? null,
          reviewerId: p.work?.reviewer_id ?? null,
          version: p.work?.version ?? 0,
        })),
    [pages, selected],
  )

  const bulkAssign = useBulkWorkAssign({
    projectId,
    targets: selectedBulkTargets,
    setSelected,
    onClearSelectionAnchor: () => {
      selectionAnchorRef.current = null
    },
    onSuccess: (res) => {
      const updatedById = new Map(res.items.map((item) => [item.page_id, item]))
      if (updatedById.size > 0) {
        setPages((cur) =>
          cur.map((p) => {
            const nextWork = updatedById.get(p.id)
            if (!nextWork) return p
            const nextStatus =
              p.status === 'qa' || p.status === 'approved' || p.status === 'exported'
                ? 'annotated'
                : p.status
            return { ...p, work: nextWork, status: nextStatus }
          }),
        )
      }
    },
    onError: setError,
  })

  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    const isAbort = (e: unknown) =>
      controller.signal.aborted || (e instanceof Error && e.name === 'AbortError')
    setProject(null)
    setProjectLoading(true)
    setPages([])
    setPagesLoading(true)
    setError(null)
    setPageQuery('')
    setPageLimit(50)
    setSelected(new Set())
    selectionAnchorRef.current = null
    setAssigneeFilter('')
    tags.setActiveTagIds(new Set())
    tags.setTagNotice(null)
    bulkAssign.resetResult()
    apiGet<Project>(`/projects/${projectId}`, { signal: controller.signal })
      .then((p) => {
        if (!alive || controller.signal.aborted) return
        setProject(p)
        writeActiveProject(p.id)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setError(e)
      })
      .finally(() => {
        if (alive && !controller.signal.aborted) setProjectLoading(false)
      })
    apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`, { signal: controller.signal })
      .then((r) => {
        if (alive && !controller.signal.aborted) setPages(r.items)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setError(e)
      })
      .finally(() => {
        if (alive && !controller.signal.aborted) setPagesLoading(false)
      })
    apiGet<PageTagListResponse>(`/projects/${projectId}/tags`, { signal: controller.signal })
      .then((res) => {
        if (alive && !controller.signal.aborted) tags.setProjectTags(res?.items ?? [])
      })
      .catch((e) => {
        if (alive && !isAbort(e)) tags.setProjectTags([])
      })
    apiGet<PrefillEngines>('/system/prefill-engines', { signal: controller.signal })
      .then((e) => {
        if (alive && !controller.signal.aborted) setEngines(e)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setEngines(null)
      })
    return () => {
      alive = false
      controller.abort()
      uploads.cancelScan()
      uploads.resetBusyState()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, reloadKey])

  useEffect(() => {
    void refreshTrash()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, reloadKey])

  // Pages are committed in blocks during an import: refresh only newly created pages.
  const importing = uploads.uploading || importJobs.hasRegisteringZip || importJobs.hasRunningIiif
  const pagesRef = useRef(pages)
  pagesRef.current = pages
  const [importPollStart] = useState(() => Date.now())
  useQuery({
    queryKey: queryKeys.projectNewPages(projectId),
    enabled: importing,
    queryFn: async ({ signal }) => {
      const r = await apiGet<{ items: PageItem[] }>(
        `/projects/${projectId}/pages?after_id=${lastPageId(pagesRef.current)}`,
        { signal },
      )
      setPages((cur) => mergeNewPages(cur, r.items))
      return r.items
    },
    initialData: [],
    initialDataUpdatedAt: importPollStart,
    refetchInterval: importing ? 3000 : false,
    ...POLLING_QUERY_DEFAULTS,
    staleTime: 3000,
  })

  const assigneeOptions = useMemo(() => {
    const map = new Map<number, string>()
    for (const m of workMembers) map.set(m.id, m.username)
    for (const p of pages) {
      if (p.work?.assignee_id != null && p.work.assignee_name) {
        map.set(p.work.assignee_id, p.work.assignee_name)
      }
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [workMembers, pages])
  const showWorkUi =
    auth.enabled || pages.some((p) => Boolean(p.work?.assignee_id || p.work?.reviewer_id))
  const orderedPages = useMemo(() => sortPagesByOrder(pages), [pages])
  const positionById = useMemo(
    () => new Map(orderedPages.map((page, index) => [page.id, index + 1])),
    [orderedPages],
  )
  const scopedPages = useMemo(() => {
    const inCollection = orderedPages.filter((page) => matchesCollection(page, collectionFilter))
    return assigneeFilter === '__unassigned'
      ? inCollection.filter((page) => !page.work?.assignee_id)
      : assigneeFilter
        ? inCollection.filter((page) => String(page.work?.assignee_id ?? '') === assigneeFilter)
        : inCollection
  }, [orderedPages, collectionFilter, assigneeFilter])
  const nonTagFilteredPages = useMemo(() => {
    const query = pageQuery.trim().toLocaleLowerCase()
    return query
      ? scopedPages.filter((page) => pageLabel(page).toLocaleLowerCase().includes(query))
      : scopedPages
  }, [scopedPages, pageQuery])
  const tagCountById = useMemo(() => {
    const counts = new Map<number, number>()
    for (const tag of tags.projectTags) counts.set(tag.id, 0)
    for (const page of nonTagFilteredPages) {
      for (const tid of page.tag_ids ?? []) {
        counts.set(tid, (counts.get(tid) ?? 0) + 1)
      }
    }
    return counts
  }, [tags.projectTags, nonTagFilteredPages])
  const filteredPages = useMemo(() => {
    if (tags.activeTagIds.size === 0) return nonTagFilteredPages
    const required = [...tags.activeTagIds]
    return nonTagFilteredPages.filter((page) => {
      const assigned = page.tag_ids
      if (!assigned || assigned.length === 0) return false
      return required.every((tid) => assigned.includes(tid))
    })
  }, [nonTagFilteredPages, tags.activeTagIds])
  const selectedPages = useMemo(() => pages.filter((p) => selected.has(p.id)), [pages, selected])

  const filteredPageIds = useMemo(() => filteredPages.map((p) => p.id), [filteredPages])
  const allSelected = filteredPages.length > 0 && filteredPages.every((p) => selected.has(p.id))
  const toggleAll = () => {
    selectionAnchorRef.current = null
    setSelected(allSelected ? new Set() : new Set(filteredPageIds))
  }
  const toggleOne = (pid: number, shiftKey = false, orderedIds?: number[]) => {
    const order = orderedIds ?? filteredPageIds
    setSelected((cur) => {
      const res = applyRangeSelection(order, cur, pid, selectionAnchorRef.current, shiftKey)
      selectionAnchorRef.current = res.anchorId
      return res.selected
    })
  }

  if (!project && projectLoading) return <PageSkeleton label={t('common.loading')} />

  const dropAnywhere = canEdit && pages.length > 0

  return (
    <div
      className="p-3 data-[dragging]:outline-2 data-[dragging]:outline-dashed data-[dragging]:outline-[color:var(--color-sig)]"
      data-dragging={(dropAnywhere && dragging) || undefined}
      onDragOver={
        dropAnywhere
          ? (e) => {
              if (carriesFiles(e.dataTransfer)) {
                e.preventDefault()
                setDragging(true)
              }
            }
          : undefined
      }
      onDragLeave={
        dropAnywhere
          ? (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
            }
          : undefined
      }
      onDrop={
        dropAnywhere
          ? (e) => {
              e.preventDefault()
              setDragging(false)
              if (carriesFiles(e.dataTransfer)) void uploads.uploadFolder(e.dataTransfer.files)
            }
          : undefined
      }
    >
      {uploads.zipQueue.length > 0 && (
        <ZipImportDialog
          key={`${uploads.zipQueue[0].name}-${uploads.zipQueue.length}`}
          projectId={projectId}
          file={uploads.zipQueue[0]}
          collectionId={typeof collectionFilter === 'number' ? collectionFilter : null}
          onClose={() => {
            if (importJobs.finishedZipDialogJobId)
              importJobs.dismissJob(`zip:${importJobs.finishedZipDialogJobId}`)
            importJobs.setActiveZipDialogJobId(null)
            importJobs.setFinishedZipDialogJobId(null)
            uploads.setZipQueue((cur) => cur.slice(1))
          }}
          onJobStarted={(job) => {
            importJobs.setActiveZipDialogJobId(job.id ?? null)
            importJobs.setFinishedZipDialogJobId(null)
            importJobs.upsertZipJob(job)
          }}
          onJobFinished={(job) => {
            importJobs.setActiveZipDialogJobId(null)
            importJobs.setFinishedZipDialogJobId(job.id ?? null)
            importJobs.upsertZipJob(job)
          }}
          onImported={refreshProjectAndPages}
        />
      )}
      {iiifOpen && (
        <IiifImportDialog
          projectId={projectId}
          onClose={() => {
            if (importJobs.finishedIiifDialogJobId)
              importJobs.dismissJob(`iiif:${importJobs.finishedIiifDialogJobId}`)
            importJobs.setFinishedIiifDialogJobId(null)
            setIiifOpen(false)
          }}
          onJobStarted={(job) => {
            importJobs.setFinishedIiifDialogJobId(null)
            importJobs.upsertIiifJob(job)
          }}
          onJobFinished={(job) => {
            importJobs.setFinishedIiifDialogJobId(job.id)
            importJobs.upsertIiifJob(job)
          }}
          onImported={refreshProjectAndPages}
        />
      )}
      {xmlImportOpen && (
        <XmlImportDialog
          projectId={projectId}
          onClose={() => setXmlImportOpen(false)}
          onImported={refreshProjectAndPages}
        />
      )}
      {exportOpen && (
        <ExportDialog
          projectId={projectId}
          pages={pages}
          collectionsOverview={collections}
          initialCollection={collectionFilter}
          onClose={() => setExportOpen(false)}
        />
      )}

      <input
        ref={uploads.filesInputRef}
        type="file"
        multiple
        accept=".jpg,.jpeg,.png,.bmp,.webp,.tif,.tiff,.pdf,.zip"
        className="hidden"
        onChange={(e) => void uploads.uploadFolder(e.target.files)}
      />
      <input
        ref={uploads.folderInputRef}
        type="file"
        multiple
        onChange={(e) => void uploads.uploadFolder(e.target.files)}
        className="hidden"
        {...({ webkitdirectory: '', directory: '' } as InputHTMLAttributes<HTMLInputElement>)}
      />
      <input
        ref={uploads.checkInputRef}
        type="file"
        multiple
        onChange={(e) => void uploads.checkFolder(e.target.files)}
        className="hidden"
        {...({ webkitdirectory: '', directory: '' } as InputHTMLAttributes<HTMLInputElement>)}
      />

      <ProjectHeader
        projectId={projectId}
        project={project}
        pagesCount={pages.length}
        pagesLoading={pagesLoading}
        authEnabled={auth.enabled}
        access={access}
        canEdit={canEdit}
        canManage={canManage}
        uploading={uploads.uploading}
        busy={uploads.busy}
        hasRunningIiif={importJobs.hasRunningIiif}
        trashCount={trashedPages.length}
        trashFailed={trashError != null}
        trashOpen={trashOpen}
        reorderBusy={colOrder.reorderBusy}
        onPickFiles={() => uploads.filesInputRef.current?.click()}
        onPickFolder={() => uploads.folderInputRef.current?.click()}
        onCheckFolder={() => uploads.checkInputRef.current?.click()}
        onOpenIiif={() => setIiifOpen(true)}
        onOpenXmlImport={() => setXmlImportOpen(true)}
        onScan={() => void uploads.scan()}
        onOpenExport={() => setExportOpen(true)}
        onOpenTrash={() => {
          setTrashOpen(true)
          void refreshTrash()
        }}
        onOpenShare={() => setShareOpen(true)}
        onResetPageOrder={() => void colOrder.resetPageOrder()}
        onRequestDeleteProject={() => {
          actions.setTypedName('')
          actions.setConfirmingDelete(true)
        }}
      />

      {error != null && (
        <div className="mb-3">
          <ErrorNotice
            error={error}
            onRetry={!project ? () => setReloadKey((n) => n + 1) : undefined}
            retrying={projectLoading}
            onDismiss={project ? () => setError(null) : undefined}
          />
        </div>
      )}

      {canEdit && !pagesLoading && (
        <ProjectPrimaryActionBar
          projectId={projectId}
          project={project}
          pages={pages}
          scopedPages={scopedPages}
          busy={uploads.busy}
          uploading={uploads.uploading}
          hasRunningIiif={importJobs.hasRunningIiif}
          recognizing={actions.recognizing}
          engine={actions.engine}
          activeModelName={actions.activeModelName}
          dragging={dragging}
          setDragging={setDragging}
          onUploadFiles={(files) => void uploads.uploadFolder(files)}
          onScan={() => void uploads.scan()}
          onPickFiles={() => uploads.filesInputRef.current?.click()}
          onPickFolder={() => uploads.folderInputRef.current?.click()}
          onOpenIiif={() => setIiifOpen(true)}
          onRecognizeUnread={(pageIds) => void actions.recognizeUnread(pageIds)}
        />
      )}

      <IngestionActivityBar
        uploadProgress={uploads.uploadProgress}
        uploadRetry={uploads.uploadRetry}
        queuedUploadCount={uploads.queuedUploadFiles.length}
        uploadCancelled={uploads.uploadCancelled}
        onCancelUpload={uploads.cancelUpload}
        onDismissUploadCancelled={() => uploads.setUploadCancelled(null)}
        zipJobs={importJobs.visibleZipJobs}
        zipWaitingCount={
          importJobs.activeZipDialogJobId
            ? Math.max(0, uploads.zipQueue.length - 1)
            : uploads.zipQueue.length
        }
        iiifJobs={importJobs.visibleIiifJobs}
        stoppingIiifIds={importJobs.stoppingIiifIds}
        onStopIiif={(jobId) => void importJobs.stopIiifJob(jobId)}
        onDismissJob={importJobs.dismissJob}
      />

      <ProjectReportsSection
        project={project}
        error={error}
        canEdit={canEdit}
        busy={uploads.busy}
        uploading={uploads.uploading}
        scanProgress={uploads.scanProgress}
        folderCheck={uploads.folderCheck}
        onDismissFolderCheck={() => uploads.setFolderCheck(null)}
        onUploadMissing={(files) => void uploads.uploadFolder(files, { checked: true })}
        report={uploads.report}
        onClearReport={uploads.clearReport}
        failedFiles={uploads.failedFiles}
        onRetryFailed={(files) => void uploads.uploadFolder(files, { checked: true })}
      />

      {colOrder.nameDialog && (
        <CollectionNameDialog
          collection={colOrder.nameDialog.collection}
          busy={colOrder.dialogBusy}
          error={colOrder.dialogError}
          onSubmit={(name) => void colOrder.saveName(name)}
          onClose={() => {
            colOrder.setNameDialog(null)
            colOrder.setDialogError(null)
          }}
        />
      )}
      {colOrder.deleteDialog && (
        <DeleteCollectionDialog
          collection={colOrder.deleteDialog}
          canDeletePages={canManage}
          busy={colOrder.dialogBusy}
          onConfirm={(mode) => void colOrder.deleteCollection(mode)}
          onClose={() => colOrder.setDeleteDialog(null)}
        />
      )}
      {tags.manageTagsOpen && (
        <ManageTagsDialog
          tags={tags.projectTags}
          onCreate={tags.createPageTag}
          onUpdate={tags.updatePageTag}
          onDelete={tags.deletePageTag}
          onClose={() => tags.setManageTagsOpen(false)}
        />
      )}

      <div
        className={
          hasCollections && collections ? 'grid gap-4 md:grid-cols-[236px_minmax(0,1fr)]' : ''
        }
      >
        {hasCollections && collections && (
          <CollectionsPanel
            overview={collections}
            active={collectionFilter}
            canEdit={canEdit}
            onSelect={colOrder.selectCollection}
            onCreate={() => colOrder.setNameDialog({ collection: null })}
            onRename={(collection) => colOrder.setNameDialog({ collection })}
            onDelete={colOrder.setDeleteDialog}
            onClearCover={(collection) => void colOrder.setCover(collection.id, null)}
            onDropPages={(ids, target) => void colOrder.movePages(ids, target)}
          />
        )}
        <div className="min-w-0">
          {pages.length > 0 && (
            <ProjectToolbar
              view={view}
              onViewChange={(v) => setParam('view', v === 'table' ? 'table' : null, 'vista')}
              pageQuery={pageQuery}
              onPageQueryChange={(q) => {
                setPageQuery(q)
                setPageLimit(50)
              }}
              showWorkUi={showWorkUi}
              assigneeFilter={assigneeFilter}
              assigneeOptions={assigneeOptions}
              onAssigneeFilterChange={(value) => {
                setAssigneeFilter(value)
                setSelected(new Set())
                selectionAnchorRef.current = null
              }}
              canEdit={canEdit}
              pagesCount={pages.length}
              approveNotice={actions.approveNotice}
              approveDrafts={actions.approveDrafts}
              onApproveDraftsChange={actions.setApproveDrafts}
              approveBusy={actions.approveBusy}
              onApproveAll={() => void actions.bulkApprove(null)}
              showCreateCollection={Boolean(canEdit && collections && !hasCollections)}
              onCreateCollection={() => colOrder.setNameDialog({ collection: null })}
            />
          )}

          {pages.length > 0 && (
            <PageTagFilterStrip
              tags={tags.projectTags}
              activeTagIds={tags.activeTagIds}
              countByTagId={tagCountById}
              canEdit={canEdit}
              onToggleTag={tags.toggleTagFilter}
              onClearTags={tags.clearTagFilters}
              onManageTags={() => tags.setManageTagsOpen(true)}
            />
          )}

          {canEdit && pages.length > 0 && selected.size > 0 && (
            <ProjectSelectionBar
              selected={selected}
              totalPages={pages.length}
              view={view}
              collections={collections}
              hasCollections={hasCollections}
              reorderBusy={colOrder.reorderBusy}
              coverCandidate={colOrder.coverCandidate}
              coverCollection={colOrder.coverCollection}
              showBulkAssign={auth.enabled && canManage}
              workMembers={workMembers}
              bulkAssignee={bulkAssign.assignee}
              bulkReviewer={bulkAssign.reviewer}
              onBulkAssigneeChange={bulkAssign.setAssignee}
              onBulkReviewerChange={bulkAssign.setReviewer}
              bulkAssignBusy={bulkAssign.busy}
              onBulkAssignApply={() => void bulkAssign.apply()}
              approveBusy={actions.approveBusy}
              bulkDraft={actions.bulkDraft}
              setBulkDraft={actions.setBulkDraft}
              bulkBusy={actions.bulkBusy}
              hasBulkDraft={actions.hasBulkDraft}
              onMovePages={(ids, target) => void colOrder.movePages(ids, target)}
              onCreateCollection={() => colOrder.setNameDialog({ collection: null })}
              onOpenMovePosition={colOrder.openMovePosition}
              tags={tags.projectTags}
              selectedPages={selectedPages}
              tagBusy={tags.tagBusy}
              onApplyTags={tags.bulkAssignTags}
              onManageTags={() => tags.setManageTagsOpen(true)}
              transformRunning={transform.transformRunning}
              selectedAnnotatedCount={transform.selectedAnnotatedCount}
              onTransform={transform.requestBatchTransform}
              onSetCover={(cid, pid) => void colOrder.setCover(cid, pid)}
              onApproveSelected={(ids) => void actions.bulkApprove(ids)}
              onSetGoldSet={() => void actions.setGoldSet()}
              onDeleteSelected={(ids) => void actions.removePages(ids)}
              onClearSelection={() => setSelected(new Set())}
              onApplyBulk={(e) => void actions.applyBulk(e)}
            />
          )}

          {colOrder.moveNotice && selected.size === 0 && (
            <p role="status" className="mb-3 text-xs text-[color:var(--color-ok)]">
              {colOrder.moveNotice}
            </p>
          )}
          {tags.tagNotice && selected.size === 0 && (
            <p role="status" className="mb-3 text-xs text-[color:var(--color-ok)]">
              {tags.tagNotice}
            </p>
          )}
          <BulkWorkResultBanner
            className="mb-3"
            notice={bulkAssign.notice}
            skipped={bulkAssign.skipped}
            resolvePageLabel={(pageId) => {
              const match = pages.find((p) => p.id === pageId)
              return match ? pageLabel(match) : `#${pageId}`
            }}
          />

          {transform.transformJob && (
            <BatchTransformBanner
              job={transform.transformJob}
              cancelling={transform.transformCancelling}
              onCancel={() => void transform.cancelBatchTransform()}
              onDismiss={() => transform.dismissTransform()}
              resolvePageLabel={(pageId) => {
                const match = pages.find((p) => p.id === pageId)
                return match ? pageLabel(match) : `#${pageId}`
              }}
            />
          )}

          {view === 'thumbs' &&
            pages.length > 0 &&
            (filteredPages.length > 0 ? (
              <PageWall
                pages={filteredPages}
                loading={false}
                hideSearch
                positionById={positionById}
                filtered={Boolean(pageQuery.trim() || assigneeFilter || tags.activeTagIds.size > 0)}
                onReorder={canEdit ? (req) => void colOrder.reorderPages(req) : undefined}
                thumbVersions={transform.thumbVersions}
                tagsById={tags.tagsById}
                selection={
                  canEdit
                    ? {
                        selected,
                        onToggle: toggleOne,
                        onSelect: (ids) => setSelected(new Set(ids)),
                      }
                    : undefined
                }
              />
            ) : (
              <div className="flex flex-col items-start gap-2 py-6 text-sm text-[color:var(--color-ink-2)]">
                <p>
                  {tags.activeTagIds.size > 0
                    ? t('pageTags.noMatchingPages')
                    : t(
                        pageQuery.trim()
                          ? 'recognition.noFilteredPages'
                          : 'collections.emptyCollection',
                      )}
                </p>
                {tags.activeTagIds.size > 0 && (
                  <button type="button" className="btn btn-sm" onClick={tags.clearTagFilters}>
                    {t('pageTags.clear')}
                  </button>
                )}
              </div>
            ))}

          {view === 'table' && pages.length > 0 && (
            <ProjectPagesTable
              projectId={projectId}
              project={project}
              totalPages={pages.length}
              pagesLoading={pagesLoading}
              filteredPages={filteredPages}
              pageLimit={pageLimit}
              onShowMore={() => setPageLimit((count) => count + 50)}
              pageQuery={pageQuery}
              canEdit={canEdit}
              showWorkUi={showWorkUi}
              selected={selected}
              allSelected={allSelected}
              positionById={positionById}
              tagsById={tags.tagsById}
              thumbVersions={transform.thumbVersions}
              onToggleAll={toggleAll}
              onToggleOne={(pid, shift) => toggleOne(pid, shift)}
              onUpdateField={(pid, field, value) => void actions.updateField(pid, field, value)}
              onApprovePage={(pid) => void actions.approvePage(pid)}
              onOpenMovePosition={colOrder.openMovePosition}
              onDeletePage={(pid) => void actions.removePages([pid])}
            />
          )}
        </div>
      </div>

      {trashOpen && (
        <PageTrashDrawer
          projectId={projectId}
          items={trashedPages}
          loading={trashLoading}
          loadError={trashError}
          onRetryLoad={() => void refreshTrash()}
          retentionDays={trashRetentionDays}
          canEdit={canEdit}
          onClose={() => setTrashOpen(false)}
          onChanged={async () => {
            await Promise.all([
              refreshTrash(),
              refreshPages(),
              refreshCollections(),
              apiGet<Project>(`/projects/${projectId}`)
                .then(setProject)
                .catch(() => undefined),
            ])
          }}
        />
      )}

      {shareOpen && project && (
        <ShareDialog
          projectId={projectId}
          projectName={project.name}
          canManage={canManage}
          onAccessChanged={() => {
            void apiGet<Project>(`/projects/${projectId}`).then(setProject).catch(setError)
          }}
          onClose={() => setShareOpen(false)}
        />
      )}

      {colOrder.movePosIds && colOrder.movePosIds.length > 0 && (
        <MovePositionDialog
          count={colOrder.movePosIds.length}
          totalPages={pages.length}
          currentPosition={
            colOrder.movePosIds.length === 1
              ? (positionById.get(colOrder.movePosIds[0]) ?? null)
              : null
          }
          busy={colOrder.reorderBusy}
          error={colOrder.movePosError}
          onDismissError={() => colOrder.setMovePosError(null)}
          onSubmit={(targetPosition) =>
            void colOrder.reorderPages({ pageIds: colOrder.movePosIds ?? [], targetPosition })
          }
          onClose={colOrder.closeMovePosition}
        />
      )}

      {actions.confirmingDelete && project && (
        <ProjectDeleteModal
          project={project}
          pagesCount={pages.length}
          typedName={actions.typedName}
          onTypedNameChange={actions.setTypedName}
          deleting={actions.deleting}
          onConfirm={() => void actions.removeProject()}
          onClose={() => actions.setConfirmingDelete(false)}
        />
      )}
    </div>
  )
}
