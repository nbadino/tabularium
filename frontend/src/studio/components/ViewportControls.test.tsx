// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import ViewportControls from './ViewportControls'

afterEach(cleanup)

describe('ViewportControls', () => {
  it('exposes accessible zoom, fit, 100%, and directional pan buttons in floating mode', () => {
    const onZoomOut = vi.fn()
    const onZoomIn = vi.fn()
    const onFit = vi.fn()
    const onZoomTo100 = vi.fn()
    const onPan = vi.fn()

    render(
      <ViewportControls
        variant="floating"
        scale={0.75}
        panStep={50}
        onZoomOut={onZoomOut}
        onZoomIn={onZoomIn}
        onFit={onFit}
        onZoomTo100={onZoomTo100}
        onPan={onPan}
      />,
    )

    fireEvent.click(
      screen.getByRole('button', { name: /Zoom out|Riduci lo zoom|Réduire le zoom/i }),
    )
    expect(onZoomOut).toHaveBeenCalledTimes(1)

    fireEvent.click(
      screen.getByRole('button', { name: /Zoom in|Aumenta lo zoom|Augmenter le zoom/i }),
    )
    expect(onZoomIn).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /75%/i }))
    expect(onFit).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '100%' }))
    expect(onZoomTo100).toHaveBeenCalledTimes(1)

    fireEvent.click(
      screen.getByRole('button', {
        name: /Pan left|Sposta vista a sinistra|Déplacer la vue à gauche/i,
      }),
    )
    expect(onPan).toHaveBeenLastCalledWith(50, 0)

    fireEvent.click(
      screen.getByRole('button', {
        name: /Pan right|Sposta vista a destra|Déplacer la vue à droite/i,
      }),
    )
    expect(onPan).toHaveBeenLastCalledWith(-50, 0)

    fireEvent.click(
      screen.getByRole('button', {
        name: /Pan up|Sposta vista in alto|Déplacer la vue vers le haut/i,
      }),
    )
    expect(onPan).toHaveBeenLastCalledWith(0, 50)

    fireEvent.click(
      screen.getByRole('button', {
        name: /Pan down|Sposta vista in basso|Déplacer la vue vers le bas/i,
      }),
    )
    expect(onPan).toHaveBeenLastCalledWith(0, -50)
  })

  it('renders an optional Focus block button and respects canFocusSelected', () => {
    const onFocusSelected = vi.fn()
    const { rerender } = render(
      <ViewportControls
        variant="floating"
        scale={1}
        onZoomOut={vi.fn()}
        onZoomIn={vi.fn()}
        onFit={vi.fn()}
        onFocusSelected={onFocusSelected}
        canFocusSelected={false}
        onPan={vi.fn()}
      />,
    )

    const focusBtn = screen.getByRole('button', {
      name: /Focus block|Centra blocco|Centrer le bloc/i,
    })
    expect(focusBtn).toBeDisabled()
    fireEvent.click(focusBtn)
    expect(onFocusSelected).not.toHaveBeenCalled()

    rerender(
      <ViewportControls
        variant="floating"
        scale={1}
        onZoomOut={vi.fn()}
        onZoomIn={vi.fn()}
        onFit={vi.fn()}
        onFocusSelected={onFocusSelected}
        canFocusSelected={true}
        onPan={vi.fn()}
      />,
    )

    expect(focusBtn).not.toBeDisabled()
    fireEvent.click(focusBtn)
    expect(onFocusSelected).toHaveBeenCalledTimes(1)
  })
})
