/** Operational overview: state of the data, next gesture and access to the three tools. */

import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import { useInference } from '../app/inference'
import { datasetUsable, type Workflow } from '../app/pipeline'
import { projectPath } from '../app/projectPaths'
import { Badge, ErrorNotice, Field, Loading, Module, PageHeader } from '../app/ui'
import { tn, useI18n } from '../i18n'
import { apiGet } from '../lib/api'
import type { DatasetStatus, TrainingStatus } from '../lib/types'
import { runStateLabel } from '../lib/vocab'

type Overview = { workflow: Workflow; dataset: DatasetStatus; training: TrainingStatus }

export default function FineTuningPage() {
  const { t } = useI18n()
  const inference = useInference()
  const [projectId, setProjectId] = useState<number | ''>('')
  const [overview, setOverview] = useState<Overview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [retry, setRetry] = useState(0)
  const onProject = (id: number | '') => {
    setProjectId(id)
    writeActiveProject(id === '' ? null : id)
    setOverview(null)
    setError(null)
  }
  const routeProjectId = useRouteProjectId()
  const projects = useProjects(onProject, setError)

  useEffect(() => {
    if (projectId === '') {
      setLoading(false)
      return
    }
    let alive = true
    setOverview(null)
    setLoading(true)
    setError(null)
    void Promise.all([
      apiGet<Workflow>(`/projects/${projectId}/workflow`),
      apiGet<DatasetStatus>(`/projects/${projectId}/datasets`),
      apiGet<TrainingStatus>(`/projects/${projectId}/training/status`),
    ])
      .then(([workflow, dataset, training]) => {
        if (alive) setOverview({ workflow, dataset, training })
      })
      .catch((e) => {
        if (alive) setError(e)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, retry])

  const hasPages = (overview?.workflow.total_pages ?? 0) > 0
  const gold = overview?.workflow.approved_pages ?? 0
  const dataReady = overview ? datasetUsable(overview.dataset) : false
  const active = overview?.training.active === true
  const readOnly = projects.find((p) => p.id === projectId)?.access?.can_edit === false
  const trained = overview?.training.run?.state === 'finished'
  const prepared = overview?.training.run?.prepare_job
  const modelReady = prepared?.state === 'finished' && Boolean(prepared.model_id)
  const studio = overview?.workflow.next_page
    ? projectPath(Number(projectId), 'studio', { page: overview.workflow.next_page.id })
    : projectPath(Number(projectId), 'studio')
  const next = readOnly
    ? {
        to: studio,
        title: 'team.readerTitle',
        body: 'team.readerNotice',
        action: 'team.openReader',
      }
    : active
      ? {
          to: projectPath(Number(projectId), 'fine-tuning/addestra'),
          title: 'ux.nextRunning',
          body: 'ux.nextRunningBody',
          action: 'ux.monitorTraining',
        }
      : !hasPages
        ? {
            to: `/progetti/${projectId}`,
            title: 'ux.nextImport',
            body: 'ux.nextImportBody',
            action: 'workflow.addPages',
          }
        : !dataReady && gold === 0
          ? {
              to: studio,
              title: 'ux.nextReview',
              body: 'ux.nextReviewBody',
              action: 'dataset.material.openStudio',
            }
          : !dataReady
            ? {
                to: projectPath(Number(projectId), 'fine-tuning/dati'),
                title: 'ux.nextDataset',
                body: 'ux.nextDatasetBody',
                action: 'pipeline.steps.datasetAction',
              }
            : trained && !modelReady
              ? {
                  to: projectPath(Number(projectId), 'fine-tuning/addestra'),
                  title: 'ux.nextPrepare',
                  body: 'ux.nextPrepareBody',
                  action: 'training.prepareCheckpoint',
                }
              : trained &&
                  (inference.adapterId !== prepared?.model_id ||
                    !inference.enabled ||
                    !inference.available)
                ? {
                    to: `/modelli?modello=${encodeURIComponent(prepared?.model_id ?? '')}&passo=dove`,
                    title: 'ux.nextServe',
                    body: 'ux.nextServeBody',
                    action: 'training.serveModel',
                  }
                : trained
                  ? {
                      to: projectPath(Number(projectId), 'fine-tuning/valuta'),
                      title: 'ux.nextEvaluate',
                      body: 'ux.nextEvaluateBody',
                      action: 'pipeline.steps.evaluateAction',
                    }
                  : {
                      to: projectPath(Number(projectId), 'fine-tuning/addestra', { view: 'new' }),
                      title: 'ux.nextTrain',
                      body: 'ux.nextTrainBody',
                      action: 'ux.configureTraining',
                    }

  return (
    <div className="p-3">
      <PageHeader
        title={t('nav.training')}
        aux={
          routeProjectId == null ? (
            <div className="w-[min(24rem,100%)]">
              <Field label={t('training.project')}>
                <select
                  className="fld"
                  value={projectId}
                  onChange={(e) => onProject(e.target.value ? Number(e.target.value) : '')}
                >
                  <option value="">{t('common.chooseProject')}</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          ) : undefined
        }
      />
      {error != null && (
        <div className="mb-3">
          <ErrorNotice
            error={error}
            onRetry={projectId !== '' ? () => setRetry((n) => n + 1) : undefined}
            retrying={loading}
            retryLabel={t('ux.retryStatus')}
          />
        </div>
      )}
      {projectId === '' && (
        <Module tab={t('ux.nextStep')} quiet>
          <p className="mb-3 text-[13px]">{t('ux.pickRefineProject')}</p>
          <Link className="btn no-underline" to="/progetti">
            {t('nav.projects')}
          </Link>
        </Module>
      )}
      {projectId !== '' && loading && !overview && <Loading label={t('ux.loadingStatus')} />}
      {overview && (
        <>
          <section
            aria-label={t('ux.nextStep')}
            className="mb-8 flex flex-wrap items-center gap-5 py-5"
          >
            <div className="min-w-0 flex-1 basis-64">
              <h2 className="text-[18px] font-bold">{t(next.title)}</h2>
              <p className="mt-1 max-w-[85ch] text-[13px] text-[color:var(--color-ink-2)]">
                {t(next.body)}
              </p>
            </div>
            <Link to={next.to} className="btn btn-primary no-underline">
              {t(next.action)}
            </Link>
          </section>
          <section aria-label={t('ux.refineTools')} className="mt-6">
            <ol className="ruled">
              {[
                {
                  to: projectPath(Number(projectId), 'fine-tuning/dati'),
                  title: 'workflow.dataset',
                  status: dataReady
                    ? t('ux.dataReady')
                    : gold > 0
                      ? `${t('ux.dataNotBuilt')} · ${tn('ux.goldCount', gold)}`
                      : tn('ux.goldCount', 0),
                },
                {
                  to: projectPath(Number(projectId), 'fine-tuning/addestra'),
                  title: 'workflow.train',
                  status: overview.training.run
                    ? runStateLabel(overview.training.run.state)
                    : t('ux.noTraining'),
                },
                {
                  to: projectPath(Number(projectId), 'fine-tuning/valuta'),
                  title: 'workflow.evaluate',
                  status:
                    gold > 0
                      ? `${t('ux.notEvaluated')} · ${tn('ux.goldCount', gold)}`
                      : t('ux.needsGold'),
                },
                {
                  to: projectPath(Number(projectId), 'fine-tuning/confronta'),
                  title: 'benchmark.title',
                  status: gold > 0 ? tn('ux.goldCount', gold) : t('ux.needsGold'),
                },
              ].map((step) => (
                <li key={step.to}>
                  <Link
                    to={step.to}
                    className="flex flex-wrap items-center gap-x-5 gap-y-2 py-4 no-underline hover:bg-[color:var(--color-fill)]"
                  >
                    <div className="min-w-0 flex-1 basis-64">
                      <h3 className="text-[15px] font-semibold">{t(step.title)}</h3>
                    </div>
                    <Badge tone="neutral">{step.status}</Badge>
                    <span aria-hidden="true">→</span>
                  </Link>
                </li>
              ))}
            </ol>
          </section>
        </>
      )}
    </div>
  )
}
