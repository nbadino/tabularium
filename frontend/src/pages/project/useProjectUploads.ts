import { useCallback, useEffect, useRef, useState } from 'react'
import type { CollectionFilter } from '../../app/collections'
import { useConfirm } from '../../app/confirm'
import { takeUpload } from '../../app/pendingUpload'
import { getLocale, useI18n } from '../../i18n'
import { apiGet, apiPost } from '../../lib/api'
import { API_BASE } from '../../lib/endpoints'
import type { PageItem, Project, ScanReport, UploadCheck } from '../../lib/types'
import type { RetryInfo } from '../../lib/uploadBatches'
import {
  batchFiles,
  CHECK_CHUNK,
  mergeReports,
  sendWithRetry,
  sortFilesByName,
  splitByCheck,
} from '../../lib/uploadBatches'
import { isZip } from '../../lib/zipImport'
import { loadReport, reportKey } from './helpers'

export interface FolderCheckResult {
  folder: string
  total: number
  missing: File[]
}

export interface ScanProgress {
  current: number
  total: number
  file?: string
}

interface UseProjectUploadsOptions {
  projectId: number
  reportUserId: string | number
  collectionFilter: CollectionFilter
  setPages: (pages: PageItem[]) => void
  setProject: (project: Project) => void
  setError: (error: unknown) => void
  refreshCollections: () => Promise<unknown>
}

export function useProjectUploads({
  projectId,
  reportUserId,
  collectionFilter,
  setPages,
  setProject,
  setError,
  refreshCollections,
}: UseProjectUploadsOptions) {
  const { t } = useI18n()
  const confirm = useConfirm()

  const [busy, setBusy] = useState(false)
  const [scanProgress, setScanProgress] = useState<ScanProgress>({ current: 0, total: 0 })
  const [report, setReport] = useState<ScanReport | null>(() => loadReport(reportUserId, projectId))

  const filesInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const checkInputRef = useRef<HTMLInputElement>(null)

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
  const [folderCheck, setFolderCheck] = useState<FolderCheckResult | null>(null)
  const [uploading, setUploading] = useState(false)
  const [zipQueue, setZipQueue] = useState<File[]>([])

  const mountedRef = useRef(true)
  const activeProjectIdRef = useRef(projectId)
  activeProjectIdRef.current = projectId
  const scanAbortRef = useRef<AbortController | null>(null)
  const scanTimerRef = useRef<number | null>(null)

  const cancelScan = useCallback(() => {
    scanAbortRef.current?.abort()
    scanAbortRef.current = null
    if (scanTimerRef.current != null) {
      window.clearTimeout(scanTimerRef.current)
      scanTimerRef.current = null
    }
  }, [])

  const resetBusyState = useCallback(() => {
    if (mountedRef.current) {
      setBusy(false)
      setScanProgress({ current: 0, total: 0 })
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelScan()
    }
  }, [cancelScan])

  useEffect(() => {
    setReport(loadReport(reportUserId, projectId))
    setFailedFiles([])
    setUploadCancelled(null)
  }, [projectId, reportUserId])

  useEffect(() => {
    if (!uploading) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [uploading])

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
        resetBusyState()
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const clearReport = () => {
    sessionStorage.removeItem(reportKey(reportUserId, projectId))
    setReport(null)
  }

  return {
    busy,
    scanProgress,
    report,
    clearReport,
    cancelScan,
    resetBusyState,
    scan,
    filesInputRef,
    folderInputRef,
    checkInputRef,
    uploadProgress,
    uploadRetry,
    uploadCancelled,
    setUploadCancelled,
    failedFiles,
    queuedUploadFiles,
    folderCheck,
    setFolderCheck,
    uploading,
    zipQueue,
    setZipQueue,
    cancelUpload,
    uploadFolder,
    checkFolder,
  }
}
