import { useQueryClient } from '@tanstack/react-query'
import type { Dispatch, SetStateAction, SubmitEvent } from 'react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useConfirm } from '../../app/confirm'
import { useInference } from '../../app/inference'
import { projectPath } from '../../app/projectPaths'
import { tn, useI18n } from '../../i18n'
import { apiDelete, apiGet, apiPatch, apiPost } from '../../lib/api'
import { defaultEngine } from '../../lib/defaultEngine'
import { queryKeys } from '../../lib/queries'
import type { PageItem, PrefillEngines, Project, RecognitionRun } from '../../lib/types'
import { reportKey } from './helpers'
import type { BulkDraft } from './ProjectSelectionBar'

interface UseProjectPageActionsOptions {
  projectId: number
  reportUserId: string | number
  project: Project | null
  setProject: (project: Project) => void
  engines: PrefillEngines | null
  canAdminister: boolean
  selected: Set<number>
  setSelected: Dispatch<SetStateAction<Set<number>>>
  setPages: Dispatch<SetStateAction<PageItem[]>>
  setError: (error: unknown) => void
  refreshPages: () => Promise<void>
  refreshCollections: () => Promise<unknown>
  refreshTrash: () => Promise<void>
}

export function useProjectPageActions({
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
}: UseProjectPageActionsOptions) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const inference = useInference()

  const [approveDrafts, setApproveDrafts] = useState(false)
  const [approveBusy, setApproveBusy] = useState(false)
  const [approveNotice, setApproveNotice] = useState<string | null>(null)
  const [bulkDraft, setBulkDraft] = useState<BulkDraft>({
    issue_date: '',
    issue_no: '',
    page_type: '',
    status: '',
  })
  const [bulkBusy, setBulkBusy] = useState(false)
  const [recognizing, setRecognizing] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [typedName, setTypedName] = useState('')
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (selected.size === 0) {
      setBulkDraft({ issue_date: '', issue_no: '', page_type: '', status: '' })
    }
  }, [selected.size])

  const hasBulkDraft = Boolean(
    bulkDraft.issue_date || bulkDraft.issue_no.trim() || bulkDraft.page_type || bulkDraft.status,
  )

  const updateField = async (pageId: number, field: string, value: string) => {
    setPages((cur) => cur.map((p) => (p.id === pageId ? { ...p, [field]: value } : p)))
    try {
      await apiPatch<PageItem>(`/pages/${pageId}`, { [field]: value || null })
    } catch (e) {
      void refreshPages().catch(() => undefined)
      setError(e)
    }
  }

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

  return {
    approveDrafts,
    setApproveDrafts,
    approveBusy,
    approveNotice,
    bulkDraft,
    setBulkDraft,
    bulkBusy,
    hasBulkDraft,
    recognizing,
    confirmingDelete,
    setConfirmingDelete,
    typedName,
    setTypedName,
    deleting,
    engine,
    activeModelName: inference.model,
    updateField,
    applyBulk,
    setGoldSet,
    approvePage,
    removePages,
    bulkApprove,
    recognizeUnread,
    removeProject,
  }
}
