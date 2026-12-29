// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { TestQueryProvider } from '../../test/queryWrapper'
import TrainingStatusPanel from './TrainingStatusPanel'

vi.mock('../../lib/api', () => ({
  apiGet: vi.fn(async () => ({
    plan: { mode: 'register', ready: true, needs_merge: false, blockers: [] },
    job: { state: 'finished' },
    model: { id: 'custom-run-04', display_name: 'Qwen2.5-VL · fine-tuned run-04' },
  })),
  apiPost: vi.fn(),
}))

afterEach(cleanup)

describe('TrainingStatusPanel checkpoint export', () => {
  it('renders a Download checkpoint link on finished runs with a local checkpoint', async () => {
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <TrainingStatusPanel
            projectId={7}
            state="finished"
            gpuList={[]}
            canCleanup={false}
            cleanupArmed={false}
            onCleanup={vi.fn()}
            runs={[]}
            selectedRunId="run-04"
            onSelectRun={vi.fn()}
            onResumeRun={vi.fn()}
            status={{
              active: false,
              log_tail: '',
              metrics: [],
              gpu: [],
              run: {
                run_id: 'run-04',
                state: 'finished',
                checkpoint: {
                  path: '/data/projects/7/runs/run-04/checkpoints/checkpoint-100',
                  relative_path: 'checkpoints/checkpoint-100',
                  name: 'checkpoint-100',
                  bytes: 1024 * 1024,
                  train_type: 'full',
                  merged_path: null,
                  merged_relative_path: null,
                  merged_bytes: 0,
                  needs_merge: false,
                },
              },
            }}
          />
        </MemoryRouter>
      </TestQueryProvider>,
    )

    const link = await screen.findByRole('link', {
      name: /Download checkpoint|Scarica checkpoint|Télécharger le checkpoint/,
    })
    expect(link).toHaveAttribute('href', '/api/projects/7/training/runs/run-04/checkpoint/export')
    expect(link).toHaveAttribute('download')
  })
})
