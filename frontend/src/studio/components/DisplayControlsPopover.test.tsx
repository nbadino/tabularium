// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { DISPLAY_DEFAULTS } from '../useDisplaySettings'
import DisplayControlsPopover from './DisplayControlsPopover'

afterEach(cleanup)

describe('DisplayControlsPopover', () => {
  it('opens on click, updates controls, shows active marker when modified, and closes on Escape', () => {
    const onChange = vi.fn()
    const onReset = vi.fn()
    const { rerender } = render(
      <DisplayControlsPopover settings={DISPLAY_DEFAULTS} onChange={onChange} onReset={onReset} />,
    )

    const trigger = screen.getByRole('button', { name: 'Visualizza' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('display-active-dot')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('dialog', { name: 'Visualizzazione' })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Luminosità'), { target: { value: '130' } })
    expect(onChange).toHaveBeenCalledWith({ brightness: 130 })

    fireEvent.click(screen.getByRole('switch', { name: 'Inverti colori' }))
    expect(onChange).toHaveBeenCalledWith({ invert: true })

    fireEvent.click(screen.getByRole('switch', { name: 'Riquadri blocchi' }))
    expect(onChange).toHaveBeenCalledWith({ showOverlays: false })

    fireEvent.change(screen.getByLabelText('Opacità riquadri'), { target: { value: '60' } })
    expect(onChange).toHaveBeenCalledWith({ overlayOpacity: 60 })

    rerender(
      <DisplayControlsPopover
        settings={{ ...DISPLAY_DEFAULTS, brightness: 130 }}
        onChange={onChange}
        onReset={onReset}
      />,
    )
    expect(screen.getByTestId('display-active-dot')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Ripristina' }))
    expect(onReset).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('hides overlay controls when showOverlayControls is false', () => {
    render(
      <DisplayControlsPopover
        settings={DISPLAY_DEFAULTS}
        onChange={vi.fn()}
        onReset={vi.fn()}
        showOverlayControls={false}
        compact
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Visualizza' }))
    expect(screen.getByLabelText('Luminosità')).toBeInTheDocument()
    expect(screen.getByLabelText('Contrasto')).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Riquadri blocchi' })).toBeNull()
  })
})
