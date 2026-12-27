// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import StudioToolbar, { type StudioToolbarProps } from './StudioToolbar'

afterEach(cleanup)

const baseProps: StudioToolbarProps = {
  pageId: 1,
  tool: 'rect',
  onTool: vi.fn(),
  labels: [{ id: 1, name: 'text', color: '#111111' } as never],
  activeLabel: 'text',
  onActiveLabel: vi.fn(),
  peers: [],
  navBusy: false,
  prefillBusy: false,
  transformOpen: false,
  onTransform: vi.fn(),
  onPrefill: vi.fn(),
  onStopPrefill: vi.fn(),
  consensusOn: true,
  onConsensus: vi.fn(),
  showFlow: false,
  onShowFlow: vi.fn(),
  onNewLabel: vi.fn(),
  onSave: vi.fn(),
  canClear: false,
  onClear: vi.fn(),
}

describe('StudioToolbar', () => {
  it('applies .btn-active to the active canvas tool and Consensus toggle with zero crimson primary fills', () => {
    const { container } = render(<StudioToolbar {...baseProps} />)

    const rectBtn = screen.getByRole('button', { pressed: true, name: /Rettangolo|Rectangle/i })
    expect(rectBtn).toHaveClass('btn-active')
    expect(rectBtn).not.toHaveClass('btn-primary')
    expect(rectBtn.className).not.toContain('sig-plate')

    const consensusBtn = screen.getByRole('button', {
      pressed: true,
      name: /Confronto modelli|Compare models|Consensus/i,
    })
    expect(consensusBtn).toHaveClass('btn-active')
    expect(consensusBtn).not.toHaveClass('btn-primary')

    expect(container.querySelectorAll('.btn-primary')).toHaveLength(0)
  })
})
