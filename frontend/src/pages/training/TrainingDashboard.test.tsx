// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../../i18n'
import type { AutoTrainingJob, TrainingStatus } from '../../lib/types'
import { TestQueryProvider } from '../../test/queryWrapper'
import TrainingDashboard from './TrainingDashboard'

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="recharts-responsive">{children}</div>
  ),
  AreaChart: ({ children }: { children: React.ReactNode }) => (
    <svg aria-hidden="true" data-testid="recharts-area-chart">
      {children}
    </svg>
  ),
  Area: ({ dataKey, strokeDasharray }: { dataKey: string; strokeDasharray?: string }) => (
    <g data-testid={`area-${dataKey}`} data-dasharray={strokeDasharray ?? ''} />
  ),
  CartesianGrid: () => null,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null,
}))

afterEach(cleanup)

describe('TrainingDashboard accessibility', () => {
  it('wraps all three Recharts AreaCharts in AccessibleChart, uses Progress bars, and renders StepList', () => {
    setLocale('en')
    const status = {
      active: true,
      run: {
        run_id: 'run-1',
        state: 'running',
        started_at: '2026-12-27T08:00:00Z',
        summary: {
          steps: 50,
          total_steps: 100,
          train_loss: 0.35,
          eval_loss: 0.42,
          eval_token_acc: 0.912,
        },
        prepare_job: {
          state: 'running',
          phase: 'download',
          progress: { percent: 62.5, done: 625000, total: 1000000, bytes_per_s: 50000 },
        },
      },
      metrics: [{ t: 1000, loss: 0.35, eval_loss: 0.42 }],
      gpu: [{ name: 'RTX 4090' }],
    } as unknown as TrainingStatus

    const autoJob = {
      job_id: 'job-1',
      run_id: 'run-1',
      state: 'running',
      phase: 'train',
      created_at: '2026-12-27T08:00:00Z',
      updated_at: '2026-12-27T08:05:00Z',
    } as unknown as AutoTrainingJob

    render(
      <TestQueryProvider>
        <TrainingDashboard
          projectId={1}
          status={status}
          autoJob={autoJob}
          metricsData={[
            { i: 10, loss: 0.85, evalLoss: 0.91 },
            { i: 50, loss: 0.35, evalLoss: 0.42 },
          ]}
          gpuHistory={[
            { i: 1, util: 70, mem: 60 },
            { i: 2, util: 92, mem: 78 },
          ]}
          prepareHistory={[
            { i: 1, percent: 20 },
            { i: 2, percent: 62.5 },
          ]}
          runs={[]}
          remote={false}
        />
      </TestQueryProvider>,
    )

    // All three Recharts AreaCharts expose role="img", aria-label, summary, legend, and data table
    const charts = screen.getAllByRole('img')
    expect(charts).toHaveLength(3)
    for (const chart of charts) {
      expect(chart).toHaveAttribute('aria-label')
      expect(chart).toHaveAttribute('aria-describedby')
    }
    expect(screen.getAllByText('Data table')).toHaveLength(3)
    // GPU chart memory series has distinct dashed stroke pattern
    expect(screen.getByTestId('area-mem')).toHaveAttribute('data-dasharray', '4 3')

    // Phase stepper is an ordered list with aria-current="step" and sr-only status labels
    const stepList = screen.getByRole('list', { name: 'Training phases' })
    expect(stepList.tagName).toBe('OL')
    const steps = within(stepList).getAllByRole('listitem')
    const currentSteps = steps.filter((el) => el.getAttribute('aria-current') === 'step')
    expect(currentSteps).toHaveLength(1)
    expect(currentSteps[0]).toHaveTextContent('in progress')

    // Download and token accuracy progress bars use Progress with valid ARIA attributes
    const progressBars = screen.getAllByRole('progressbar')
    const downloadBar = progressBars.find((el) => el.getAttribute('aria-valuetext') === '62.5%')
    expect(downloadBar).toBeDefined()
    expect(downloadBar).toHaveAttribute('aria-valuemin', '0')
    expect(downloadBar).toHaveAttribute('aria-valuemax', '100')
    expect(downloadBar).toHaveAttribute('aria-valuenow', '63')

    const tokenBar = progressBars.find((el) => el.getAttribute('aria-valuetext') === '91.2%')
    expect(tokenBar).toBeDefined()
    expect(tokenBar).toHaveAttribute('aria-valuemin', '0')
    expect(tokenBar).toHaveAttribute('aria-valuemax', '100')
    expect(tokenBar).toHaveAttribute('aria-valuenow', '91')
  })
})
