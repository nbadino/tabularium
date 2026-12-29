// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Modal } from '../../app/ui'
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

    const autoCenterSwitch = screen.getByRole('switch', { name: 'Centra blocco selezionato' })
    expect(autoCenterSwitch).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(autoCenterSwitch)
    expect(onChange).toHaveBeenCalledWith({ autoCenterSelection: false })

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
    expect(screen.queryByRole('switch', { name: 'Centra blocco selezionato' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Direzione del testo di trascrizione' })).toBeNull()
  })

  it('switches text direction via Auto / LTR / RTL controls and enables Reset when modified', () => {
    const onChange = vi.fn()
    const onReset = vi.fn()
    const { rerender } = render(
      <DisplayControlsPopover settings={DISPLAY_DEFAULTS} onChange={onChange} onReset={onReset} />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Visualizza' }))
    const autoBtn = screen.getByRole('button', { name: 'Auto' })
    const ltrBtn = screen.getByRole('button', { name: 'LTR' })
    const rtlBtn = screen.getByRole('button', { name: 'RTL' })

    expect(autoBtn).toHaveAttribute('aria-pressed', 'true')
    expect(ltrBtn).toHaveAttribute('aria-pressed', 'false')
    expect(rtlBtn).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(rtlBtn)
    expect(onChange).toHaveBeenCalledWith({ textDirection: 'rtl' })

    fireEvent.click(ltrBtn)
    expect(onChange).toHaveBeenCalledWith({ textDirection: 'ltr' })

    rerender(
      <DisplayControlsPopover
        settings={{ ...DISPLAY_DEFAULTS, textDirection: 'rtl' }}
        onChange={onChange}
        onReset={onReset}
      />,
    )

    expect(screen.getByTestId('display-active-dot')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'RTL' })).toHaveAttribute('aria-pressed', 'true')
    const resetBtn = screen.getByRole('button', { name: 'Ripristina' })
    expect(resetBtn).not.toBeDisabled()
    fireEvent.click(resetBtn)
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('moves focus to the first enabled control on open and restores trigger focus on Escape without inerting background', () => {
    const { container } = render(
      <>
        <DisplayControlsPopover settings={DISPLAY_DEFAULTS} onChange={vi.fn()} onReset={vi.fn()} />
        <button type="button">Altro controllo</button>
      </>,
    )

    const trigger = screen.getByRole('button', { name: 'Visualizza' })
    trigger.focus()
    fireEvent.click(trigger)

    expect(container).not.toHaveAttribute('inert')
    // Reset is disabled when unmodified, so Brightness slider is the first enabled control.
    expect(screen.getByLabelText('Luminosità')).toHaveFocus()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('closes on outside click without stealing focus back to the Display button', () => {
    render(
      <>
        <DisplayControlsPopover
          settings={{ ...DISPLAY_DEFAULTS, brightness: 120 }}
          onChange={vi.fn()}
          onReset={vi.fn()}
        />
        <button type="button">Altro controllo</button>
      </>,
    )

    const trigger = screen.getByRole('button', { name: 'Visualizza' })
    trigger.focus()
    fireEvent.click(trigger)

    // When modified, Reset is enabled and receives initial focus.
    expect(screen.getByRole('button', { name: 'Ripristina' })).toHaveFocus()

    const outside = screen.getByRole('button', { name: 'Altro controllo' })
    fireEvent.pointerDown(outside, { button: 0 })
    fireEvent.pointerUp(outside, { button: 0 })
    fireEvent.click(outside)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger).not.toHaveFocus()
  })

  it('defers Escape to a stacked Modal opened above the popover', () => {
    const onModalClose = vi.fn()
    const { rerender } = render(
      <DisplayControlsPopover settings={DISPLAY_DEFAULTS} onChange={vi.fn()} onReset={vi.fn()} />,
    )

    const trigger = screen.getByRole('button', { name: 'Visualizza' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: 'Visualizzazione' })).toBeInTheDocument()

    rerender(
      <>
        <DisplayControlsPopover settings={DISPLAY_DEFAULTS} onChange={vi.fn()} onReset={vi.fn()} />
        <Modal title="Sopra" onClose={onModalClose}>
          <button type="button">OK</button>
        </Modal>
      </>,
    )

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onModalClose).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: 'Visualizzazione' })).toBeInTheDocument()
  })
})
