/**
 * The path: where you are, and what blocks you.
 *
 * Six phases, computed from the corpus's real state and not from a counter saved somewhere. A
 * single place decides the order and the prerequisites, so the home, the phase pages and the
 * "next step" can never tell three different stories.
 */
import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { apiGet } from '../lib/api'
import type { DatasetStatus, Project, RecognitionRun, TrainingStatus } from '../lib/types'
import { runStateLabel } from '../lib/vocab'

export interface Workflow {
  counts: Record<string, number>
  total_pages: number
  approved_pages: number
  progress: number
  has_finished_training?: boolean
  next_page: { id: number; rel_path: string; status: string; blocks: number } | null
}

/** `blocked` means a prerequisite is missing, not that the user did something wrong. */
export type StageState = 'done' | 'current' | 'blocked'

export interface Stage {
  id: string
  /** Name of the phase, already translated. */
  name: string
  state: StageState
  /** What is true now of this phase (counts, date, state of the run). */
  detail: string
  /** Why it is worth doing — shown only on the current phase. */
  why: string
  /** What is missing — shown only on the blocked phases. */
  needs: string
  action: { label: string; to: string }
}

export interface PipelineInput {
  project: Project | null
  workflow: Workflow | null
  dataset: DatasetStatus | null
  training: TrainingStatus | null
}

/** An empty export is not material available for training. */
export function datasetUsable(status: DatasetStatus | null): boolean {
  return status?.built === true && (status.report?.pages?.with_blocks ?? 0) > 0
}

/**
 * The phases in order, each with the condition that considers it satisfied. `satisfied` looks
 * only at its own phase: `buildPipeline` decides the sorting into done/current/blocked from the
 * prerequisites of the single activity.
 */
function definitions({ project, workflow, dataset, training }: PipelineInput) {
  const wf = workflow
  const total = wf?.total_pages ?? 0
  const daFare = (wf?.counts.new ?? 0) + (wf?.counts.annotated ?? 0) + (wf?.counts.review ?? 0)
  const lavorate = Math.max(0, total - daFare)
  const runState = training?.run?.state
  const trainingDone = runState === 'finished'

  return [
    {
      id: 'project',
      name: t('pipeline.steps.projectName'),
      satisfied: project != null,
      detail: project?.name ?? '',
      why: t('pipeline.steps.projectTodo'),
      needs: t('pipeline.steps.projectNeeds'),
      action: { label: t('pipeline.steps.projectAction'), to: '/projects' },
    },
    {
      id: 'scan',
      name: t('pipeline.steps.scanName'),
      satisfied: total > 0,
      detail: total > 0 ? t('pipeline.steps.scanDone', { n: total }) : '',
      why: t('pipeline.steps.scanTodo'),
      needs: t('pipeline.steps.scanNeeds'),
      action: {
        label: t('pipeline.steps.scanAction'),
        to: project ? `/projects/${project.id}` : '/projects',
      },
    },
    {
      id: 'annotate',
      name: t('pipeline.steps.annotateName'),
      satisfied: (wf?.approved_pages ?? 0) > 0,
      detail: total > 0 ? t('pipeline.steps.annotateDetail', { done: lavorate, total }) : '',
      why: t('pipeline.steps.annotateTodo'),
      needs: t('pipeline.steps.annotateNeeds'),
      action: {
        label: t('pipeline.steps.annotateAction'),
        to: project ? `/projects/${project.id}/studio` : '/studio',
      },
    },
    {
      id: 'dataset',
      name: t('pipeline.steps.datasetName'),
      satisfied: datasetUsable(dataset),
      detail:
        dataset?.built && dataset.report
          ? t('pipeline.steps.datasetDone', {
              when: dataset.report.built_at.slice(0, 10),
            })
          : '',
      why: t('pipeline.steps.datasetTodo'),
      needs: t('pipeline.steps.datasetNeeds'),
      action: {
        label: t('pipeline.steps.datasetAction'),
        to: project ? `/projects/${project.id}/fine-tuning/data` : '/dataset',
      },
    },
    {
      id: 'train',
      name: t('pipeline.steps.trainName'),
      satisfied: trainingDone,
      detail: runState ? t('pipeline.steps.trainDone', { state: runStateLabel(runState) }) : '',
      why: t('pipeline.steps.trainTodo'),
      needs: t('pipeline.steps.trainNeeds'),
      action: {
        label: t('pipeline.steps.trainAction'),
        to: project ? `/projects/${project.id}/fine-tuning/train` : '/train',
      },
    },
    {
      id: 'evaluate',
      // Evaluation has no state persisted on the server side: it always stays the last available
      // phase, never "done". Declaring it completed would be a convenient lie.
      name: t('pipeline.steps.evaluateName'),
      satisfied: false,
      detail: '',
      why: t('pipeline.steps.evaluateTodo'),
      needs: t('pipeline.steps.evaluateNeeds'),
      action: {
        label: t('pipeline.steps.evaluateAction'),
        to: project ? `/projects/${project.id}/fine-tuning/evaluate` : '/evaluate',
      },
    },
  ]
}

export function buildPipeline(input: PipelineInput): Stage[] {
  const defs = definitions(input)
  const dependencies: Record<string, string[]> = {
    project: [],
    scan: ['project'],
    annotate: ['project', 'scan'],
    dataset: ['project', 'scan', 'annotate'],
    train: ['project', 'dataset'],
    evaluate: ['project', 'scan', 'annotate'],
  }
  return defs.map((d) => ({
    ...d,
    state: d.satisfied
      ? 'done'
      : dependencies[d.id].every((id) => defs.find((p) => p.id === id)?.satisfied)
        ? 'current'
        : 'blocked',
  }))
}

/**
 * Load the state the path needs. The three calls are not critical: when one fails the
 * corresponding phase simply appears not satisfied yet, and the path stays readable.
 */
export function usePipelineState(
  projectId: number | null,
  options: { dataset?: boolean; training?: boolean; runs?: boolean } = {},
) {
  const loadDataset = options.dataset !== false
  const loadTraining = options.training !== false
  const loadRuns = options.runs !== false
  const [workflow, setWorkflow] = useState<Workflow | null>(null)
  const [dataset, setDataset] = useState<DatasetStatus | null>(null)
  const [training, setTraining] = useState<TrainingStatus | null>(null)
  const [runs, setRuns] = useState<RecognitionRun[]>([])

  useEffect(() => {
    setWorkflow(null)
    setDataset(null)
    setTraining(null)
    setRuns([])
    if (projectId == null) return
    let alive = true
    apiGet<Workflow>(`/projects/${projectId}/workflow`)
      .then((w) => alive && setWorkflow(w))
      .catch(() => {})
    if (loadDataset)
      apiGet<DatasetStatus>(`/projects/${projectId}/datasets`)
        .then((d) => alive && setDataset(d))
        .catch(() => {})
    if (loadTraining)
      apiGet<TrainingStatus>(`/projects/${projectId}/training/status`)
        .then((s) => alive && setTraining(s))
        .catch(() => {})
    if (loadRuns)
      apiGet<{ items: RecognitionRun[] }>(`/recognition-runs?project_id=${projectId}`)
        .then((r) => alive && setRuns(r.items))
        .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectId, loadDataset, loadTraining, loadRuns])

  return { workflow, dataset, training, runs }
}
