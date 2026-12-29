/**
 * Shared TanStack React Query keys and polling hooks.
 *
 * Every polling query disables background refetching (`refetchIntervalInBackground: false`)
 * and refreshes immediately when the browser tab regains focus (`refetchOnWindowFocus: true`),
 * while sharing cache entries across mounted views to eliminate duplicate polling.
 */
import { useQuery } from '@tanstack/react-query'
import { syncInferenceFromBackend } from '../app/inference'
import { apiGet } from './api'
import type { RecognitionRun } from './types'

export const POLLING_QUERY_DEFAULTS = {
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
  staleTime: 0,
} as const

export const RECOGNITION_RUNS_POLL_MS = 4000
export const INFERENCE_SYNC_POLL_MS = 30_000

export const isRecognitionRunActive = (run: RecognitionRun | null | undefined) =>
  run?.state === 'queued' || run?.state === 'running'

export const queryKeys = {
  recognitionRuns: ['recognition-runs'] as const,
  recognitionRun: (projectId: number, runId: number, resultPage: number | null = null) =>
    ['recognition-run', projectId, runId, resultPage] as const,
  projects: ['projects'] as const,
  projectsTrash: ['projects', 'trash'] as const,
  inference: ['inference'] as const,
  inferenceTest: (url: string, model: string, adapterId: string) =>
    ['inference', 'test', url, model, adapterId] as const,
  prefillEngines: (url: string, enabled: boolean, model: string) =>
    ['prefill-engines', url, enabled, model] as const,
  serveStatus: (adapterId: string) => ['models', 'serve-status', adapterId] as const,
  hfAuth: ['models', 'hf-auth'] as const,
  modelRegistryPoll: (adapterId: string) => ['models', 'registry-poll', adapterId] as const,
  modalStatus: (template: string) => ['cloud', 'modal', template] as const,
  consensusRun: (projectId: number, runId: number) => ['consensus-run', projectId, runId] as const,
  projectNewPages: (projectId: number) => ['project-new-pages', projectId] as const,
  projectZipJobs: (projectId: number) => ['project-zip-jobs', projectId] as const,
  projectIiifJobs: (projectId: number) => ['project-iiif-jobs', projectId] as const,
  benchmarkStatus: (projectId: number) => ['benchmark-status', projectId] as const,
  benchmarkModels: ['benchmark', 'models'] as const,
  benchmarkProfiles: ['benchmark', 'profiles'] as const,
  trainingPrepareLog: (projectId: number, runId: string) =>
    ['training-prepare-log', projectId, runId] as const,
  vastTunnelProbe: (localUrl: string, servedName: string, adapter: string) =>
    ['cloud', 'vast', 'tunnel-probe', localUrl, servedName, adapter] as const,
  vastInstanceWait: (instanceId: number | string) =>
    ['cloud', 'vast', 'instance', String(instanceId)] as const,
  vastInstancesPoll: ['cloud', 'vast', 'instances-poll'] as const,
  vastProvisionLog: (host: string, port: number) =>
    ['cloud', 'vast', 'provision-log', host, port] as const,
  reviewQueue: (projectId: number, queryString: string) =>
    ['review-queue', projectId, queryString] as const,
  riskControl: (projectId: number) => ['risk-control', projectId] as const,
  visualSearch: (projectId: number) => ['visual-search', projectId] as const,
  visualSearchPages: (projectId: number) => ['visual-search-pages', projectId] as const,
  evaluationStatus: (projectId: number) => ['evaluation-status', projectId] as const,
  evaluationLocalStart: (adapterId: string, url: string, model: string) =>
    ['evaluation-local-start', adapterId, url, model] as const,
  trainingAutoJob: (projectId: number, jobId: string) =>
    ['training-auto-job', projectId, jobId] as const,
  trainingStatus: (projectId: number, runId: string | null) =>
    ['training-status', projectId, runId] as const,
  trainingPrepareCheckpoint: (projectId: number, runId: string) =>
    ['training-prepare-checkpoint', projectId, runId] as const,
  trainingVastRental: (instanceId: number | string) =>
    ['training-vast-rental', String(instanceId)] as const,
  pageConsensus: (pageId: number, projectId: number | '') =>
    ['page-consensus', pageId, projectId] as const,
  iiifImportJob: (projectId: number, jobId: string) =>
    ['iiif-import-job', projectId, jobId] as const,
}

/**
 * Shared recognition-runs query consumed by both `ActiveRunsIndicator` and `ProjectsPage`.
 * Polls every 4s only while at least one run is queued or running; pauses when idle or hidden.
 */
export function useRecognitionRunsQuery() {
  return useQuery({
    queryKey: queryKeys.recognitionRuns,
    queryFn: async ({ signal }) => {
      const out = await apiGet<{ items: RecognitionRun[] }>('/recognition-runs', { signal })
      return out.items
    },
    refetchInterval: (query) =>
      query.state.data?.some(isRecognitionRunActive) ? RECOGNITION_RUNS_POLL_MS : false,
    ...POLLING_QUERY_DEFAULTS,
  })
}

/**
 * Shared backend inference status sync consumed by `Layout`.
 * Polls every 30s while visible and pauses automatically when the tab is hidden.
 */
export function useInferenceSyncQuery() {
  return useQuery({
    queryKey: queryKeys.inference,
    queryFn: async ({ signal }) => (await syncInferenceFromBackend(signal)) ?? null,
    refetchInterval: INFERENCE_SYNC_POLL_MS,
    ...POLLING_QUERY_DEFAULTS,
  })
}
