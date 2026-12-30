// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import type { RiskControlStatus } from '../lib/types'
import { TestQueryProvider } from '../test/queryWrapper'
import RiskControlBanner from './RiskControlBanner'

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  setLocale('it')
})

function renderBanner(canEdit: boolean) {
  return render(
    <TestQueryProvider>
      <MemoryRouter>
        <RiskControlBanner projectId={7} canEdit={canEdit} />
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

const uncalibratedNoAudits: RiskControlStatus = {
  calibrated: false,
  certified: false,
  reason: 'not_calibrated',
  calibration: null,
  closed_audits: [],
  tier_counts: { certified_low: 0, medium: 0, high: 0, uncalibrated: 10 },
  population_pages: 10,
  low_risk_pages: 0,
  has_logprobs: false,
  citable_sentence: null,
}

const certifiedStatus: RiskControlStatus = {
  calibrated: true,
  certified: true,
  reason: null,
  calibration: {
    id: 1,
    project_id: 7,
    audit_id: 3,
    alpha: 0.02,
    delta: 0.05,
    certified: true,
    threshold: 0.25,
    calibration_cells: 240,
    low_risk_pages: 6,
    population_pages: 10,
    strata: {
      Tons: {
        alpha: 0.02,
        delta: 0.05,
        certified: true,
        threshold: 0.25,
        selected_n: 240,
        selected_k: 0,
        empirical_risk: 0,
        upper_bound: 0.012,
        p_value: 0.007,
        reason: null,
        grid: [],
      },
    },
    summary: {
      audit_id: 3,
      series_key: 's1',
      alpha: 0.02,
      delta: 0.05,
      certified: true,
      threshold: 0.25,
      calibration_cells: 240,
      low_risk_pages: 6,
      population_pages: 10,
      empty_stratum: {
        alpha: 0.02,
        delta: 0.05,
        certified: false,
        threshold: null,
        selected_n: 0,
        selected_k: 0,
        empirical_risk: null,
        upper_bound: null,
        p_value: null,
        reason: 'no_threshold_certified',
        grid: [
          {
            threshold: 0.95,
            n: 12,
            k: 2,
            empirical_risk: 0.16,
            upper_bound: 0.45,
            p_value: 0.9,
            rejected: false,
          },
        ],
      },
      citable_sentence:
        'Selective risk control (Learn-Then-Test, Clopper-Pearson exact binomial bounds, Holm-Bonferroni step-down) places 6 of the 10 pages of the audited series that were awaiting review when the audit was drawn (60.0%) below risk threshold 0.25; at that time at most 2.0% of the legible, non-empty table cells on them were wrong (95% confidence, 240 audited cells).',
    },
    created_by: 1,
    created_at: '2026-01-01T00:00:00Z',
  },
  closed_audits: [
    {
      id: 3,
      series_key: 's1',
      closed_at: '2026-01-01T00:00:00Z',
      size: 240,
      population: 1000,
      scope: {},
    },
    {
      id: 4,
      series_key: 's2',
      closed_at: '2026-01-02T00:00:00Z',
      size: 300,
      population: 1200,
      scope: {},
    },
  ],
  tier_counts: { certified_low: 6, medium: 2, high: 2, uncalibrated: 0 },
  population_pages: 10,
  low_risk_pages: 6,
  has_logprobs: false,
  citable_sentence:
    'Selective risk control (Learn-Then-Test, Clopper-Pearson exact binomial bounds, Holm-Bonferroni step-down) places 6 of the 10 pages of the audited series that were awaiting review when the audit was drawn (60.0%) below risk threshold 0.25; at that time at most 2.0% of the legible, non-empty table cells on them were wrong (95% confidence, 240 audited cells).',
}

describe('RiskControlBanner', () => {
  it('renders explicit uncalibrated state without middots when no closed audits exist', async () => {
    setLocale('en')
    vi.mocked(apiGet).mockResolvedValueOnce(uncalibratedNoAudits)
    const { container } = renderBanner(true)

    expect(await screen.findByText('Not calibrated')).toBeInTheDocument()
    expect(screen.getByText(/Close a blind quality audit/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Tables' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Calibrate' })).not.toBeInTheDocument()
    expect(container.textContent).not.toContain('·')
  })

  it('calibrates and displays certified summary, citation, and collapsible booktabs stratum table', async () => {
    setLocale('en')
    vi.mocked(apiGet).mockResolvedValueOnce({
      ...uncalibratedNoAudits,
      closed_audits: certifiedStatus.closed_audits,
    })
    vi.mocked(apiPost).mockResolvedValueOnce(certifiedStatus)
    const { container } = renderBanner(true)

    expect(await screen.findByRole('button', { name: 'Calibrate' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Target error bound'), { target: { value: '0.01' } })
    fireEvent.change(screen.getByLabelText('Confidence'), { target: { value: '0.01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Calibrate' }))

    await waitFor(() =>
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith('/projects/7/risk-control/calibrate', {
        alpha: 0.01,
        delta: 0.01,
        audit_id: 3,
      }),
    )
    expect(
      await screen.findByText(
        /Certified low risk: 6 of the 10 pages of the series .* error bound 2%, 95% confidence/,
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy citation' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Stratum breakdown' }))
    expect(await screen.findByText('Tons')).toBeInTheDocument()
    expect(screen.getByText('Empty cells (isolated)')).toBeInTheDocument()
    expect(container.textContent).not.toContain('·')
  })

  it('explains why a certificate is missing when no threshold holds in every stratum', async () => {
    setLocale('en')
    vi.mocked(apiGet).mockResolvedValueOnce({
      ...certifiedStatus,
      certified: false,
      reason: 'no_common_threshold',
      citable_sentence: null,
    })
    renderBanner(true)
    expect(
      await screen.findByText(/No single threshold holds in every stratum/),
    ).toBeInTheDocument()
  })

  it('hides calibration controls for read-only viewers', async () => {
    setLocale('en')
    vi.mocked(apiGet).mockResolvedValueOnce(certifiedStatus)
    renderBanner(false)

    expect(
      await screen.findByText(
        /Certified low risk: 6 of the 10 pages of the series .* error bound 2%, 95% confidence/,
      ),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Calibrate' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Target error bound')).not.toBeInTheDocument()
  })
})
