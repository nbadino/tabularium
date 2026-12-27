import { describe, expect, it } from 'vitest'
import type { Project } from '../lib/types'
import { buildPipeline, datasetUsable, type PipelineInput } from './pipeline'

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

function input(overrides: Partial<PipelineInput> = {}): PipelineInput {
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
    ...overrides,
  }
}

// The prerequisites depend on the activity: a corpus can still be under review.
describe('fine-tuning prerequisites', () => {
  it('a dataset already built unlocks training even with pages still new', () => {
    const stages = buildPipeline(
      input({
        dataset: {
          built: true,
          report: {
            pages: { with_blocks: 1 },
            built_at: '2026-10-17',
          } as import('../lib/types').DatasetReport,
        },
      }),
    )
    expect(stages.find((s) => s.id === 'train')?.state).toBe('current')
  })

  it('an approved sample allows dataset and evaluation before training', () => {
    const stages = buildPipeline(
      input({
        workflow: {
          counts: { new: 2, approved: 1 },
          total_pages: 3,
          approved_pages: 1,
          progress: 1 / 3,
          next_page: null,
        },
      }),
    )
    expect(stages.find((s) => s.id === 'dataset')?.state).toBe('current')
    expect(stages.find((s) => s.id === 'evaluate')?.state).toBe('current')
    expect(stages.find((s) => s.id === 'train')?.state).toBe('blocked')
  })
})

it('an empty report does not unlock training', () => {
  const dataset = {
    built: true,
    report: {
      pages: { with_blocks: 0 },
      built_at: '2026-10-17',
    } as import('../lib/types').DatasetReport,
  }
  expect(datasetUsable(dataset)).toBe(false)
  expect(buildPipeline(input({ dataset })).find((s) => s.id === 'train')?.state).toBe('blocked')
})
