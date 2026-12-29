// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import StudioToolbar, { type StudioToolbarProps } from './StudioToolbar'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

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

  it('stops data-fit at 5 levels when toolbar controls wrap onto multiple rows', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(document.body)
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute('role') === 'toolbar' ? 0 : 36
    })

    const { container } = render(<StudioToolbar {...baseProps} />)
    const bar = container.querySelector('.studio-bar')

    expect(bar).toHaveAttribute('data-fit', '1 2 3 4 5')
  })

  it('renders New block and shows Finish polygon only when polygon tool has >= 3 draft vertices', () => {
    const onNewBlock = vi.fn()
    const onFinishPolygon = vi.fn()
    const { rerender } = render(
      <StudioToolbar
        {...baseProps}
        tool="select"
        onNewBlock={onNewBlock}
        canFinishPolygon={false}
        onFinishPolygon={onFinishPolygon}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /New block|Nuovo blocco|Nouveau bloc/i }))
    expect(onNewBlock).toHaveBeenCalledTimes(1)
    expect(
      screen.queryByRole('button', {
        name: /Finish polygon|Chiudi poligono|Fermer le polygone/i,
      }),
    ).toBeNull()

    rerender(
      <StudioToolbar
        {...baseProps}
        tool="polygon"
        onNewBlock={onNewBlock}
        canFinishPolygon={true}
        onFinishPolygon={onFinishPolygon}
      />,
    )
    fireEvent.click(
      screen.getByRole('button', {
        name: /Finish polygon|Chiudi poligono|Fermer le polygone/i,
      }),
    )
    expect(onFinishPolygon).toHaveBeenCalledTimes(1)
  })
})
