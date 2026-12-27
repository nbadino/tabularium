import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { FormEvent, InputHTMLAttributes, ReactNode } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { writeActiveProject } from '../app/activeProject'
import { useAuth, useCanAdminister } from '../app/auth'
import { CollectionNameDialog, DeleteCollectionDialog } from '../app/CollectionDialogs'
import CollectionsPanel from '../app/CollectionsPanel'
import type { CollectionFilter } from '../app/collections'
import { matchesCollection, parseCollectionFilter, useCollections } from '../app/collections'
import { useConfirm } from '../app/confirm'
import ExportDialog from '../app/ExportDialog'
import type { IiifJob } from '../app/IiifImportDialog'
import IiifImportDialog from '../app/IiifImportDialog'
import { IconCheck, IconEnv, IconScan, IconTrash, IconUsers } from '../app/icons'
import { useInference } from '../app/inference'
import { PAGES_MIME, PageWall } from '../app/PageWall'
import { takeUpload } from '../app/pendingUpload'
import { accessLabel, projectAccess } from '../app/projectAccess'
import { projectPath } from '../app/projectPaths'
import ShareDialog from '../app/ShareDialog'
import {
  Badge,
  ErrorNotice,
  Field,
  Loading,
  Menu,
  Modal,
  Module,
  Select,
  WarnNotice,
} from '../app/ui'
import XmlImportDialog from '../app/XmlImportDialog'
import ZipImportDialog, { Bar as ProgressBar } from '../app/ZipImportDialog'
import { getLocale, tn, useI18n } from '../i18n'
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from '../lib/api'
import { defaultEngine } from '../lib/defaultEngine'
import { API_BASE } from '../lib/endpoints'
import { describeError } from '../lib/errors'
import { cleanRelPath, pageLabel, sortPagesByName } from '../lib/pageLabel'
import { lastPageId, mergeNewPages } from '../lib/pageList'
import { primaryAction } from '../lib/primaryAction'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type {
  CollectionItem,
  PageItem,
  PrefillEngines,
  Project,
  RecognitionRun,
  ScanReport,
  UploadCheck,
} from '../lib/types'
import { MANUAL_PAGE_STATUSES, PAGE_TYPES } from '../lib/types'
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
import { isZip } from '../lib/zipImport'

/** Scoped per authenticated user and project so another account never inherits a previous scan report. */
const reportKey = (userId: string | number, id: number) => `tabularium.scanReport.${userId}.${id}`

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
  const [approveDrafts, setApproveDrafts] = useState(false)
  const [approveBusy, setApproveBusy] = useState(false)
  const [approveNotice, setApproveNotice] = useState<string | null>(null)
  const filesInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const checkInputRef = useRef<HTMLInputElement>(null)
  // Files sent so far in an upload, to show where a long one is.
  const [uploadProgress, setUploadProgress] = useState<{ sent: number; total: number } | null>(null)
  // A folder checked against the project without uploading: what it still lacks.
  const [folderCheck, setFolderCheck] = useState<{
    folder: string
    total: number
    missing: File[]
  } | null>(null)
  const [uploading, setUploading] = useState(false)
  // The ZIP import running in the background, shown after its dialog is closed.
  const [zipJob, setZipJob] = useState<{ name: string; job: ZipJob } | null>(null)
  const [xmlImportOpen, setXmlImportOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [params, setParams] = useSearchParams()
  const view = params.get('vista') === 'tabella' ? 'table' : 'thumbs'
  // The collection being looked at lives in the URL, next to the view.
  const collectionFilter = parseCollectionFilter(params.get('collezione'))
  const { overview: collections, refresh: refreshCollections } = useCollections(projectId)
  const hasCollections = (collections?.collections.length ?? 0) > 0
  const [nameDialog, setNameDialog] = useState<{ collection: CollectionItem | null } | null>(null)
  const [deleteDialog, setDeleteDialog] = useState<CollectionItem | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [moveNotice, setMoveNotice] = useState<string | null>(null)
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params)
    if (value == null) next.delete(key)
    else next.set(key, value)
    setParams(next, { replace: true })
  }
  const [engines, setEngines] = useState<PrefillEngines | null>(null)
  const [recognizing, setRecognizing] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [iiifOpen, setIiifOpen] = useState(false)
  // The library import running in the background, shown after its dialog is closed.
  const [iiifJob, setIiifJob] = useState<IiifJob | null>(null)
  // ZIP archives go through their own dialog, one at a time.
  const [zipQueue, setZipQueue] = useState<File[]>([])
  const inference = useInference()
  const canAdminister = useCanAdminister()
  const access = project ? projectAccess(project, auth) : null
  const canManage = access?.can_manage === true
  const canEdit = access?.can_edit === true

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
  }, [projectId, reportUserId])

  useEffect(() => {
    let alive = true
    setProject(null)
    setProjectLoading(true)
    setPages([])
    setPagesLoading(true)
    setError(null)
    setPageQuery('')
    setPageLimit(50)
    setSelected(new Set())
    apiGet<Project>(`/projects/${projectId}`)
      .then((p) => {
        if (!alive) return
        setProject(p)
        writeActiveProject(p.id)
      })
      .catch((e) => {
        if (alive) setError(e)
      })
      .finally(() => {
        if (alive) setProjectLoading(false)
      })
    apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)
      .then((r) => {
        if (alive) setPages(r.items)
      })
      .catch((e) => {
        if (alive) setError(e)
      })
      .finally(() => {
        if (alive) setPagesLoading(false)
      })
    apiGet<PrefillEngines>('/system/prefill-engines')
      .then((e) => {
        if (alive) setEngines(e)
      })
      .catch(() => {
        if (alive) setEngines(null)
      })
    return () => {
      alive = false
    }
  }, [projectId, reloadKey])

  const scan = async () => {
    setBusy(true)
    setError(null)
    sessionStorage.removeItem(reportKey(reportUserId, projectId))
    setReport(null)
    try {
      const started = await apiPost<{ job_id: string }>(`/projects/${projectId}/scan/start`)
      let job: {
        status: string
        report?: ScanReport
        error?: string
        current?: number
        total?: number
        current_file?: string
      } = { status: 'running' }
      for (;;) {
        await new Promise((resolve) => window.setTimeout(resolve, 500))
        job = await apiGet<typeof job>(`/projects/${projectId}/scan/jobs/${started.job_id}`)
        setScanProgress({
          current: job.current ?? 0,
          total: job.total ?? 0,
          file: job.current_file,
        })
        if (job.status !== 'running') break
      }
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
        if (confirmed) {
          await apiPost<ScanReport>(`/projects/${projectId}/scan?confirm_missing=true`)
        }
      }
      setReport(rep)
      sessionStorage.setItem(reportKey(reportUserId, projectId), JSON.stringify(rep))
      const r = await apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)
      setPages(r.items)
      setProject(await apiGet<Project>(`/projects/${projectId}`))
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
      setScanProgress({ current: 0, total: 0 })
    }
  }

  /** Which of `files` the project already has (same name and size), asked in chunks. */
  const checkFiles = async (files: File[]): Promise<{ present: File[]; missing: File[] }> => {
    const present: File[] = []
    const missing: File[] = []
    for (let i = 0; i < files.length; i += CHECK_CHUNK) {
      const chunk = files.slice(i, i + CHECK_CHUNK)
      const answer = await apiPost<UploadCheck>(`/projects/${projectId}/import-upload/check`, {
        files: chunk.map((f) => ({ name: f.name, size: f.size })),
      })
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

  /**
   * Sends a folder in name order. Files the project already has are left out before
   * sending, a batch that fails is sent again, and one that still fails is named in the
   * report: sending the same folder again then uploads only what is missing.
   */
  const uploadFolder = async (
    input: FileList | File[] | null,
    { checked = false }: { checked?: boolean } = {},
  ) => {
    if (!input || input.length === 0 || uploading) return
    const all = Array.from(input)
    const zips = all.filter(isZip)
    if (zips.length) setZipQueue((cur) => [...cur, ...zips])
    const files = sortFilesByName(all.filter((file) => !isZip(file)))
    if (files.length === 0) {
      resetInputs()
      return
    }
    setUploading(true)
    setError(null)
    setFolderCheck(null)
    sessionStorage.removeItem(reportKey(reportUserId, projectId))
    setReport(null)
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
          const split = await checkFiles(files)
          toSend = split.missing
          rep = {
            ...rep,
            found_files: split.present.length,
            duplicates: split.present.length,
            already_present: split.present.map((f) => f.name),
          }
        } catch {
          // The check is an optimisation: the server skips files it already has anyway.
          toSend = files
        }
      }
      setReport(rep)
      const into = typeof collectionFilter === 'number' ? `?collection_id=${collectionFilter}` : ''
      let sent = 0
      let stop: unknown = null
      setUploadProgress({ sent, total: toSend.length })
      // Batches keep each request under Cloudflare's 100 MB body limit.
      for (const batch of batchFiles(toSend)) {
        if (stop != null) {
          rep = mergeReports(rep, {
            found_files: batch.length,
            registered: 0,
            duplicates: 0,
            unsupported: 0,
            errors: [],
            failed: batch.map((f) => f.name),
          })
          continue
        }
        try {
          const response = await sendWithRetry(() => {
            const form = new FormData()
            for (const file of batch) {
              form.append('files', file, file.webkitRelativePath || file.name)
            }
            return fetch(`${API_BASE}/projects/${projectId}/import-upload${into}`, {
              method: 'POST',
              headers: { 'Accept-Language': getLocale() },
              body: form,
            })
          })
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
        } catch {
          rep = mergeReports(rep, {
            found_files: batch.length,
            registered: 0,
            duplicates: 0,
            unsupported: 0,
            errors: [],
            failed: batch.map((f) => f.name),
          })
        }
        sent += batch.length
        setUploadProgress({ sent, total: toSend.length })
        setReport(rep)
      }
      if (stop != null) setError(stop)
      setReport(rep)
      sessionStorage.setItem(reportKey(reportUserId, projectId), JSON.stringify(rep))
      setPages((await apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)).items)
      void refreshCollections()
    } catch (e) {
      setError(e)
    } finally {
      setUploading(false)
      setUploadProgress(null)
      resetInputs()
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
  const applyBulk = async (e: FormEvent) => {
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
      apiGet<Project>(`/projects/${projectId}`)
        .then(setProject)
        .catch(() => undefined)
    } catch (e) {
      setError(e)
    }
  }

  const refreshPages = async () => {
    const r = await apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`)
    setPages(r.items)
  }

  // Pages are committed in blocks during an import: refresh the list while one runs,
  // so they appear as they are created.
  const importing = uploading || zipJob?.job.phase === 'registering' || iiifJob != null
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
      navigate(projectPath(projectId, `riconoscimenti/${run.id}`))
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
      navigate('/progetti')
    } catch (e) {
      setError(e)
      setDeleting(false)
      setConfirmingDelete(false)
    }
  }

  // The pages of the collection being looked at (all of them without a filter).
  // In file-name order, so a gap in an uploaded folder shows where it is.
  const scopedPages = useMemo(
    () => sortPagesByName(pages.filter((page) => matchesCollection(page, collectionFilter))),
    [pages, collectionFilter],
  )
  const filteredPages = useMemo(() => {
    const query = pageQuery.trim().toLocaleLowerCase()
    return query
      ? scopedPages.filter((page) => pageLabel(page).toLocaleLowerCase().includes(query))
      : scopedPages
  }, [scopedPages, pageQuery])

  const selectCollection = (filter: CollectionFilter) => {
    setSelected(new Set())
    setMoveNotice(null)
    setParam('collezione', filter === 'all' ? null : String(filter))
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

  const allSelected = scopedPages.length > 0 && scopedPages.every((p) => selected.has(p.id))
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(scopedPages.map((p) => p.id)))
  const toggleOne = (pid: number) =>
    setSelected((cur) => {
      const next = new Set(cur)
      if (next.has(pid)) next.delete(pid)
      else next.add(pid)
      return next
    })

  const th =
    'px-2 py-1 text-left text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]'
  const td = 'px-2 py-1 align-middle'
  const errorCount = useMemo(() => report?.errors.length ?? 0, [report])

  if (!project && projectLoading)
    return (
      <div className="p-3">
        <Loading label={t('common.loading')} />
      </div>
    )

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
          onClose={() => setZipQueue((cur) => cur.slice(1))}
          onProgress={(job) => setZipJob(job ? { name: zipQueue[0].name, job } : null)}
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
          onClose={() => setIiifOpen(false)}
          onProgress={setIiifJob}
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
                disabled={uploading}
                onClick={() => filesInputRef.current?.click()}
              >
                {t('workflow.importFiles')}
              </button>
              <button
                type="button"
                className="menu-item"
                disabled={uploading}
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
                disabled={iiifJob != null}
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
          <Menu label={t('ux.projectActions')}>
            <button type="button" onClick={() => setShareOpen(true)} className="menu-item">
              <IconUsers size={13} />
              {t(canManage ? 'share.button' : 'team.peopleAccess')}
            </button>
            <Link to={projectPath(projectId, 'avanzate')} className="menu-item no-underline">
              <IconEnv size={13} />
              {t('project.advanced')}
            </Link>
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
                    disabled={uploading}
                    onClick={() => filesInputRef.current?.click()}
                  >
                    {uploading ? t('project.uploading') : t('project.chooseFiles')}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={uploading}
                    onClick={() => folderInputRef.current?.click()}
                  >
                    {t('project.chooseFolder')}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={iiifJob != null}
                    onClick={() => setIiifOpen(true)}
                  >
                    {t('iiif.menu')}
                  </button>
                </div>
              </div>
            )
          const bar = (button: ReactNode, hint: string) => (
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
              t('project.recognizeHint', {
                engine:
                  engine === 'model'
                    ? inference.model || t('recognition.activeModel')
                    : t('recognition.localOcr'),
              }),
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
              to={projectPath(projectId, 'riconoscimenti')}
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
            <div
              className="mt-2 h-1.5 overflow-hidden border border-[color:var(--color-rule-strong)]"
              role="progressbar"
              aria-label={t('project.scanningLabel')}
            >
              <div
                className="h-full animate-pulse bg-[color:var(--color-sig)] transition-[width] duration-300"
                style={{
                  width: scanProgress.total
                    ? `${Math.max(3, (scanProgress.current / scanProgress.total) * 100)}%`
                    : '25%',
                }}
              />
            </div>
          </Module>
        </div>
      )}

      {uploadProgress && (
        <div role="status" className="mb-3 text-[13px]">
          <p>
            {t('project.uploadProgress', {
              sent: uploadProgress.sent,
              total: uploadProgress.total,
            })}
          </p>
          <ProgressBar
            value={uploadProgress.total ? uploadProgress.sent / uploadProgress.total : 0}
            label={t('project.uploading')}
          />
        </div>
      )}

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
              <p className="text-[13px]">
                {t('project.checkAllPresent', {
                  total: folderCheck.total,
                  folder: folderCheck.folder,
                })}
              </p>
            ) : (
              <>
                <p className="text-[13px]">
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

      {iiifJob && !iiifOpen && (
        <div role="status" className="mb-3 text-[13px]">
          <p>
            {iiifJob.label} ·{' '}
            {t('iiif.downloading', { current: iiifJob.current, total: iiifJob.total })}
          </p>
          <ProgressBar
            value={iiifJob.total ? iiifJob.current / iiifJob.total : 0}
            label={t('iiif.progress')}
          />
        </div>
      )}

      {zipJob && zipJob.job.total > 0 && zipQueue.length === 0 && (
        <div role="status" className="mb-3 text-[13px]">
          <p>
            {zipJob.job.phase === 'registering'
              ? t('zip.banner', {
                  name: zipJob.name,
                  current: zipJob.job.current,
                  total: zipJob.job.total,
                })
              : t('zip.extracting', { current: zipJob.job.current, total: zipJob.job.total })}
          </p>
          <ProgressBar
            value={zipJob.job.current / zipJob.job.total}
            label={t('zip.importingLabel')}
          />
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
                {t('project.failedBody')}
              </p>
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
            <div
              className="mb-3 flex flex-wrap items-center gap-1"
              role="group"
              aria-label={t('project.viewLabel')}
            >
              {(['thumbs', 'table'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={view === v}
                  onClick={() => setParam('vista', v === 'table' ? 'tabella' : null)}
                  className={`btn btn-sm ${view === v ? '!border-[color:var(--color-ink)] !bg-[color:var(--color-ink)] !text-white' : ''}`}
                >
                  {t(v === 'thumbs' ? 'project.viewThumbs' : 'project.viewTable')}
                </button>
              ))}
              {/* A project that does not use collections looks as before: one quiet link. */}
              {canEdit && collections && !hasCollections && (
                <button
                  type="button"
                  className="ml-auto text-[12px] text-[color:var(--color-sig-text)] underline-offset-2 hover:underline"
                  onClick={() => setNameDialog({ collection: null })}
                >
                  + {t('collections.createFirst')}
                </button>
              )}
            </div>
          )}

          {canEdit && pages.length > 0 && selected.size > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-lg)] border border-[color:var(--color-ink)] px-3 py-2 text-[13px]">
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
              {hasCollections && view === 'thumbs' && (
                <span className="text-[12px] text-[color:var(--color-ink-2)]">
                  {tn('collections.dragHint', selected.size)}
                </span>
              )}
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="btn btn-sm text-[color:var(--color-sig-text)]"
                  onClick={() => void removePages([...selected])}
                >
                  <IconTrash size={12} />
                  {tn('project.deletePages', selected.size)}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setSelected(new Set())}>
                  {t('project.deselect')}
                </button>
              </div>
            </div>
          )}
          {moveNotice && selected.size === 0 && (
            <p role="status" className="mb-3 text-[12px] text-[color:var(--color-ok)]">
              {moveNotice}
            </p>
          )}

          {view === 'thumbs' &&
            pages.length > 0 &&
            (scopedPages.length > 0 ? (
              <PageWall
                pages={scopedPages}
                loading={false}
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
              <p className="py-6 text-[13px] text-[color:var(--color-ink-2)]">
                {t('collections.emptyCollection')}
              </p>
            ))}

          {view === 'table' && pages.length > 0 && (
            <>
              {selected.size > 0 && (
                <div className="mb-3">
                  <Module
                    tab={tn('project.bulkTab', selected.size)}
                    aux={
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setSelected(new Set())}
                      >
                        {t('project.deselect')}
                      </button>
                    }
                  >
                    <p className="mb-2 max-w-[80ch] text-[12px] text-[color:var(--color-ink-2)]">
                      {t('project.bulkBody')}
                    </p>
                    <form onSubmit={(e) => void applyBulk(e)}>
                      <div className="grid gap-3 sm:grid-cols-4">
                        <Field label={t('project.issueDate')}>
                          <input
                            type="date"
                            value={bulkDraft.issue_date}
                            onChange={(e) =>
                              setBulkDraft((d) => ({ ...d, issue_date: e.target.value }))
                            }
                            className="fld"
                          />
                        </Field>
                        <Field label={t('project.issueYear')}>
                          <input
                            value={bulkDraft.issue_no}
                            placeholder={t('project.issueNoPlaceholder')}
                            onChange={(e) =>
                              setBulkDraft((d) => ({ ...d, issue_no: e.target.value }))
                            }
                            className="fld"
                          />
                        </Field>
                        <Field label={t('project.pageType')}>
                          <select
                            value={bulkDraft.page_type}
                            onChange={(e) =>
                              setBulkDraft((d) => ({ ...d, page_type: e.target.value }))
                            }
                            className="fld"
                          >
                            <option value="">{t('project.noChange')}</option>
                            {PAGE_TYPES.map((type) => (
                              <option key={type} value={type}>
                                {pageTypeLabel(type)}
                              </option>
                            ))}
                          </select>
                        </Field>
                        <Field label={t('project.status')}>
                          <select
                            value={bulkDraft.status}
                            onChange={(e) =>
                              setBulkDraft((d) => ({ ...d, status: e.target.value }))
                            }
                            className="fld"
                          >
                            <option value="">{t('project.noChange')}</option>
                            {MANUAL_PAGE_STATUSES.map((s) => (
                              <option key={s} value={s}>
                                {statusLabel(s)}
                              </option>
                            ))}
                          </select>
                        </Field>
                      </div>
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <button
                          type="submit"
                          disabled={bulkBusy || !hasBulkDraft}
                          className="btn btn-sm btn-primary"
                        >
                          {t('project.applyBulk')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void setGoldSet()}
                          className="btn btn-sm"
                        >
                          {t('project.protectGold')}
                        </button>
                      </div>
                    </form>
                  </Module>
                </div>
              )}

              <div className="mb-3 max-w-md">
                <Field label={t('recognition.filterPages')}>
                  <input
                    type="search"
                    className="fld"
                    value={pageQuery}
                    onChange={(e) => {
                      setPageQuery(e.target.value)
                      setPageLimit(50)
                    }}
                    placeholder={t('recognition.filterPagesHint')}
                  />
                </Field>
              </div>
              <fieldset disabled={!canEdit} className="min-w-0">
                <Module
                  tab={t('project.registry')}
                  quiet
                  flush
                  aux={
                    <span className="flex flex-wrap items-center gap-2">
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
                      {selected.size > 0 && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={approveBusy}
                          onClick={() => void bulkApprove([...selected])}
                        >
                          {tn('project.approveSelected', selected.size)}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={approveBusy || pages.length === 0}
                        onClick={() => void bulkApprove(null)}
                      >
                        {t('project.approveAll')}
                      </button>
                      <span>{pagesLoading ? t('common.loading') : pagesN(pages.length)}</span>
                    </span>
                  }
                >
                  {pagesLoading ? (
                    <Loading label={t('common.loading')} />
                  ) : filteredPages.length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-[12px]">
                        <thead className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]">
                          <tr>
                            <th className={`${th} w-8`}>
                              <input
                                type="checkbox"
                                checked={allSelected}
                                onChange={toggleAll}
                                aria-label={t('project.selectAll')}
                              />
                            </th>
                            <th className={`${th} w-12`}>{t('project.colPage')}</th>
                            <th className={th}>{t('project.colFile')}</th>
                            <th className={`${th} hidden w-32 xl:table-cell`}>
                              {t('project.colDate')}
                            </th>
                            <th className={`${th} hidden w-28 xl:table-cell`}>
                              {t('project.colIssue')}
                            </th>
                            <th className={`${th} hidden w-16 xl:table-cell`}>
                              {t('project.colNumber')}
                            </th>
                            <th className={`${th} w-36`}>{t('project.colType')}</th>
                            <th className={`${th} w-32`}>{t('project.colStatus')}</th>
                            <th className={`${th} w-32`}>{t('project.colAction')}</th>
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
                                    onChange={() => toggleOne(p.id)}
                                    aria-label={t('project.selectPage', { path: label })}
                                  />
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
                                      src={`${API_BASE}/pages/${p.id}/thumbnail`}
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
                                    {canEdit && (
                                      <button
                                        type="button"
                                        onClick={() => void removePages([p.id])}
                                        className="btn btn-sm text-[color:var(--color-sig-text)]"
                                        aria-label={t('project.deletePageLabel', { path: label })}
                                        title={t('common.delete')}
                                      >
                                        <IconTrash size={11} />
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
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
