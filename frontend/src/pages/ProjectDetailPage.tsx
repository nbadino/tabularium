import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { InputHTMLAttributes, ReactNode, SubmitEvent } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { writeActiveProject } from '../app/activeProject'
import { useAuth, useCanAdminister } from '../app/auth'
import BatchTransformBanner, { batchTransformActionLabel } from '../app/BatchTransformBanner'
import { BulkAssignControls, BulkWorkResultBanner, useBulkWorkAssign } from '../app/BulkWorkAssign'
import { CollectionNameDialog, DeleteCollectionDialog } from '../app/CollectionDialogs'
import CollectionsPanel from '../app/CollectionsPanel'
import type { CollectionFilter } from '../app/collections'
import { matchesCollection, parseCollectionFilter, useCollections } from '../app/collections'
import { useConfirm } from '../app/confirm'
import { DataTable, Th } from '../app/DataTable'
import ExportDialog from '../app/ExportDialog'
import type { IiifJob } from '../app/IiifImportDialog'
import IiifImportDialog from '../app/IiifImportDialog'
import IngestionActivityBar from '../app/IngestionActivityBar'
import {
  IconCheck,
  IconEnv,
  IconReset,
  IconRotate180,
  IconRotateCcw,
  IconRotateCw,
  IconScan,
  IconSliders,
  IconTrash,
  IconUsers,
} from '../app/icons'
import { useInference } from '../app/inference'
import { useLiveAnnounce } from '../app/LiveAnnouncer'
import MovePositionDialog from '../app/MovePositionDialog'
import {
  BulkTagsMenu,
  ManageTagsDialog,
  PageTagBadge,
  PageTagFilterStrip,
} from '../app/PageTagComponents'
import type { PageReorderRequest } from '../app/PageWall'
import { PAGES_MIME, PageWall } from '../app/PageWall'
import { takeUpload } from '../app/pendingUpload'
import { accessLabel, projectAccess } from '../app/projectAccess'
import { modelsHubPath, projectPath } from '../app/projectPaths'
import { useDocumentTitle } from '../app/routeTitles'
import ShareDialog from '../app/ShareDialog'
import { PageTrashDrawer } from '../app/TrashDrawer'
import {
  Badge,
  ErrorNotice,
  Field,
  LoadingGrid,
  Menu,
  Modal,
  Module,
  PageSkeleton,
  Progress,
  Select,
  WarnNotice,
} from '../app/ui'
import XmlImportDialog from '../app/XmlImportDialog'
import ZipImportDialog from '../app/ZipImportDialog'
import { getLocale, tn, useI18n } from '../i18n'
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from '../lib/api'
import type { BulkWorkTarget } from '../lib/bulkWork'
import { defaultEngine } from '../lib/defaultEngine'
import { API_BASE } from '../lib/endpoints'
import { describeError } from '../lib/errors'
import { cleanRelPath, pageLabel, sortPagesByOrder } from '../lib/pageLabel'
import { lastPageId, mergeNewPages } from '../lib/pageList'
import { primaryAction } from '../lib/primaryAction'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import { applyRangeSelection } from '../lib/rangeSelect'
import type {
  BatchTransformAngle,
  BatchTransformJob,
  BatchTransformOperation,
  BatchTransformPolicy,
  BatchTransformStartResponse,
  CollectionItem,
  PageItem,
  PageReorderResponse,
  PageTagColor,
  PageTagItem,
  PageTagListResponse,
  PrefillEngines,
  Project,
  RecognitionRun,
  ScanReport,
  TrashedPageItem,
  UploadCheck,
  WorkMember,
} from '../lib/types'
import { MANUAL_PAGE_STATUSES, PAGE_TYPES } from '../lib/types'
import type { RetryInfo } from '../lib/uploadBatches'
import {
  batchFiles,
  CHECK_CHUNK,
  mergeReports,
  sendWithRetry,
  sortFilesByName,
  splitByCheck,
} from '../lib/uploadBatches'
import { pages as pagesN, pageTypeLabel, STATUS_TONE, statusLabel } from '../lib/vocab'
import type { ZipJob } from '../lib/zipImport'
import { isZip, listZipJobs } from '../lib/zipImport'

/** Scoped per authenticated user and project so another account never inherits a previous scan report. */
const reportKey = (userId: string | number, id: number) => `tabularium.scanReport.${userId}.${id}`
const dismissedJobsKey = (userId: string | number, id: number) =>
  `tabularium.dismissedJobs.${userId}.${id}`

function loadDismissedJobs(userId: string | number, id: number): Set<string> {
  try {
    const raw = sessionStorage.getItem(dismissedJobsKey(userId, id))
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(
      Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [],
    )
  } catch {
    return new Set()
  }
}

function saveDismissedJobs(userId: string | number, id: number, keys: Set<string>) {
  try {
    sessionStorage.setItem(dismissedJobsKey(userId, id), JSON.stringify([...keys]))
  } catch {
    // ignore storage quota errors
  }
}

function loadReport(userId: string | number, id: number): ScanReport | null {
  try {
    const raw = sessionStorage.getItem(reportKey(userId, id))
    return raw ? (JSON.parse(raw) as ScanReport) : null
  } catch {
    return null
  }
}

function cleanErrorPath(entry: string): string {
  const sep = entry.indexOf(': ')
  if (sep > 0) return `${cleanRelPath(entry.slice(0, sep))}${entry.slice(sep)}`
  return cleanRelPath(entry)
}

/** Files from outside: a page thumbnail dragged onto a collection also carries its image as a file. */
const carriesFiles = (data: DataTransfer) =>
  data.types.includes('Files') && !data.types.includes(PAGES_MIME)

export default function ProjectDetailPage() {
  const { t } = useI18n()
  const confirm = useConfirm()
  const { id } = useParams<{ id: string }>()
  const projectId = Number(id)
  const navigate = useNavigate()

  const [project, setProject] = useState<Project | null>(null)
  useDocumentTitle(project ? t('nav.pages') : null, project?.name)
  const [projectLoading, setProjectLoading] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)
  const [pages, setPages] = useState<PageItem[]>([])
  const [busy, setBusy] = useState(false)
  const [pagesLoading, setPagesLoading] = useState(true)
  const [pageQuery, setPageQuery] = useState('')
  const [pageLimit, setPageLimit] = useState(50)
  const auth = useAuth()
  const reportUserId = auth.user?.id ?? 'local'
  const [scanProgress, setScanProgress] = useState<{
    current: number
    total: number
    file?: string
  }>({ current: 0, total: 0 })
  const queryClient = useQueryClient()
  const [report, setReport] = useState<ScanReport | null>(() => loadReport(reportUserId, projectId))
  const [error, setError] = useState<unknown>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [typedName, setTypedName] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const selectionAnchorRef = useRef<number | null>(null)
  const shiftClickRef = useRef(false)
  const [workMembers, setWorkMembers] = useState<WorkMember[]>([])
  const [assigneeFilter, setAssigneeFilter] = useState('')
  const [approveDrafts, setApproveDrafts] = useState(false)
  const [approveBusy, setApproveBusy] = useState(false)
  const [approveNotice, setApproveNotice] = useState<string | null>(null)
  const filesInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const checkInputRef = useRef<HTMLInputElement>(null)
  // Files sent so far in an upload, to show where a long one is.
  const [uploadProgress, setUploadProgress] = useState<{ sent: number; total: number } | null>(null)
  const [uploadRetry, setUploadRetry] = useState<RetryInfo | null>(null)
  const [uploadCancelled, setUploadCancelled] = useState<{ sent: number; total: number } | null>(
    null,
  )
  const [failedFiles, setFailedFiles] = useState<File[]>([])
  const [queuedUploadFiles, setQueuedUploadFiles] = useState<File[]>([])
  const queuedUploadRef = useRef<File[]>([])
  const uploadAbortRef = useRef<AbortController | null>(null)
  const uploadingRef = useRef(false)
  // A folder checked against the project without uploading: what it still lacks.
  const [folderCheck, setFolderCheck] = useState<{
    folder: string
    total: number
    missing: File[]
  } | null>(null)
  const [uploading, setUploading] = useState(false)
  const [dismissedJobs, setDismissedJobs] = useState<Set<string>>(() =>
    loadDismissedJobs(reportUserId, projectId),
  )
  const [stoppingIiifIds, setStoppingIiifIds] = useState<Set<string>>(() => new Set())
  const [activeZipDialogJobId, setActiveZipDialogJobId] = useState<string | null>(null)
  const [finishedZipDialogJobId, setFinishedZipDialogJobId] = useState<string | null>(null)
  const [finishedIiifDialogJobId, setFinishedIiifDialogJobId] = useState<string | null>(null)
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
  // The collection being looked at lives in the URL, next to the view.
  const collectionFilter = parseCollectionFilter(
    params.get('collection') ?? params.get('collezione'),
  )
  const { overview: collections, refresh: refreshCollections } = useCollections(projectId)
  const hasCollections = (collections?.collections.length ?? 0) > 0
  const [nameDialog, setNameDialog] = useState<{ collection: CollectionItem | null } | null>(null)
  const [deleteDialog, setDeleteDialog] = useState<CollectionItem | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [moveNotice, setMoveNotice] = useState<string | null>(null)
  const [movePosIds, setMovePosIds] = useState<number[] | null>(null)
  const [movePosError, setMovePosError] = useState<unknown>(null)
  const [reorderBusy, setReorderBusy] = useState(false)
  const [transformJob, setTransformJob] = useState<BatchTransformJob | null>(null)
  const [transformCancelling, setTransformCancelling] = useState(false)
  const [transformConfirm, setTransformConfirm] = useState<{
    pageIds: number[]
    operation: BatchTransformOperation
    angle: BatchTransformAngle | null
    annotatedCount: number
    policy: BatchTransformPolicy
  } | null>(null)
  const [thumbVersions, setThumbVersions] = useState<Record<number, number>>({})
  const [projectTags, setProjectTags] = useState<PageTagItem[]>([])
  const [activeTagIds, setActiveTagIds] = useState<Set<number>>(() => new Set())
  const [manageTagsOpen, setManageTagsOpen] = useState(false)
  const [tagBusy, setTagBusy] = useState(false)
  const [tagNotice, setTagNotice] = useState<string | null>(null)
  const setParam = (key: string, value: string | null, legacyKey?: string) => {
    const next = new URLSearchParams(params)
    if (legacyKey) next.delete(legacyKey)
    if (value == null) next.delete(key)
    else next.set(key, value)
    setParams(next, { replace: true })
  }
  const [engines, setEngines] = useState<PrefillEngines | null>(null)
  const [recognizing, setRecognizing] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [iiifOpen, setIiifOpen] = useState(false)
  // ZIP archives go through their own dialog, one at a time.
  const [zipQueue, setZipQueue] = useState<File[]>([])
  const inference = useInference()
  const canAdminister = useCanAdminister()
  const announce = useLiveAnnounce()

  useEffect(() => {
    const key = `project-scan:${projectId}`
    if (busy) {
      announce(t('project.scanningTitle'), { dedupeKey: key })
    } else {
      announce('', { dedupeKey: key })
    }
  }, [busy, projectId, announce, t])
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

  useEffect(() => {
    setReport(loadReport(reportUserId, projectId))
    setDismissedJobs(loadDismissedJobs(reportUserId, projectId))
    setFailedFiles([])
    setUploadCancelled(null)
  }, [projectId, reportUserId])

  const mountedRef = useRef(true)
  const activeProjectIdRef = useRef(projectId)
  activeProjectIdRef.current = projectId
  const scanAbortRef = useRef<AbortController | null>(null)
  const scanTimerRef = useRef<number | null>(null)

  const cancelScan = () => {
    scanAbortRef.current?.abort()
    scanAbortRef.current = null
    if (scanTimerRef.current != null) {
      window.clearTimeout(scanTimerRef.current)
      scanTimerRef.current = null
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelScan()
    }
  }, [])

  useEffect(() => {
    if (!uploading) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [uploading])

  const dismissJob = (key: string) => {
    setDismissedJobs((cur) => {
      const next = new Set(cur)
      next.add(key)
      saveDismissedJobs(reportUserId, projectId, next)
      return next
    })
  }

  const zipJobsQuery = useQuery({
    queryKey: queryKeys.projectZipJobs(projectId),
    enabled: Number.isFinite(projectId) && projectId > 0,
    queryFn: ({ signal }) => listZipJobs(projectId, signal),
    refetchInterval: (query) =>
      query.state.data?.some((j) => j.status === 'running') ? 1000 : false,
    ...POLLING_QUERY_DEFAULTS,
  })

  const iiifJobsQuery = useQuery({
    queryKey: queryKeys.projectIiifJobs(projectId),
    enabled: Number.isFinite(projectId) && projectId > 0,
    queryFn: async ({ signal }) => {
      const res = await apiGet<{ items: IiifJob[] }>(`/projects/${projectId}/iiif/jobs`, { signal })
      return res.items
    },
    refetchInterval: (query) =>
      query.state.data?.some((j) => j.status === 'running') ? 1000 : false,
    ...POLLING_QUERY_DEFAULTS,
  })

  const zipJobs = zipJobsQuery.data ?? []
  const iiifJobs = iiifJobsQuery.data ?? []
  const visibleZipJobs = useMemo(
    () => zipJobs.filter((j) => j.status === 'running' || !dismissedJobs.has(`zip:${j.id ?? ''}`)),
    [zipJobs, dismissedJobs],
  )
  const visibleIiifJobs = useMemo(
    () => iiifJobs.filter((j) => j.status === 'running' || !dismissedJobs.has(`iiif:${j.id}`)),
    [iiifJobs, dismissedJobs],
  )
  const hasRegisteringZip = zipJobs.some((j) => j.status === 'running' && j.phase === 'registering')
  const hasRunningIiif = iiifJobs.some((j) => j.status === 'running')

  const upsertZipJob = (job: ZipJob) => {
    queryClient.setQueryData<ZipJob[]>(queryKeys.projectZipJobs(projectId), (cur = []) => {
      const rest = job.id ? cur.filter((item) => item.id !== job.id) : cur
      return [job, ...rest]
    })
    void queryClient.invalidateQueries({ queryKey: queryKeys.projectZipJobs(projectId) })
  }

  const upsertIiifJob = (job: IiifJob) => {
    queryClient.setQueryData<IiifJob[]>(queryKeys.projectIiifJobs(projectId), (cur = []) => {
      const rest = cur.filter((item) => item.id !== job.id)
      return [job, ...rest]
    })
    void queryClient.invalidateQueries({ queryKey: queryKeys.projectIiifJobs(projectId) })
  }

  const prevRunningJobsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const runningNow = new Set<string>()
    for (const j of zipJobs) {
      if (j.status === 'running' && j.id) runningNow.add(`zip:${j.id}`)
    }
    for (const j of iiifJobs) {
      if (j.status === 'running') runningNow.add(`iiif:${j.id}`)
    }
    let finishedAny = false
    for (const key of prevRunningJobsRef.current) {
      if (!runningNow.has(key)) finishedAny = true
    }
    prevRunningJobsRef.current = runningNow
    if (finishedAny) {
      void apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)
        .then((r) => setPages(r.items))
        .catch(() => undefined)
      void refreshCollections()
      apiGet<Project>(`/projects/${projectId}`)
        .then(setProject)
        .catch(() => undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zipJobs, iiifJobs, projectId])

  const stopIiifJob = async (jobId: string) => {
    setStoppingIiifIds((cur) => new Set(cur).add(jobId))
    try {
      await apiPost(`/projects/${projectId}/iiif/jobs/${jobId}/cancel`)
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectIiifJobs(projectId) })
    } catch (e) {
      setError(e)
      setStoppingIiifIds((cur) => {
        const next = new Set(cur)
        next.delete(jobId)
        return next
      })
    }
  }

  useEffect(() => {
    setTransformJob(null)
    setTransformCancelling(false)
    setTransformConfirm(null)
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
    onAnnotated: BatchTransformPolicy,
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
          on_annotated: onAnnotated,
        },
      )
      setTransformJob({
        id: started.job_id,
        project_id: projectId,
        status: 'running',
        operation,
        angle,
        on_annotated: onAnnotated,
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
    if (selectedAnnotatedCount > 0) {
      setTransformConfirm({
        pageIds,
        operation,
        angle,
        annotatedCount: selectedAnnotatedCount,
        policy: 'skip',
      })
      return
    }
    void startBatchTransform(pageIds, operation, angle, 'skip')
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
    setActiveTagIds(new Set())
    setTagNotice(null)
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
        if (alive && !controller.signal.aborted) setProjectTags(res?.items ?? [])
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setProjectTags([])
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
      cancelScan()
      if (mountedRef.current) {
        setBusy(false)
        setScanProgress({ current: 0, total: 0 })
      }
    }
  }, [projectId, reloadKey])

  const scan = async () => {
    const startedProjectId = projectId
    cancelScan()
    const controller = new AbortController()
    scanAbortRef.current = controller
    const isCurrent = () =>
      mountedRef.current &&
      activeProjectIdRef.current === startedProjectId &&
      !controller.signal.aborted
    const isAbort = (e: unknown) =>
      controller.signal.aborted || (e instanceof Error && e.name === 'AbortError')

    setBusy(true)
    setError(null)
    sessionStorage.removeItem(reportKey(reportUserId, startedProjectId))
    setReport(null)
    try {
      const started = await apiPost<{ job_id: string }>(
        `/projects/${startedProjectId}/scan/start`,
        undefined,
        { signal: controller.signal },
      )
      if (!isCurrent()) return
      let job: {
        status: string
        report?: ScanReport
        error?: string
        current?: number
        total?: number
        current_file?: string
      } = { status: 'running' }
      for (;;) {
        await new Promise<void>((resolve) => {
          if (controller.signal.aborted) {
            resolve()
            return
          }
          const onAbort = () => {
            if (scanTimerRef.current != null) {
              window.clearTimeout(scanTimerRef.current)
              scanTimerRef.current = null
            }
            resolve()
          }
          controller.signal.addEventListener('abort', onAbort, { once: true })
          scanTimerRef.current = window.setTimeout(() => {
            scanTimerRef.current = null
            controller.signal.removeEventListener('abort', onAbort)
            resolve()
          }, 500)
        })
        if (!isCurrent()) return
        job = await apiGet<typeof job>(
          `/projects/${startedProjectId}/scan/jobs/${started.job_id}`,
          { signal: controller.signal },
        )
        if (!isCurrent()) return
        setScanProgress({
          current: job.current ?? 0,
          total: job.total ?? 0,
          file: job.current_file,
        })
        if (job.status !== 'running') break
      }
      if (!isCurrent()) return
      if (job.status === 'error') throw new Error(job.error || 'Scansione fallita')
      const rep = job.report ?? {
        found_files: 0,
        registered: 0,
        duplicates: 0,
        unsupported: 0,
        errors: [],
      }
      if ((rep.missing ?? 0) > 0) {
        const confirmed = await confirm({
          title: t('project.missingPagesTitle'),
          message: t('project.missingPagesConfirm', { n: rep.missing ?? 0 }),
        })
        if (!isCurrent()) return
        if (confirmed) {
          await apiPost<ScanReport>(
            `/projects/${startedProjectId}/scan?confirm_missing=true`,
            undefined,
            { signal: controller.signal },
          )
          if (!isCurrent()) return
        }
      }
      setReport(rep)
      sessionStorage.setItem(reportKey(reportUserId, startedProjectId), JSON.stringify(rep))
      const r = await apiGet<{ items: PageItem[] }>(`/projects/${startedProjectId}/pages`, {
        signal: controller.signal,
      })
      if (!isCurrent()) return
      setPages(r.items)
      const updatedProject = await apiGet<Project>(`/projects/${startedProjectId}`, {
        signal: controller.signal,
      })
      if (!isCurrent()) return
      setProject(updatedProject)
    } catch (e) {
      if (!isCurrent() || isAbort(e)) return
      setError(e)
    } finally {
      if (scanAbortRef.current === controller) {
        scanAbortRef.current = null
        if (scanTimerRef.current != null) {
          window.clearTimeout(scanTimerRef.current)
          scanTimerRef.current = null
        }
        if (mountedRef.current) {
          setBusy(false)
          setScanProgress({ current: 0, total: 0 })
        }
      }
    }
  }

  /** Which of `files` the project already has (same name and size), asked in chunks. */
  const checkFiles = async (
    files: File[],
    signal?: AbortSignal,
  ): Promise<{ present: File[]; missing: File[] }> => {
    const present: File[] = []
    const missing: File[] = []
    for (let i = 0; i < files.length; i += CHECK_CHUNK) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const chunk = files.slice(i, i + CHECK_CHUNK)
      const answer = await apiPost<UploadCheck>(
        `/projects/${projectId}/import-upload/check`,
        { files: chunk.map((f) => ({ name: f.name, size: f.size })) },
        { signal },
      )
      const split = splitByCheck(chunk, answer.present_indexes)
      present.push(...split.present)
      missing.push(...split.missing)
    }
    return { present, missing }
  }

  const folderName = (files: File[]) =>
    files[0]?.webkitRelativePath?.split('/')[0] || files[0]?.name || ''

  const resetInputs = () => {
    if (folderInputRef.current) folderInputRef.current.value = ''
    if (filesInputRef.current) filesInputRef.current.value = ''
    if (checkInputRef.current) checkInputRef.current.value = ''
  }

  const cancelUpload = () => {
    queuedUploadRef.current = []
    setQueuedUploadFiles([])
    uploadAbortRef.current?.abort()
  }

  /**
   * Sends a folder in name order. Files the project already has are left out before
   * sending, a batch that fails is sent again, and one that still fails is retained so
   * the user can retry only the failed files in one click.
   */
  const uploadFolder = async (
    input: FileList | File[] | null,
    { checked = false }: { checked?: boolean } = {},
  ) => {
    if (!input || input.length === 0) return
    const all = Array.from(input)
    const zips = all.filter(isZip)
    if (zips.length) setZipQueue((cur) => [...cur, ...zips])
    const files = sortFilesByName(all.filter((file) => !isZip(file)))
    if (files.length === 0) {
      resetInputs()
      return
    }
    if (uploadingRef.current) {
      queuedUploadRef.current = [...queuedUploadRef.current, ...files]
      setQueuedUploadFiles(queuedUploadRef.current)
      resetInputs()
      return
    }
    uploadingRef.current = true
    setUploading(true)
    setError(null)
    setFolderCheck(null)
    setUploadRetry(null)
    setUploadCancelled(null)
    setFailedFiles([])
    sessionStorage.removeItem(reportKey(reportUserId, projectId))
    setReport(null)
    const controller = new AbortController()
    uploadAbortRef.current = controller
    let aborted = false
    try {
      let toSend = files
      let rep: ScanReport = {
        found_files: 0,
        registered: 0,
        duplicates: 0,
        unsupported: 0,
        errors: [],
        already_present: [],
        failed: [],
      }
      if (!checked) {
        setUploadProgress({ sent: 0, total: files.length })
        try {
          const split = await checkFiles(files, controller.signal)
          toSend = split.missing
          rep = {
            ...rep,
            found_files: split.present.length,
            duplicates: split.present.length,
            already_present: split.present.map((f) => f.name),
          }
        } catch (err) {
          if (
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === 'AbortError')
          ) {
            aborted = true
            setUploadCancelled({ sent: 0, total: files.length })
            return
          }
          // The check is an optimisation: the server skips files it already has anyway.
          toSend = files
        }
      }
      setReport(rep)
      const into = typeof collectionFilter === 'number' ? `?collection_id=${collectionFilter}` : ''
      let sent = 0
      let stop: unknown = null
      const retainedFailed: File[] = []
      setUploadProgress({ sent, total: toSend.length })
      // Batches keep each request under Cloudflare's 100 MB body limit.
      for (const batch of batchFiles(toSend)) {
        if (controller.signal.aborted) {
          aborted = true
          break
        }
        if (stop != null) {
          rep = mergeReports(rep, {
            found_files: batch.length,
            registered: 0,
            duplicates: 0,
            unsupported: 0,
            errors: [],
            failed: batch.map((f) => f.name),
          })
          retainedFailed.push(...batch)
          continue
        }
        try {
          const response = await sendWithRetry(
            (signal) => {
              const form = new FormData()
              batch.forEach((file) => {
                form.append('files', file, file.webkitRelativePath || file.name)
              })
              return fetch(`${API_BASE}/projects/${projectId}/import-upload${into}`, {
                method: 'POST',
                headers: { 'Accept-Language': getLocale() },
                body: form,
                signal,
              })
            },
            {
              signal: controller.signal,
              onRetry: (info) => setUploadRetry(info),
            },
          )
          setUploadRetry(null)
          if (response.ok) {
            rep = mergeReports(rep, (await response.json()) as ScanReport)
          } else {
            const failed: ScanReport = {
              found_files: batch.length,
              registered: 0,
              duplicates: 0,
              unsupported: 0,
              errors: [],
              failed: batch.map((f) => f.name),
            }
            rep = mergeReports(rep, failed)
            retainedFailed.push(...batch)
            // A refusal (expired session, no access, too large) will refuse every batch.
            if (response.status < 500 && response.status !== 408 && response.status !== 429) {
              stop = new Error(
                t('project.importFailed', {
                  status: response.status,
                  detail: await response.text(),
                }),
              )
            }
          }
        } catch (err) {
          setUploadRetry(null)
          if (
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === 'AbortError')
          ) {
            aborted = true
            break
          }
          rep = mergeReports(rep, {
            found_files: batch.length,
            registered: 0,
            duplicates: 0,
            unsupported: 0,
            errors: [],
            failed: batch.map((f) => f.name),
          })
          retainedFailed.push(...batch)
        }
        sent += batch.length
        setUploadProgress({ sent, total: toSend.length })
        setReport(rep)
      }
      if (aborted) {
        setUploadCancelled({ sent, total: toSend.length })
      }
      if (stop != null) setError(stop)
      setFailedFiles(retainedFailed)
      setReport(rep)
      sessionStorage.setItem(reportKey(reportUserId, projectId), JSON.stringify(rep))
      setPages((await apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)).items)
      void refreshCollections()
    } catch (e) {
      setError(e)
    } finally {
      uploadAbortRef.current = null
      uploadingRef.current = false
      setUploading(false)
      setUploadProgress(null)
      setUploadRetry(null)
      resetInputs()
      if (!aborted && queuedUploadRef.current.length > 0) {
        const next = queuedUploadRef.current
        queuedUploadRef.current = []
        setQueuedUploadFiles([])
        void uploadFolder(next)
      }
    }
  }

  // Files dropped on the home to create this project: it is new, so there is nothing to compare.
  useEffect(() => {
    const files = takeUpload(projectId)
    if (files) void uploadFolder(files, { checked: true })
  }, [projectId])

  /** Compares a folder with the project without sending anything. */
  const checkFolder = async (input: FileList | null) => {
    if (!input || input.length === 0) return
    const files = sortFilesByName(Array.from(input).filter((file) => !isZip(file)))
    setError(null)
    setUploading(true)
    try {
      const { missing } = await checkFiles(files)
      setFolderCheck({ folder: folderName(files), total: files.length, missing })
    } catch (e) {
      setError(e)
    } finally {
      setUploading(false)
      resetInputs()
    }
  }

  const updateField = async (pageId: number, field: string, value: string) => {
    setPages((cur) => cur.map((p) => (p.id === pageId ? { ...p, [field]: value } : p)))
    try {
      await apiPatch<PageItem>(`/pages/${pageId}`, { [field]: value || null })
    } catch (e) {
      // The list goes back to what the server has.
      void refreshPages().catch(() => undefined)
      setError(e)
    }
  }

  const [bulkDraft, setBulkDraft] = useState({
    issue_date: '',
    issue_no: '',
    page_type: '',
    status: '',
  })
  const [bulkBusy, setBulkBusy] = useState(false)

  useEffect(() => {
    if (selected.size === 0) {
      setBulkDraft({ issue_date: '', issue_no: '', page_type: '', status: '' })
    }
  }, [selected.size])

  const hasBulkDraft = Boolean(
    bulkDraft.issue_date || bulkDraft.issue_no.trim() || bulkDraft.page_type || bulkDraft.status,
  )

  /** Apply staged fields to all the selected pages on explicit submit. */
  const applyBulk = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    const ids = [...selected]
    const payload: Record<string, string> = {}
    if (bulkDraft.issue_date) payload.issue_date = bulkDraft.issue_date
    if (bulkDraft.issue_no.trim()) payload.issue_no = bulkDraft.issue_no.trim()
    if (bulkDraft.page_type) payload.page_type = bulkDraft.page_type
    if (bulkDraft.status) payload.status = bulkDraft.status
    if (ids.length === 0 || Object.keys(payload).length === 0 || bulkBusy) return
    setBulkBusy(true)
    setError(null)
    setPages((cur) => cur.map((p) => (selected.has(p.id) ? { ...p, ...payload } : p)))
    try {
      await Promise.all(ids.map((pid) => apiPatch<PageItem>(`/pages/${pid}`, payload)))
      setBulkDraft({ issue_date: '', issue_no: '', page_type: '', status: '' })
    } catch (err) {
      void refreshPages().catch(() => undefined)
      setError(err)
    } finally {
      setBulkBusy(false)
    }
  }

  const setGoldSet = async () => {
    if (!selected.size) return
    try {
      await apiPost(`/projects/${projectId}/gold-set`, [...selected])
    } catch (e) {
      setError(e)
    }
  }

  const approvePage = async (pageId: number) => {
    setError(null)
    try {
      await apiPost(`/pages/${pageId}/approve`)
      setPages((cur) => cur.map((p) => (p.id === pageId ? { ...p, status: 'approved' } : p)))
    } catch (e) {
      setError(e)
    }
  }

  const removePages = async (pageIds: number[]) => {
    if (pageIds.length === 0) return
    const ok = await confirm({
      title: tn('project.deletePages', pageIds.length),
      message: tn('project.deletePagesConfirm', pageIds.length),
      acceptLabel: t('common.delete'),
    })
    if (!ok) return
    setError(null)
    try {
      await apiPost(`/projects/${projectId}/pages/delete`, { page_ids: pageIds })
      const removed = new Set(pageIds)
      setPages((cur) => cur.filter((p) => !removed.has(p.id)))
      setSelected((cur) => {
        const next = new Set(cur)
        for (const pid of removed) next.delete(pid)
        return next
      })
      void refreshCollections()
      void refreshTrash()
      apiGet<Project>(`/projects/${projectId}`)
        .then(setProject)
        .catch(() => undefined)
    } catch (e) {
      setError(e)
    }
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

  useEffect(() => {
    void refreshTrash()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, reloadKey])

  const refreshPages = async () => {
    const r = await apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)
    setPages(r.items)
  }

  // Pages are committed in blocks during an import: refresh the list while one runs,
  // so they appear as they are created.
  const importing = uploading || hasRegisteringZip || hasRunningIiif
  const pagesRef = useRef(pages)
  pagesRef.current = pages
  const [importPollStart] = useState(() => Date.now())
  // Only the pages created since the last poll travel, not the whole list again.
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

  // Bulk approval: `pageIds` null = all the project's pages. Without `approveDrafts` the pages
  // with unverified drafts are left out; with the flag the drafts are confirmed (they become
  // truth) and approved.
  const bulkApprove = async (pageIds: number[] | null) => {
    setApproveBusy(true)
    setError(null)
    setApproveNotice(null)
    try {
      const res = await apiPost<{
        approved: number
        confirmed_blocks: number
        skipped_count: number
      }>(`/projects/${projectId}/pages/approve`, {
        page_ids: pageIds,
        confirm_drafts: approveDrafts,
      })
      setApproveNotice(
        t('project.approveResult', { approved: res.approved, skipped: res.skipped_count }),
      )
      setSelected(new Set())
      await refreshPages()
    } catch (e) {
      setError(e)
    } finally {
      setApproveBusy(false)
    }
  }

  const engine = defaultEngine(
    engines ? { recommended: engines.recommended, ocrAvailable: !!engines.ocr?.available } : null,
    inference,
  )

  // One click from "pages added" to "pages read": the same request as the
  // Recognitions tab, on the pages no engine has read yet (so no drafts to replace).
  const recognizeUnread = async (pageIds: number[]) => {
    setRecognizing(true)
    setError(null)
    try {
      const run = await apiPost<RecognitionRun>(`/projects/${projectId}/recognition-runs`, {
        page_ids: pageIds,
        engine,
        mode: 'replace_drafts',
        model_mode: 'native',
        stop_policy: canAdminister && engine === 'model' ? 'disable_inference' : 'none',
      })
      void queryClient.invalidateQueries({ queryKey: queryKeys.recognitionRuns })
      navigate(projectPath(projectId, `recognitions/${run.id}`))
    } catch (e) {
      setError(e)
      setRecognizing(false)
    }
  }

  const removeProject = async () => {
    if (!project || typedName !== project.name) return
    setDeleting(true)
    try {
      await apiDelete(`/projects/${projectId}?confirm=true`)
      sessionStorage.removeItem(reportKey(reportUserId, projectId))
      navigate('/projects')
    } catch (e) {
      setError(e)
      setDeleting(false)
      setConfirmingDelete(false)
    }
  }

  // The pages of the collection being looked at (all of them without a filter).
  // In file-name order, so a gap in an uploaded folder shows where it is.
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
    const byAssignee =
      assigneeFilter === '__unassigned'
        ? inCollection.filter((page) => !page.work?.assignee_id)
        : assigneeFilter
          ? inCollection.filter((page) => String(page.work?.assignee_id ?? '') === assigneeFilter)
          : inCollection
    return byAssignee
  }, [orderedPages, collectionFilter, assigneeFilter])
  const tagsById = useMemo(() => new Map(projectTags.map((tag) => [tag.id, tag])), [projectTags])
  const nonTagFilteredPages = useMemo(() => {
    const query = pageQuery.trim().toLocaleLowerCase()
    return query
      ? scopedPages.filter((page) => pageLabel(page).toLocaleLowerCase().includes(query))
      : scopedPages
  }, [scopedPages, pageQuery])
  const tagCountById = useMemo(() => {
    const counts = new Map<number, number>()
    for (const tag of projectTags) counts.set(tag.id, 0)
    for (const page of nonTagFilteredPages) {
      for (const tid of page.tag_ids ?? []) {
        counts.set(tid, (counts.get(tid) ?? 0) + 1)
      }
    }
    return counts
  }, [projectTags, nonTagFilteredPages])
  const filteredPages = useMemo(() => {
    if (activeTagIds.size === 0) return nonTagFilteredPages
    const required = [...activeTagIds]
    return nonTagFilteredPages.filter((page) => {
      const assigned = page.tag_ids
      if (!assigned || assigned.length === 0) return false
      return required.every((tid) => assigned.includes(tid))
    })
  }, [nonTagFilteredPages, activeTagIds])
  const selectedPages = useMemo(() => pages.filter((p) => selected.has(p.id)), [pages, selected])

  const refreshTags = async () => {
    try {
      const res = await apiGet<PageTagListResponse>(`/projects/${projectId}/tags`)
      setProjectTags(res?.items ?? [])
    } catch {
      /* ignore transient tag refresh errors */
    }
  }

  const toggleTagFilter = (tagId: number) => {
    setActiveTagIds((cur) => {
      const next = new Set(cur)
      if (next.has(tagId)) next.delete(tagId)
      else next.add(tagId)
      return next
    })
    setPageLimit(50)
  }

  const clearTagFilters = () => {
    setActiveTagIds(new Set())
    setPageLimit(50)
  }

  const createPageTag = async (name: string, color: PageTagColor) => {
    const created = await apiPost<PageTagItem>(`/projects/${projectId}/tags`, { name, color })
    setProjectTags((cur) =>
      [...cur, created].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
      ),
    )
  }

  const updatePageTag = async (tagId: number, name: string, color: PageTagColor) => {
    const updated = await apiPatch<PageTagItem>(`/projects/${projectId}/tags/${tagId}`, {
      name,
      color,
    })
    setProjectTags((cur) =>
      cur
        .map((tag) => (tag.id === tagId ? updated : tag))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
    )
  }

  const deletePageTag = async (tagId: number) => {
    await apiDelete(`/projects/${projectId}/tags/${tagId}`)
    setProjectTags((cur) => cur.filter((tag) => tag.id !== tagId))
    setActiveTagIds((cur) => {
      if (!cur.has(tagId)) return cur
      const next = new Set(cur)
      next.delete(tagId)
      return next
    })
    setPages((cur) =>
      cur.map((p) =>
        p.tag_ids?.includes(tagId) ? { ...p, tag_ids: p.tag_ids.filter((id) => id !== tagId) } : p,
      ),
    )
  }

  const bulkAssignTags = async (addTagIds: number[], removeTagIds: number[]) => {
    const pageIds = [...selected]
    if (!pageIds.length || tagBusy) return
    setTagBusy(true)
    setError(null)
    try {
      await apiPost(`/projects/${projectId}/pages/tags`, {
        page_ids: pageIds,
        add_tag_ids: addTagIds,
        remove_tag_ids: removeTagIds,
      })
      const idSet = new Set(pageIds)
      const removeSet = new Set(removeTagIds)
      const tagOrder = new Map(projectTags.map((tag, idx) => [tag.id, idx]))
      setPages((cur) =>
        cur.map((p) => {
          if (!idSet.has(p.id)) return p
          const next = new Set((p.tag_ids ?? []).filter((tid) => !removeSet.has(tid)))
          for (const tid of addTagIds) next.add(tid)
          const sorted = [...next].sort((a, b) => (tagOrder.get(a) ?? a) - (tagOrder.get(b) ?? b))
          return { ...p, tag_ids: sorted }
        }),
      )
      setTagNotice(tn('pageTags.bulkUpdated', pageIds.length))
      await refreshTags()
    } catch (e) {
      setError(e)
    } finally {
      setTagBusy(false)
    }
  }

  const selectCollection = (filter: CollectionFilter) => {
    setSelected(new Set())
    selectionAnchorRef.current = null
    setMoveNotice(null)
    setParam('collection', filter === 'all' ? null : String(filter), 'collezione')
  }

  const movePages = async (pageIds: number[], target: number | null, targetName?: string) => {
    if (!pageIds.length) return
    setError(null)
    try {
      await apiPost(`/projects/${projectId}/pages/collection`, {
        page_ids: pageIds,
        collection_id: target,
      })
      const ids = new Set(pageIds)
      setPages((cur) => cur.map((p) => (ids.has(p.id) ? { ...p, collection_id: target } : p)))
      setSelected(new Set())
      // A collection created a moment ago is not in `collections` yet: its name comes with the call.
      const name =
        target == null
          ? t('collections.none')
          : (targetName ?? collections?.collections.find((c) => c.id === target)?.name ?? '')
      setMoveNotice(tn('collections.moved', pageIds.length, { name }))
      await refreshCollections()
    } catch (e) {
      setError(e)
    }
  }

  const applyServerOrder = (res: PageReorderResponse) => {
    const orderMap = new Map(res.items.map((item) => [item.id, item.sort_order]))
    setPages((cur) =>
      sortPagesByOrder(
        cur.map((page) =>
          orderMap.has(page.id) ? { ...page, sort_order: orderMap.get(page.id) } : page,
        ),
      ),
    )
  }

  const reorderPages = async (
    req: PageReorderRequest | { pageIds: number[]; targetPosition: number },
  ) => {
    if (!req.pageIds.length || reorderBusy) return
    const isModal = 'targetPosition' in req
    setReorderBusy(true)
    if (isModal) {
      setMovePosError(null)
    } else {
      setError(null)
    }
    try {
      const payload = isModal
        ? { page_ids: req.pageIds, target_position: req.targetPosition }
        : {
            page_ids: req.pageIds,
            before_page_id: req.beforePageId,
            after_page_id: req.afterPageId,
          }
      const res = await apiPost<PageReorderResponse>(
        `/projects/${projectId}/pages/reorder`,
        payload,
      )
      if (res?.items?.length) {
        applyServerOrder(res)
      } else {
        await refreshPages()
      }
      setSelected(new Set())
      setMovePosIds(null)
      setMovePosError(null)
      const notice = isModal
        ? tn('reorder.moved', req.pageIds.length, { position: req.targetPosition })
        : tn('reorder.reordered', req.pageIds.length)
      setMoveNotice(notice)
      announce(notice)
    } catch (e) {
      if (isModal) {
        setMovePosError(e)
      } else {
        setError(e)
      }
    } finally {
      setReorderBusy(false)
    }
  }

  const resetPageOrder = async () => {
    if (reorderBusy) return
    const ok = await confirm({
      title: t('reorder.resetToFilename'),
      message: t('reorder.resetConfirm'),
      acceptLabel: t('reorder.resetAccept'),
    })
    if (!ok) return
    setReorderBusy(true)
    setError(null)
    try {
      const res = await apiPost<PageReorderResponse>(`/projects/${projectId}/pages/reorder`, {
        reset_to_filename: true,
      })
      if (res?.items?.length) {
        applyServerOrder(res)
      } else {
        await refreshPages()
      }
      const notice = t('reorder.resetDone')
      setMoveNotice(notice)
      announce(notice)
    } catch (e) {
      setError(e)
    } finally {
      setReorderBusy(false)
    }
  }

  const saveName = async (name: string) => {
    if (!nameDialog) return
    setDialogBusy(true)
    setDialogError(null)
    try {
      if (nameDialog.collection) {
        await apiPatch(`/projects/${projectId}/collections/${nameDialog.collection.id}`, { name })
      } else {
        const created = await apiPost<CollectionItem>(`/projects/${projectId}/collections`, {
          name,
        })
        // Pages picked before creating the collection go into it.
        if (selected.size) await movePages([...selected], created.id, created.name)
      }
      await refreshCollections()
      setNameDialog(null)
    } catch (e) {
      setDialogError(describeError(e).messaggio)
    } finally {
      setDialogBusy(false)
    }
  }

  const deleteCollection = async (mode: 'unassign' | 'delete') => {
    if (!deleteDialog) return
    setDialogBusy(true)
    try {
      await apiDelete(
        `/projects/${projectId}/collections/${deleteDialog.id}?pages=${mode}${mode === 'delete' ? '&confirm=true' : ''}`,
      )
      if (collectionFilter === deleteDialog.id) selectCollection('all')
      await refreshPages()
      await refreshCollections()
      if (mode === 'delete') void refreshTrash()
      setDeleteDialog(null)
    } catch (e) {
      setError(e)
      setDeleteDialog(null)
    } finally {
      setDialogBusy(false)
    }
  }

  const setCover = async (collectionId: number, pageId: number | null) => {
    setError(null)
    try {
      await apiPut(`/projects/${projectId}/collections/${collectionId}/cover`, { page_id: pageId })
      setSelected(new Set())
      const name = collections?.collections.find((c) => c.id === collectionId)?.name ?? ''
      setMoveNotice(
        t(pageId == null ? 'collections.coverCleared' : 'collections.coverSet', { name }),
      )
      await refreshCollections()
    } catch (e) {
      setError(e)
    }
  }
  // "Use as cover" needs one page that already sits in a collection.
  const coverCandidate =
    selected.size === 1
      ? (pages.find((p) => selected.has(p.id) && p.collection_id != null) ?? null)
      : null
  const coverCollection = coverCandidate
    ? (collections?.collections.find((c) => c.id === coverCandidate.collection_id) ?? null)
    : null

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

  const th =
    'px-2 py-1 text-left text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]'
  const td = 'px-2 py-1 align-middle'
  const errorCount = useMemo(() => report?.errors.length ?? 0, [report])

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
              if (carriesFiles(e.dataTransfer)) void uploadFolder(e.dataTransfer.files)
            }
          : undefined
      }
    >
      {zipQueue.length > 0 && (
        <ZipImportDialog
          key={`${zipQueue[0].name}-${zipQueue.length}`}
          projectId={projectId}
          file={zipQueue[0]}
          collectionId={typeof collectionFilter === 'number' ? collectionFilter : null}
          onClose={() => {
            if (finishedZipDialogJobId) dismissJob(`zip:${finishedZipDialogJobId}`)
            setActiveZipDialogJobId(null)
            setFinishedZipDialogJobId(null)
            setZipQueue((cur) => cur.slice(1))
          }}
          onJobStarted={(job) => {
            setActiveZipDialogJobId(job.id ?? null)
            setFinishedZipDialogJobId(null)
            upsertZipJob(job)
          }}
          onJobFinished={(job) => {
            setActiveZipDialogJobId(null)
            setFinishedZipDialogJobId(job.id ?? null)
            upsertZipJob(job)
          }}
          onImported={() => {
            void refreshPages()
            void refreshCollections()
            apiGet<Project>(`/projects/${projectId}`)
              .then(setProject)
              .catch(() => undefined)
          }}
        />
      )}
      {iiifOpen && (
        <IiifImportDialog
          projectId={projectId}
          onClose={() => {
            if (finishedIiifDialogJobId) dismissJob(`iiif:${finishedIiifDialogJobId}`)
            setFinishedIiifDialogJobId(null)
            setIiifOpen(false)
          }}
          onJobStarted={(job) => {
            setFinishedIiifDialogJobId(null)
            upsertIiifJob(job)
          }}
          onJobFinished={(job) => {
            setFinishedIiifDialogJobId(job.id)
            upsertIiifJob(job)
          }}
          onImported={() => {
            void refreshPages()
            void refreshCollections()
            apiGet<Project>(`/projects/${projectId}`)
              .then(setProject)
              .catch(() => undefined)
          }}
        />
      )}
      {xmlImportOpen && (
        <XmlImportDialog
          projectId={projectId}
          onClose={() => setXmlImportOpen(false)}
          onImported={() => {
            void refreshPages()
            void refreshCollections()
            apiGet<Project>(`/projects/${projectId}`)
              .then(setProject)
              .catch(() => undefined)
          }}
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
        ref={filesInputRef}
        type="file"
        multiple
        accept=".jpg,.jpeg,.png,.bmp,.webp,.tif,.tiff,.pdf,.zip"
        className="hidden"
        onChange={(e) => void uploadFolder(e.target.files)}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        onChange={(e) => void uploadFolder(e.target.files)}
        className="hidden"
        {...({ webkitdirectory: '', directory: '' } as InputHTMLAttributes<HTMLInputElement>)}
      />
      <input
        ref={checkInputRef}
        type="file"
        multiple
        onChange={(e) => void checkFolder(e.target.files)}
        className="hidden"
        {...({ webkitdirectory: '', directory: '' } as InputHTMLAttributes<HTMLInputElement>)}
      />
      <div className="mb-3 flex flex-wrap items-end gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="truncate text-[26px] font-bold leading-tight tracking-[-0.03em]">
            {project?.name ?? t('project.fallback')}
          </h1>
          <p className="mt-0.5 text-[12px] text-[color:var(--color-ink-2)]">
            {pagesLoading ? t('common.loading') : pagesN(pages.length)}
            {auth.enabled &&
              project &&
              (project.access?.source === 'member' || (project.members_count ?? 1) > 1) && (
                <>
                  {' '}
                  · {accessLabel(access)} ·{' '}
                  {t('team.ownerLine', { name: project.owner_name ?? t('team.noOwner') })}
                </>
              )}
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {canEdit && pages.length > 0 && (
            <Menu
              label={
                uploading
                  ? t('project.uploading')
                  : busy
                    ? t('project.scanBusy')
                    : t('project.addPages')
              }
            >
              <button
                type="button"
                className="menu-item"
                onClick={() => filesInputRef.current?.click()}
              >
                {t('workflow.importFiles')}
              </button>
              <button
                type="button"
                className="menu-item"
                onClick={() => folderInputRef.current?.click()}
              >
                {t('project.chooseFolder')}
              </button>
              <button
                type="button"
                className="menu-item"
                disabled={uploading}
                onClick={() => checkInputRef.current?.click()}
              >
                {t('project.checkFolder')}
              </button>
              <button
                type="button"
                className="menu-item"
                disabled={hasRunningIiif}
                onClick={() => setIiifOpen(true)}
              >
                {t('iiif.menu')}
              </button>
              <button type="button" className="menu-item" onClick={() => setXmlImportOpen(true)}>
                {t('xmlImport.menu')}
              </button>
              {project?.archive_dir && (
                <button
                  type="button"
                  className="menu-item"
                  disabled={busy}
                  onClick={() => void scan()}
                >
                  <IconScan size={13} />
                  {t('project.scan')}
                </button>
              )}
            </Menu>
          )}
          {pages.length > 0 && (
            <button type="button" className="btn" onClick={() => setExportOpen(true)}>
              {t('project.export.button')}
            </button>
          )}
          {(trashedPages.length > 0 || canEdit || trashError != null) && (
            <button
              type="button"
              className={`btn ${trashOpen ? 'border-[color:var(--color-sig)] text-[color:var(--color-sig-text)] font-semibold' : ''}`}
              onClick={() => {
                setTrashOpen(true)
                void refreshTrash()
              }}
            >
              <IconTrash size={13} />
              {trashedPages.length > 0
                ? t('trash.buttonCount', { count: trashedPages.length })
                : t('trash.title')}
            </button>
          )}
          <Menu label={t('ux.projectActions')}>
            <button type="button" onClick={() => setShareOpen(true)} className="menu-item">
              <IconUsers size={13} />
              {t(canManage ? 'share.button' : 'team.peopleAccess')}
            </button>
            <Link to={projectPath(projectId, 'advanced')} className="menu-item no-underline">
              <IconEnv size={13} />
              {t('project.advanced')}
            </Link>
            {canEdit && pages.length > 1 && (
              <button
                type="button"
                disabled={reorderBusy}
                onClick={() => void resetPageOrder()}
                className="menu-item"
              >
                {t('reorder.resetToFilename')}
              </button>
            )}
            {canManage && (
              <>
                <hr className="menu-sep" />
                <button
                  type="button"
                  onClick={() => {
                    setTypedName('')
                    setConfirmingDelete(true)
                  }}
                  className="menu-item text-[color:var(--color-sig-text)]"
                >
                  <IconTrash size={13} />
                  {t('project.delete')}
                </button>
              </>
            )}
          </Menu>
        </div>
      </div>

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

      {canEdit &&
        !pagesLoading &&
        (() => {
          const action =
            pages.length === 0 || scopedPages.length === 0
              ? primaryAction(pages)
              : primaryAction(scopedPages)
          if (action.kind === 'import')
            return (
              <div
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragging(true)
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragging(false)
                  void uploadFolder(e.dataTransfer.files)
                }}
                data-dragging={dragging || undefined}
                className="mb-4 flex flex-col items-center gap-2 border-2 border-dashed border-[color:var(--color-rule-strong)] px-6 py-12 text-center data-[dragging]:border-[color:var(--color-sig)] data-[dragging]:bg-[color:var(--color-fill)]"
              >
                <p className="text-[16px] font-semibold">{t('project.dropTitle')}</p>
                <p className="max-w-[60ch] text-[12px] text-[color:var(--color-ink-2)]">
                  {t('project.dropHint')}
                </p>
                {project?.archive_dir && (
                  <p className="mono max-w-[70ch] break-all text-[12px] text-[color:var(--color-ink-2)]">
                    {t('project.sourceDirLabel', { path: project.archive_dir })}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap justify-center gap-2">
                  {project?.archive_dir && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void scan()}
                    >
                      {busy ? t('project.scanBusy') : t('project.scan')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={project?.archive_dir ? 'btn' : 'btn btn-primary'}
                    onClick={() => filesInputRef.current?.click()}
                  >
                    {uploading ? t('project.uploading') : t('project.chooseFiles')}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => folderInputRef.current?.click()}
                  >
                    {t('project.chooseFolder')}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={hasRunningIiif}
                    onClick={() => setIiifOpen(true)}
                  >
                    {t('iiif.menu')}
                  </button>
                </div>
              </div>
            )
          const bar = (button: ReactNode, hint: ReactNode) => (
            <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-[color:var(--color-rule)] py-3">
              {button}
              <span className="text-[12px] text-[color:var(--color-ink-2)]">{hint}</span>
            </div>
          )
          if (action.kind === 'recognize')
            return bar(
              <button
                type="button"
                className="btn btn-primary"
                disabled={recognizing}
                onClick={() => void recognizeUnread(action.pageIds)}
              >
                {tn('project.recognizeN', action.pageIds.length)}
              </button>,
              <>
                {t('project.recognizeHint', {
                  engine:
                    engine === 'model'
                      ? inference.model || t('recognition.activeModel')
                      : t('recognition.localOcr'),
                })}
                {engine === 'ocr' && (
                  <>
                    {' · '}
                    <Link
                      to={modelsHubPath(projectPath(projectId))}
                      className="font-semibold underline underline-offset-2"
                    >
                      {t('project.configureModel')}
                    </Link>
                  </>
                )}
              </>,
            )
          if (action.kind === 'review')
            return bar(
              <Link
                to={projectPath(projectId, 'studio', { page: action.firstPageId })}
                className="btn btn-primary no-underline"
              >
                {tn('project.reviewN', action.count)}
              </Link>,
              t('project.reviewHint'),
            )
          const allApproved =
            pages.length > 0 &&
            pages.every((p) => p.status === 'approved' || p.status === 'exported')
          return bar(
            <Link
              to={projectPath(projectId, 'recognitions')}
              className="btn btn-primary no-underline"
            >
              {t('project.exportResults')}
            </Link>,
            t(allApproved ? 'project.exportHint' : 'project.inProgressHint'),
          )
        })()}

      {busy && (
        <div className="mb-3">
          <Module tab={t('project.scanningTitle')}>
            <p className="text-[13px]">{t('project.scanningBody')}</p>
            <p className="mt-1 max-w-[80ch] text-[12px] text-[color:var(--color-ink-2)]">
              {scanProgress.total > 0
                ? `File ${scanProgress.current}/${scanProgress.total}${scanProgress.file ? ` · ${scanProgress.file}` : ''}`
                : t('project.scanningHint')}
            </p>
            <Progress
              className="mt-2"
              label={t('project.scanningLabel')}
              indeterminate={scanProgress.total <= 0}
              value={scanProgress.current}
              min={0}
              max={Math.max(1, scanProgress.total)}
              valueText={
                scanProgress.total > 0 ? `${scanProgress.current}/${scanProgress.total}` : undefined
              }
            />
          </Module>
        </div>
      )}

      <IngestionActivityBar
        uploadProgress={uploadProgress}
        uploadRetry={uploadRetry}
        queuedUploadCount={queuedUploadFiles.length}
        uploadCancelled={uploadCancelled}
        onCancelUpload={cancelUpload}
        onDismissUploadCancelled={() => setUploadCancelled(null)}
        zipJobs={visibleZipJobs}
        zipWaitingCount={activeZipDialogJobId ? Math.max(0, zipQueue.length - 1) : zipQueue.length}
        iiifJobs={visibleIiifJobs}
        stoppingIiifIds={stoppingIiifIds}
        onStopIiif={(jobId) => void stopIiifJob(jobId)}
        onDismissJob={dismissJob}
      />

      {folderCheck && (
        <div className="mb-3">
          <Module
            tab={t('project.checkFolder')}
            quiet
            aux={
              <button type="button" className="btn btn-sm" onClick={() => setFolderCheck(null)}>
                {t('common.close')}
              </button>
            }
          >
            {folderCheck.missing.length === 0 ? (
              <p role="status" className="text-[13px]">
                {t('project.checkAllPresent', {
                  total: folderCheck.total,
                  folder: folderCheck.folder,
                })}
              </p>
            ) : (
              <>
                <p role="status" className="text-[13px]">
                  {tn('project.checkMissing', folderCheck.missing.length, {
                    total: folderCheck.total,
                    folder: folderCheck.folder,
                  })}
                </p>
                <ul className="mono mt-2 max-h-48 overflow-auto text-[11px]">
                  {folderCheck.missing.map((f, i) => (
                    <li key={i} className="break-all">
                      {f.webkitRelativePath || f.name}
                    </li>
                  ))}
                </ul>
                {canEdit && (
                  <button
                    type="button"
                    className="btn btn-primary mt-2"
                    disabled={uploading}
                    onClick={() => void uploadFolder(folderCheck.missing, { checked: true })}
                  >
                    {tn('project.uploadMissing', folderCheck.missing.length)}
                  </button>
                )}
              </>
            )}
          </Module>
        </div>
      )}

      {project && error == null && report && !busy && (
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <Module
            tab={t('project.report')}
            quiet
            aux={
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  sessionStorage.removeItem(reportKey(reportUserId, projectId))
                  setReport(null)
                }}
              >
                {t('common.close')}
              </button>
            }
          >
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
              <div>
                <dt className="lbl !mb-0">{t('project.foundFiles')}</dt>
                <dd className="mono text-[17px] font-semibold leading-none">
                  {report.found_files}
                </dd>
              </div>
              <div>
                <dt className="lbl !mb-0">{t('project.registered')}</dt>
                <dd className="mono text-[17px] font-semibold leading-none">{report.registered}</dd>
              </div>
              <div>
                <dt className="lbl !mb-0">{t('project.duplicates')}</dt>
                <dd className="mono text-[17px] font-semibold leading-none">{report.duplicates}</dd>
              </div>
              <div>
                <dt className="lbl !mb-0">{t('project.unsupported')}</dt>
                <dd className="mono text-[17px] font-semibold leading-none">
                  {report.unsupported}
                </dd>
              </div>
            </dl>
          </Module>
          {(report.failed?.length ?? 0) > 0 && (
            <WarnNotice title={tn('project.failedCount', report.failed?.length ?? 0)}>
              <ul className="mono max-h-32 list-inside list-disc space-y-0.5 overflow-auto text-[11px]">
                {report.failed?.map((name, i) => (
                  <li key={i} className="break-all">
                    {name}
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-[12px]">
                <b className="font-semibold">{t('errors.whatToDo')}</b>
                {t(failedFiles.length > 0 ? 'project.failedBodyRetry' : 'project.failedBody')}
              </p>
              {canEdit && failedFiles.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm mt-2"
                  disabled={uploading}
                  onClick={() => void uploadFolder(failedFiles, { checked: true })}
                >
                  {tn('project.retryFailedFiles', failedFiles.length)}
                </button>
              )}
            </WarnNotice>
          )}
          {(report.already_present?.length ?? 0) > 0 && (
            <Module
              tab={tn('project.alreadyPresentCount', report.already_present?.length ?? 0)}
              quiet
            >
              <details className="text-[12px]">
                <summary className="cursor-pointer text-[color:var(--color-ink-2)]">
                  {t('project.alreadyPresentBody')}
                </summary>
                <ul className="mono mt-1 max-h-32 overflow-auto text-[11px]">
                  {report.already_present?.map((name, i) => (
                    <li key={i} className="break-all">
                      {name}
                    </li>
                  ))}
                </ul>
              </details>
            </Module>
          )}
          {errorCount > 0 ? (
            <WarnNotice title={tn('project.skipCount', errorCount)}>
              <ul className="mono max-h-32 list-inside list-disc space-y-0.5 overflow-auto text-[11px]">
                {report.errors.map((e, i) => (
                  <li key={i} className="break-all">
                    {cleanErrorPath(e)}
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-[12px]">
                <b className="font-semibold">{t('errors.whatToDo')}</b>
                {t(project?.archive_dir ? 'project.skippedBody' : 'project.skippedUploadBody')}
              </p>
            </WarnNotice>
          ) : (
            <Module tab={t('project.noErrors')} quiet>
              <p className="text-[12px] text-[color:var(--color-ink-2)]">
                {t('project.noErrorsBody')}
              </p>
            </Module>
          )}
        </div>
      )}

      {nameDialog && (
        <CollectionNameDialog
          collection={nameDialog.collection}
          busy={dialogBusy}
          error={dialogError}
          onSubmit={(name) => void saveName(name)}
          onClose={() => {
            setNameDialog(null)
            setDialogError(null)
          }}
        />
      )}
      {deleteDialog && (
        <DeleteCollectionDialog
          collection={deleteDialog}
          canDeletePages={canManage}
          busy={dialogBusy}
          onConfirm={(mode) => void deleteCollection(mode)}
          onClose={() => setDeleteDialog(null)}
        />
      )}
      {manageTagsOpen && (
        <ManageTagsDialog
          tags={projectTags}
          onCreate={createPageTag}
          onUpdate={updatePageTag}
          onDelete={deletePageTag}
          onClose={() => setManageTagsOpen(false)}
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
            onSelect={selectCollection}
            onCreate={() => setNameDialog({ collection: null })}
            onRename={(collection) => setNameDialog({ collection })}
            onDelete={setDeleteDialog}
            onClearCover={(collection) => void setCover(collection.id, null)}
            onDropPages={(ids, target) => void movePages(ids, target)}
          />
        )}
        <div className="min-w-0">
          {pages.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <div
                className="flex items-center gap-1"
                role="group"
                aria-label={t('project.viewLabel')}
              >
                {(['thumbs', 'table'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={view === v}
                    onClick={() => setParam('view', v === 'table' ? 'table' : null, 'vista')}
                    className={`btn btn-sm ${view === v ? 'btn-active' : ''}`}
                  >
                    {t(v === 'thumbs' ? 'project.viewThumbs' : 'project.viewTable')}
                  </button>
                ))}
              </div>
              <div className="min-w-[12rem] max-w-xs flex-1">
                <input
                  type="search"
                  className="fld !py-1 !text-[12px]"
                  aria-label={t('recognition.filterPages')}
                  value={pageQuery}
                  onChange={(e) => {
                    setPageQuery(e.target.value)
                    setPageLimit(50)
                  }}
                  placeholder={t('recognition.filterPagesHint')}
                />
              </div>
              {showWorkUi && (
                <label className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
                  <span>{t('work.filterAssignee')}</span>
                  <select
                    aria-label={t('work.filterAssignee')}
                    className="fld !w-auto !py-1 !text-[12px]"
                    value={assigneeFilter}
                    onChange={(e) => {
                      setAssigneeFilter(e.target.value)
                      setSelected(new Set())
                      selectionAnchorRef.current = null
                    }}
                  >
                    <option value="">{t('work.filterAll')}</option>
                    <option value="__unassigned">{t('work.unassigned')}</option>
                    {assigneeOptions.map(([uid, uname]) => (
                      <option key={uid} value={String(uid)}>
                        {uname}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {canEdit && (
                  <>
                    {approveNotice && (
                      <span className="text-[11px] text-[color:var(--color-ink-2)]">
                        {approveNotice}
                      </span>
                    )}
                    <label
                      className="flex items-center gap-1 text-[11px]"
                      title={t('project.approveConfirmDraftsHint')}
                    >
                      <input
                        type="checkbox"
                        checked={approveDrafts}
                        onChange={(e) => setApproveDrafts(e.target.checked)}
                      />
                      {t('project.approveConfirmDrafts')}
                    </label>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={approveBusy || pages.length === 0}
                      onClick={() => void bulkApprove(null)}
                    >
                      {t('project.approveAll')}
                    </button>
                  </>
                )}
                {/* A project that does not use collections looks as before: one quiet link. */}
                {canEdit && collections && !hasCollections && (
                  <button
                    type="button"
                    className="text-[12px] text-[color:var(--color-sig-text)] underline-offset-2 hover:underline"
                    onClick={() => setNameDialog({ collection: null })}
                  >
                    + {t('collections.createFirst')}
                  </button>
                )}
              </div>
            </div>
          )}

          {pages.length > 0 && (
            <PageTagFilterStrip
              tags={projectTags}
              activeTagIds={activeTagIds}
              countByTagId={tagCountById}
              canEdit={canEdit}
              onToggleTag={toggleTagFilter}
              onClearTags={clearTagFilters}
              onManageTags={() => setManageTagsOpen(true)}
            />
          )}

          {canEdit && pages.length > 0 && selected.size > 0 && (
            <div
              data-testid="selection-bar"
              className="mb-3 rounded-[var(--radius-lg)] border border-[color:var(--color-ink)] bg-[color:var(--color-sheet)] px-3 py-2 text-[13px]"
            >
              <div className="flex flex-wrap items-center gap-2">
                <b className="font-semibold">{tn('collections.selected', selected.size)}</b>
                <Menu label={t('collections.moveTo')} align="left">
                  {collections?.collections.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="menu-item"
                      onClick={() => void movePages([...selected], c.id)}
                    >
                      {c.name}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="menu-item italic"
                    onClick={() => void movePages([...selected], null)}
                  >
                    {t('collections.none')}
                  </button>
                  <button
                    type="button"
                    className="menu-item text-[color:var(--color-sig-text)]"
                    onClick={() => setNameDialog({ collection: null })}
                  >
                    + {tn('collections.createWithSelection', selected.size)}
                  </button>
                </Menu>
                <BulkTagsMenu
                  tags={projectTags}
                  selectedPages={selectedPages}
                  busy={tagBusy}
                  onApply={bulkAssignTags}
                  onManageTags={() => setManageTagsOpen(true)}
                />
                <button
                  type="button"
                  className="btn btn-sm border-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)] text-[color:var(--color-sig-text)]"
                  disabled={reorderBusy || pages.length < 2}
                  onClick={() => {
                    setMovePosError(null)
                    setMovePosIds([...selected])
                  }}
                >
                  {t('reorder.moveToPosition')}
                </button>
                <Menu
                  align="left"
                  label={
                    <span className="inline-flex items-center gap-1.5">
                      <IconRotate180 size={12} />
                      <span>{t('batchTransform.menu')}</span>
                    </span>
                  }
                >
                  <button
                    type="button"
                    className="menu-item flex items-center gap-2"
                    disabled={transformRunning}
                    onClick={() => requestBatchTransform('rotate', 270)}
                  >
                    <IconRotateCcw size={13} />
                    <span>{t('batchTransform.rotate90Ccw')}</span>
                  </button>
                  <button
                    type="button"
                    className="menu-item flex items-center gap-2"
                    disabled={transformRunning}
                    onClick={() => requestBatchTransform('rotate', 90)}
                  >
                    <IconRotateCw size={13} />
                    <span>{t('batchTransform.rotate90Cw')}</span>
                  </button>
                  <button
                    type="button"
                    className="menu-item flex items-center gap-2"
                    disabled={transformRunning}
                    onClick={() => requestBatchTransform('rotate', 180)}
                  >
                    <IconRotate180 size={13} />
                    <span>{t('batchTransform.rotate180')}</span>
                  </button>
                  <div
                    className="my-1 border-t border-[color:var(--color-rule)]"
                    role="separator"
                  />
                  <button
                    type="button"
                    className="menu-item flex items-center gap-2"
                    disabled={transformRunning}
                    onClick={() => requestBatchTransform('deskew', null)}
                  >
                    <IconSliders size={13} />
                    <span>{t('batchTransform.autoDeskew')}</span>
                  </button>
                  <button
                    type="button"
                    className="menu-item flex items-center gap-2"
                    disabled={transformRunning}
                    onClick={() => requestBatchTransform('reset', null)}
                  >
                    <IconReset size={13} />
                    <span>{t('batchTransform.reset')}</span>
                  </button>
                  {selectedAnnotatedCount > 0 && (
                    <div className="mt-1 border-t border-[color:var(--color-rule)] px-2.5 py-1.5 text-[11px] text-[color:var(--color-ink-2)]">
                      {tn('batchTransform.annotatedSkipHint', selectedAnnotatedCount)}
                    </div>
                  )}
                </Menu>
                {coverCandidate &&
                  coverCollection &&
                  coverCollection.cover_page_id !== coverCandidate.id && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void setCover(coverCollection.id, coverCandidate.id)}
                    >
                      {t('collections.useAsCover', { name: coverCollection.name })}
                    </button>
                  )}
                {auth.enabled && canManage && (
                  <BulkAssignControls
                    className="flex flex-wrap items-center gap-1.5 border-l border-[color:var(--color-rule)] pl-2"
                    members={workMembers}
                    assignee={bulkAssign.assignee}
                    reviewer={bulkAssign.reviewer}
                    onAssigneeChange={bulkAssign.setAssignee}
                    onReviewerChange={bulkAssign.setReviewer}
                    busy={bulkAssign.busy}
                    onApply={() => void bulkAssign.apply()}
                    annotatorAriaLabel={t('work.annotator')}
                    reviewerAriaLabel={t('work.reviewer')}
                  />
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={approveBusy}
                  onClick={() => void bulkApprove([...selected])}
                >
                  {tn('project.approveSelected', selected.size)}
                </button>
                <button type="button" onClick={() => void setGoldSet()} className="btn btn-sm">
                  {t('project.protectGold')}
                </button>
                {hasCollections && view === 'thumbs' && (
                  <span className="text-[12px] text-[color:var(--color-ink-2)]">
                    {tn('collections.dragHint', selected.size)}
                  </span>
                )}
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => void removePages([...selected])}
                  >
                    <IconTrash size={12} />
                    {tn('project.deletePages', selected.size)}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setSelected(new Set())}
                  >
                    {t('project.deselect')}
                  </button>
                </div>
              </div>
              {view === 'table' && (
                <form
                  onSubmit={(e) => void applyBulk(e)}
                  className="mt-2 border-t border-[color:var(--color-rule)] pt-2"
                >
                  <div className="grid gap-2 sm:grid-cols-5 sm:items-end">
                    <Field label={t('project.issueDate')}>
                      <input
                        type="date"
                        value={bulkDraft.issue_date}
                        onChange={(e) =>
                          setBulkDraft((d) => ({ ...d, issue_date: e.target.value }))
                        }
                        className="fld !py-1 !text-[12px]"
                      />
                    </Field>
                    <Field label={t('project.issueYear')}>
                      <input
                        value={bulkDraft.issue_no}
                        placeholder={t('project.issueNoPlaceholder')}
                        onChange={(e) => setBulkDraft((d) => ({ ...d, issue_no: e.target.value }))}
                        className="fld !py-1 !text-[12px]"
                      />
                    </Field>
                    <Field label={t('project.pageType')}>
                      <Select
                        value={bulkDraft.page_type}
                        onChange={(v) => setBulkDraft((d) => ({ ...d, page_type: v }))}
                        ariaLabel={t('project.pageType')}
                        className="fld"
                        options={[
                          { value: '', label: t('project.noChange') },
                          ...PAGE_TYPES.map((type) => ({
                            value: type,
                            label: pageTypeLabel(type),
                          })),
                        ]}
                      />
                    </Field>
                    <Field label={t('project.status')}>
                      <Select
                        value={bulkDraft.status}
                        onChange={(v) => setBulkDraft((d) => ({ ...d, status: v }))}
                        ariaLabel={t('project.status')}
                        className="fld"
                        options={[
                          { value: '', label: t('project.noChange') },
                          ...MANUAL_PAGE_STATUSES.map((s) => ({ value: s, label: statusLabel(s) })),
                        ]}
                      />
                    </Field>
                    <div>
                      <button
                        type="submit"
                        disabled={bulkBusy || !hasBulkDraft}
                        className="btn btn-sm"
                      >
                        {t('project.applyBulk')}
                      </button>
                    </div>
                  </div>
                </form>
              )}
            </div>
          )}
          {moveNotice && selected.size === 0 && (
            <p role="status" className="mb-3 text-[12px] text-[color:var(--color-ok)]">
              {moveNotice}
            </p>
          )}
          {tagNotice && selected.size === 0 && (
            <p role="status" className="mb-3 text-[12px] text-[color:var(--color-ok)]">
              {tagNotice}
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
          {transformJob && (
            <BatchTransformBanner
              job={transformJob}
              cancelling={transformCancelling}
              onCancel={() => void cancelBatchTransform()}
              onDismiss={() => setTransformJob(null)}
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
                filtered={Boolean(pageQuery.trim() || assigneeFilter || activeTagIds.size > 0)}
                onReorder={canEdit ? (req) => void reorderPages(req) : undefined}
                thumbVersions={thumbVersions}
                tagsById={tagsById}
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
              <div className="flex flex-col items-start gap-2 py-6 text-[13px] text-[color:var(--color-ink-2)]">
                <p>
                  {activeTagIds.size > 0
                    ? t('pageTags.noMatchingPages')
                    : t(
                        pageQuery.trim()
                          ? 'recognition.noFilteredPages'
                          : 'collections.emptyCollection',
                      )}
                </p>
                {activeTagIds.size > 0 && (
                  <button type="button" className="btn btn-sm" onClick={clearTagFilters}>
                    {t('pageTags.clear')}
                  </button>
                )}
              </div>
            ))}

          {view === 'table' && pages.length > 0 && (
            <>
              <fieldset disabled={!canEdit} className="min-w-0">
                <Module
                  tab={t('project.registry')}
                  quiet
                  flush
                  aux={<span>{pagesLoading ? t('common.loading') : pagesN(pages.length)}</span>}
                >
                  {pagesLoading ? (
                    <LoadingGrid label={t('common.loading')} />
                  ) : filteredPages.length > 0 ? (
                    <DataTable
                      caption={
                        project ? `${t('project.registry')} — ${project.name}` : t('nav.pages')
                      }
                      className="w-full border-collapse text-[12px]"
                    >
                      <thead className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]">
                        <tr>
                          <Th className={`${th} w-8`}>
                            <input
                              type="checkbox"
                              checked={allSelected}
                              onChange={toggleAll}
                              aria-label={t('project.selectAll')}
                            />
                          </Th>
                          <Th className={`${th} w-10`}>{t('reorder.colPosition')}</Th>
                          <Th className={`${th} w-12`}>{t('project.colPage')}</Th>
                          <Th className={th}>{t('project.colFile')}</Th>
                          <Th className={`${th} hidden w-32 xl:table-cell`}>
                            {t('project.colDate')}
                          </Th>
                          <Th className={`${th} hidden w-28 xl:table-cell`}>
                            {t('project.colIssue')}
                          </Th>
                          <Th className={`${th} hidden w-16 xl:table-cell`}>
                            {t('project.colNumber')}
                          </Th>
                          <Th className={`${th} w-36`}>{t('project.colType')}</Th>
                          <Th className={`${th} w-32`}>{t('project.colStatus')}</Th>
                          <Th className={`${th} w-44`}>{t('pageTags.colTags')}</Th>
                          {showWorkUi && <Th className={`${th} w-44`}>{t('work.colWork')}</Th>}
                          <Th className={`${th} w-32`}>{t('project.colAction')}</Th>
                        </tr>
                      </thead>
                      <tbody className="ruled">
                        {filteredPages.slice(0, pageLimit).map((p) => {
                          const label = pageLabel(p)
                          return (
                            <tr
                              key={p.id}
                              className={
                                selected.has(p.id)
                                  ? 'bg-[color:var(--color-sig-wash)]'
                                  : 'hover:bg-[color:var(--color-fill)]'
                              }
                            >
                              <td className={td}>
                                <input
                                  type="checkbox"
                                  checked={selected.has(p.id)}
                                  onClick={(e) => {
                                    shiftClickRef.current = e.shiftKey
                                  }}
                                  onChange={() => {
                                    const shift = shiftClickRef.current
                                    shiftClickRef.current = false
                                    toggleOne(p.id, shift)
                                  }}
                                  aria-label={t('project.selectPage', { path: label })}
                                />
                              </td>
                              <td
                                className={`${td} mono text-[11px] tabular-nums text-[color:var(--color-ink-2)]`}
                              >
                                #{positionById.get(p.id) ?? ''}
                              </td>
                              <td className={td}>
                                <Link
                                  to={projectPath(projectId, 'studio', { page: p.id })}
                                  tabIndex={-1}
                                  aria-hidden="true"
                                  className="block w-8"
                                >
                                  <img
                                    data-fade
                                    src={`${API_BASE}/pages/${p.id}/thumbnail${thumbVersions[p.id] ? `?v=${thumbVersions[p.id]}` : ''}`}
                                    alt={t('project.thumbnailAlt', { path: label })}
                                    loading="lazy"
                                    className="h-10 w-8 border border-[color:var(--color-rule)] bg-white object-cover object-top"
                                  />
                                </Link>
                              </td>
                              <td className={`${td} min-w-0`}>
                                <Link
                                  to={projectPath(projectId, 'studio', { page: p.id })}
                                  className="mono block max-w-[24rem] truncate underline-offset-2 hover:underline"
                                  title={label}
                                >
                                  {label}
                                </Link>
                                <span className="mono text-[11px] text-[color:var(--color-ink-3)]">
                                  {p.width}×{p.height}
                                </span>
                              </td>
                              <td className={`${td} hidden xl:table-cell`}>
                                <input
                                  type="date"
                                  value={p.issue_date ?? ''}
                                  onChange={(e) =>
                                    void updateField(p.id, 'issue_date', e.target.value)
                                  }
                                  aria-label={t('project.dateOf', { path: label })}
                                  className="fld !py-0.5 !text-[12px]"
                                />
                              </td>
                              <td className={`${td} hidden xl:table-cell`}>
                                <input
                                  value={p.issue_no ?? ''}
                                  onChange={(e) =>
                                    void updateField(p.id, 'issue_no', e.target.value)
                                  }
                                  placeholder={t('project.issueNoPlaceholder')}
                                  aria-label={t('project.issueOf', { path: label })}
                                  className="fld !py-0.5 !text-[12px]"
                                />
                              </td>
                              <td className={`${td} hidden xl:table-cell`}>
                                <input
                                  value={p.page_no ?? ''}
                                  onChange={(e) =>
                                    void updateField(p.id, 'page_no', e.target.value)
                                  }
                                  placeholder="1"
                                  aria-label={t('project.pageNumOf', { path: label })}
                                  className="fld !py-0.5 !text-[12px]"
                                />
                              </td>
                              <td className={td}>
                                <Select
                                  value={p.page_type ?? ''}
                                  options={[
                                    { value: '', label: '—' },
                                    ...PAGE_TYPES.map((type) => ({
                                      value: type,
                                      label: pageTypeLabel(type),
                                    })),
                                  ]}
                                  onChange={(v) => void updateField(p.id, 'page_type', v)}
                                  disabled={!canEdit}
                                  ariaLabel={t('project.typeOf', { path: label })}
                                  className="fld !py-0.5 !text-[12px]"
                                />
                              </td>
                              <td className={td}>
                                <Select
                                  value={p.status}
                                  options={[...new Set([p.status, ...MANUAL_PAGE_STATUSES])].map(
                                    (s) => ({
                                      value: s,
                                      label: statusLabel(s),
                                    }),
                                  )}
                                  onChange={(v) => void updateField(p.id, 'status', v)}
                                  disabled={!canEdit}
                                  ariaLabel={t('project.statusOf', { path: label })}
                                  className="fld !py-0.5 !text-[12px]"
                                />
                              </td>
                              <td className={td}>
                                {p.tag_ids && p.tag_ids.length > 0 ? (
                                  <div className="flex flex-wrap items-center gap-1">
                                    {p.tag_ids.map((tid) => {
                                      const tag = tagsById.get(tid)
                                      return tag ? <PageTagBadge key={tid} tag={tag} /> : null
                                    })}
                                  </div>
                                ) : (
                                  <span className="text-[11px] text-[color:var(--color-ink-3)]">
                                    —
                                  </span>
                                )}
                              </td>
                              {showWorkUi && (
                                <td className={td}>
                                  {p.work && (p.work.assignee_name || p.work.reviewer_name) ? (
                                    <div className="flex flex-col gap-0.5">
                                      <span className="truncate text-[11px] text-[color:var(--color-ink)]">
                                        {p.work.assignee_name ?? t('work.unassigned')}
                                        {p.work.reviewer_name ? ` → ${p.work.reviewer_name}` : ''}
                                      </span>
                                      <div>
                                        <Badge
                                          tone={
                                            p.work.state === 'approved'
                                              ? 'ok'
                                              : p.work.state === 'changes_requested'
                                                ? 'warn'
                                                : 'neutral'
                                          }
                                        >
                                          {t(`work.state.${p.work.state}`)}
                                        </Badge>
                                      </div>
                                    </div>
                                  ) : (
                                    <span className="text-[11px] text-[color:var(--color-ink-3)]">
                                      {t('work.unassigned')}
                                    </span>
                                  )}
                                </td>
                              )}
                              <td className={td}>
                                <div className="flex items-center gap-1.5">
                                  {p.status !== 'approved' && p.status !== 'exported' ? (
                                    <button
                                      type="button"
                                      onClick={() => void approvePage(p.id)}
                                      className="btn btn-sm"
                                      title={t('project.approveTitle')}
                                    >
                                      <IconCheck size={11} />
                                      {t('project.approve')}
                                    </button>
                                  ) : (
                                    <Badge tone={STATUS_TONE[p.status] ?? 'ok'}>
                                      {statusLabel(p.status)}
                                    </Badge>
                                  )}
                                  {canEdit && pages.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setMovePosError(null)
                                        setMovePosIds([p.id])
                                      }}
                                      className="btn btn-sm whitespace-nowrap"
                                      aria-label={t('reorder.moveToPositionFor', { page: label })}
                                      title={t('reorder.moveToPosition')}
                                    >
                                      {t('reorder.moveToPosition')}
                                    </button>
                                  )}
                                  {canEdit && (
                                    <button
                                      type="button"
                                      onClick={() => void removePages([p.id])}
                                      className="btn btn-sm text-[color:var(--color-sig-text)]"
                                      aria-label={t('project.deletePageLabel', { path: label })}
                                      title={t('common.delete')}
                                    >
                                      <IconTrash size={11} />
                                      <span>{t('common.delete')}</span>
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </DataTable>
                  ) : (
                    <div className="flex flex-col items-start gap-2 p-6">
                      <IconScan size={22} />
                      <p className="text-[13px] font-semibold">
                        {t(pageQuery ? 'recognition.noFilteredPages' : 'project.emptyTitle')}
                      </p>
                    </div>
                  )}
                  {filteredPages.length > pageLimit && (
                    <button
                      type="button"
                      className="btn m-3"
                      onClick={() => setPageLimit((count) => count + 50)}
                    >
                      {t('recognition.showMorePages', { n: filteredPages.length - pageLimit })}
                    </button>
                  )}
                </Module>
              </fieldset>
            </>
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

      {movePosIds && movePosIds.length > 0 && (
        <MovePositionDialog
          count={movePosIds.length}
          totalPages={pages.length}
          currentPosition={
            movePosIds.length === 1 ? (positionById.get(movePosIds[0]) ?? null) : null
          }
          busy={reorderBusy}
          error={movePosError}
          onDismissError={() => setMovePosError(null)}
          onSubmit={(targetPosition) => void reorderPages({ pageIds: movePosIds, targetPosition })}
          onClose={() => {
            setMovePosIds(null)
            setMovePosError(null)
          }}
        />
      )}

      {transformConfirm && (
        <Modal
          title={t('batchTransform.confirmTitle')}
          onClose={() => setTransformConfirm(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setTransformConfirm(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                data-testid="batch-transform-confirm-submit"
                className={
                  transformConfirm.policy === 'overwrite' ? 'btn btn-danger' : 'btn btn-primary'
                }
                disabled={
                  transformConfirm.policy === 'skip' &&
                  transformConfirm.pageIds.length - transformConfirm.annotatedCount <= 0
                }
                onClick={() => {
                  const req = transformConfirm
                  setTransformConfirm(null)
                  void startBatchTransform(req.pageIds, req.operation, req.angle, req.policy)
                }}
              >
                {transformConfirm.policy === 'overwrite'
                  ? t('batchTransform.confirmOverwriteAction')
                  : t('batchTransform.confirmSkipAction')}
              </button>
            </>
          }
        >
          <div data-testid="batch-transform-confirm-modal" className="space-y-3 p-3 text-[13px]">
            <p className="text-[color:var(--color-ink)]">
              {tn('batchTransform.confirmSummary', transformConfirm.annotatedCount)}
            </p>
            <div className="space-y-2">
              <label className="flex cursor-pointer items-start gap-2 rounded-[var(--radius-md)] border border-[color:var(--color-rule)] p-2.5">
                <input
                  type="radio"
                  name="batch-transform-policy"
                  value="skip"
                  data-autofocus
                  checked={transformConfirm.policy === 'skip'}
                  onChange={() =>
                    setTransformConfirm((cur) => (cur ? { ...cur, policy: 'skip' } : cur))
                  }
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium text-[color:var(--color-ink)]">
                    {t('batchTransform.policySkip')}
                  </span>
                  <span className="mt-0.5 block text-[12px] text-[color:var(--color-ink-2)]">
                    {transformConfirm.pageIds.length - transformConfirm.annotatedCount > 0
                      ? t('batchTransform.policySkipHint', {
                          unannotated:
                            transformConfirm.pageIds.length - transformConfirm.annotatedCount,
                        })
                      : t('batchTransform.policySkipAllAnnotated')}
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-2 rounded-[var(--radius-md)] border border-[color:var(--color-rule)] p-2.5">
                <input
                  type="radio"
                  name="batch-transform-policy"
                  value="overwrite"
                  checked={transformConfirm.policy === 'overwrite'}
                  onChange={() =>
                    setTransformConfirm((cur) => (cur ? { ...cur, policy: 'overwrite' } : cur))
                  }
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium text-[color:var(--color-sig-text)]">
                    {t('batchTransform.policyOverwrite')}
                  </span>
                  <span className="mt-0.5 block text-[12px] text-[color:var(--color-ink-2)]">
                    {tn('batchTransform.policyOverwriteWarn', transformConfirm.annotatedCount)}
                  </span>
                </span>
              </label>
            </div>
          </div>
        </Modal>
      )}

      {confirmingDelete && project && (
        <Modal
          title={t('project.deleteModalTitle')}
          onClose={() => !deleting && setConfirmingDelete(false)}
          footer={
            <>
              <button
                type="button"
                onClick={() => setConfirmingDelete(false)}
                disabled={deleting}
                className="btn"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                onClick={() => void removeProject()}
                disabled={typedName !== project.name || deleting}
                className="btn btn-primary"
              >
                <IconTrash size={13} />
                {deleting ? t('project.deleting') : t('project.deleteForever')}
              </button>
            </>
          }
        >
          <div className="p-3">
            <p className="text-[13px]">{tn('project.deleteBody', pages.length)}</p>
            {project.archive_dir && (
              <p className="mt-2 text-[12px] text-[color:var(--color-ink-2)]">
                {t('project.deleteBody2', { dir: project.archive_dir })}
              </p>
            )}
            <div className="mt-3">
              <Field
                label={t('project.typeName')}
                hint={t('project.typeNameHint', { name: project.name })}
              >
                <input
                  autoFocus
                  value={typedName}
                  onChange={(e) => setTypedName(e.target.value)}
                  placeholder={project.name}
                  className="fld"
                />
              </Field>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
