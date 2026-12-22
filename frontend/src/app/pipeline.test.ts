/**
 * The corpus's three paths.
 *
 * These assertions defend the product choice: the corpus is not a row of compulsory stages, so
 * the recognition path cannot depend on fine-tuning, and the blocked paths are blocked for a
 * stated reason.
 */
import { describe, expect, it } from 'vitest'
import { datasetUsable, buildPipeline, buildBranches, type BranchInput } from './pipeline'
import type { Project, RecognitionRun } from '../lib/types'

function project(): Project {
  return {
    id: 1,
    name: 'Tabularium Smoke',
    owner_id: null,
    root_dir: '/tmp/data',
    archive_dir: '/tmp/scans',
    settings_json: {},
    pages_count: 3,
    created_at: '2026-01-01',
  }
}

function run(overrides: Partial<RecognitionRun> = {}): RecognitionRun {
  return {
    id: 1,
    project_id: 1,
    state: 'finished',
    engine: 'model',
    mode: 'replace_drafts',
    model_mode: 'native',
    model_name: 'MonkeyOCRv2',
    adapter_id: 'monkeyocrv2-parsing',
    provider: 'local',
    endpoint: null,
    stop_policy: 'none',
    total_pages: 3,
    completed_pages: 3,
    succeeded_pages: 3,
    failed_pages: 0,
    error: null,
    created_at: '2026-01-01',
    started_at: null,
    heartbeat_at: null,
    ended_at: null,
    ...overrides,
  }
}

function input(overrides: Partial<BranchInput> = {}): BranchInput {
  return {
    project: project(),
    workflow: {
      counts: { new: 3 },
      total_pages: 3,
      approved_pages: 0,
      progress: 0,
      next_page: null,
    },
    dataset: { built: false, report: null },
    training: { active: false, run: null, log_tail: '', metrics: [], gpu: [] },
    runs: [],
    ...overrides,
  }
}

describe('buildBranches', () => {
  it('without registered pages, recognise and annotate declare what is missing', () => {
    const branches = buildBranches(
      input({
        workflow: {
          counts: {},
          total_pages: 0,
          approved_pages: 0,
          progress: 0,
          next_page: null,
        },
      }),
    )
    const recognize = branches.find((b) => b.id === 'recognize')!
    const annotate = branches.find((b) => b.id === 'annotate')!
    expect(recognize.state).toBe('blocked')
    expect(annotate.state).toBe('blocked')
    expect(recognize.needs).toBeTruthy()
    expect(recognize.detail).toBe('')
  })

  it('without runs the recognition path is ready and recommended, and does not depend on training', () => {
    const branches = buildBranches(input())
    const recognize = branches.find((b) => b.id === 'recognize')!
    const refine = branches.find((b) => b.id === 'refine')!
    expect(recognize.state).toBe('todo')
    expect(recognize.recommended).toBe(true)
    expect(recognize.detail).toContain('3')
    expect(recognize.action.to).toBe('/')
    // The optional branch stays open but not recommended and without a plate.
    expect(refine.recommended).toBe(false)
    expect(refine.action.to).toBe('/dataset')
  })

  it('with results the recognition leads to the results, it does not start over', () => {
    const branches = buildBranches(input({ runs: [run()] }))
    const recognize = branches.find((b) => b.id === 'recognize')!
    expect(recognize.detail).toContain('3')
    expect(recognize.action.to).toBe('/risultati')
  })

  it('a run in progress tells the progress instead of offering an action', () => {
    const branches = buildBranches(
      input({ runs: [run({ state: 'running', completed_pages: 1, succeeded_pages: 1 })] }),
    )
    const recognize = branches.find((b) => b.id === 'recognize')!
    expect(recognize.state).toBe('active')
    expect(recognize.detail).toContain('1/3')
    expect(recognize.action.to).toBe('/')
  })

  it('annotating is over only when no page is new any more', () => {
    const parziale = buildBranches(input()).find((b) => b.id === 'annotate')!
    expect(parziale.state).toBe('todo')
    const completo = buildBranches(
      input({
        workflow: {
          counts: { exported: 3 },
          total_pages: 3,
          approved_pages: 3,
          progress: 1,
          next_page: null,
        },
      }),
    ).find((b) => b.id === 'annotate')!
    expect(completo.state).toBe('done')
  })

  it("an annotated page counts as worked on, as the archive's header says", () => {
    const branches = buildBranches(
      input({
        workflow: {
          counts: { annotated: 1, new: 2 },
          total_pages: 3,
          approved_pages: 0,
          progress: 0,
          next_page: null,
        },
      }),
    )
    const annotate = branches.find((b) => b.id === 'annotate')!
    expect(annotate.detail).toContain('1/3')
    expect(annotate.state).toBe('todo')
  })

  it('the "refine" branch follows the first stage not closed', () => {
    const datasetAperto = buildBranches(input()).find((b) => b.id === 'refine')!
    expect(datasetAperto.action.to).toBe('/dataset')

    const trainingAperto = buildBranches(
      input({
        dataset: {
          built: true,
          report: {
            built_at: '2026-01-02T10:00:00Z',
            pages: { with_blocks: 1 },
          } as never,
        },
      }),
    ).find((b) => b.id === 'refine')!
    expect(trainingAperto.action.to).toBe('/training')

    const trainingInCorso = buildBranches(
      input({
        dataset: { built: true, report: { built_at: '2026-01-02T10:00:00Z', pages: { with_blocks: 1 } } as never },
        training: {
          active: true,
          run: { run_id: 'r1', state: 'running' },
          log_tail: '',
          metrics: [],
          gpu: [],
        },
      }),
    ).find((b) => b.id === 'refine')!
    expect(trainingInCorso.state).toBe('active')
  })
})

// The prerequisites depend on the activity: a corpus can still be under review.
describe('fine-tuning prerequisites', () => {
  it('a dataset already built unlocks training even with pages still new', () => {
    const stages = buildPipeline(input({ dataset: { built: true, report: { pages: { with_blocks: 1 }, built_at: '2026-10-17' } as import('../lib/types').DatasetReport } }))
    expect(stages.find((s) => s.id === 'train')?.state).toBe('current')
  })

  it('an approved sample allows dataset and evaluation before training', () => {
    const stages = buildPipeline(input({ workflow: {
      counts: { new: 2, approved: 1 }, total_pages: 3, approved_pages: 1,
      progress: 1 / 3, next_page: null,
    } }))
    expect(stages.find((s) => s.id === 'dataset')?.state).toBe('current')
    expect(stages.find((s) => s.id === 'evaluate')?.state).toBe('current')
    expect(stages.find((s) => s.id === 'train')?.state).toBe('blocked')
  })
})

it('an empty report does not unlock training', () => {
  const dataset = { built: true, report: { pages: { with_blocks: 0 }, built_at: '2026-10-17' } as import('../lib/types').DatasetReport }
  expect(datasetUsable(dataset)).toBe(false)
  expect(buildPipeline(input({ dataset })).find((s) => s.id === 'train')?.state).toBe('blocked')
})
