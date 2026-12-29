import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { IiifJob } from '../../app/IiifImportDialog'
import { apiGet, apiPost } from '../../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../lib/queries'
import type { PageItem, Project } from '../../lib/types'
import type { ZipJob } from '../../lib/zipImport'
import { listZipJobs } from '../../lib/zipImport'
import { loadDismissedJobs, saveDismissedJobs } from './helpers'

interface UseProjectImportJobsOptions {
  projectId: number
  reportUserId: string | number
  setPages: (pages: PageItem[]) => void
  setProject: (project: Project) => void
  setError: (error: unknown) => void
  refreshCollections: () => Promise<unknown>
}

export function useProjectImportJobs({
  projectId,
  reportUserId,
  setPages,
  setProject,
  setError,
  refreshCollections,
}: UseProjectImportJobsOptions) {
  const queryClient = useQueryClient()
  const [dismissedJobs, setDismissedJobs] = useState<Set<string>>(() =>
    loadDismissedJobs(reportUserId, projectId),
  )
  const [stoppingIiifIds, setStoppingIiifIds] = useState<Set<string>>(() => new Set())
  const [activeZipDialogJobId, setActiveZipDialogJobId] = useState<string | null>(null)
  const [finishedZipDialogJobId, setFinishedZipDialogJobId] = useState<string | null>(null)
  const [finishedIiifDialogJobId, setFinishedIiifDialogJobId] = useState<string | null>(null)

  useEffect(() => {
    setDismissedJobs(loadDismissedJobs(reportUserId, projectId))
  }, [projectId, reportUserId])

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

  return {
    dismissJob,
    stoppingIiifIds,
    activeZipDialogJobId,
    setActiveZipDialogJobId,
    finishedZipDialogJobId,
    setFinishedZipDialogJobId,
    finishedIiifDialogJobId,
    setFinishedIiifDialogJobId,
    visibleZipJobs,
    visibleIiifJobs,
    hasRegisteringZip,
    hasRunningIiif,
    upsertZipJob,
    upsertIiifJob,
    stopIiifJob,
  }
}
