// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../../i18n'
import PointGeometryControls, { type GeometryPointItem } from './PointGeometryControls'

beforeEach(() => {
  setLocale('en')
})

afterEach(cleanup)

const POINTS: GeometryPointItem[] = [
  { id: 'corner-0', label: 'Top-left (TL)', x: 0.05, y: 0.05 },
  { id: 'corner-1', label: 'Top-right (TR)', x: 0.95, y: 0.05 },
]

describe('PointGeometryControls', () => {
  it('allows clearing a single-digit percentage without snapping back and commits on Enter or blur', () => {
    const onSetPoint = vi.fn()
    render(
      <PointGeometryControls
        points={POINTS}
        selectedId="corner-0"
        onSelectPoint={vi.fn()}
        onNudgePoint={vi.fn()}
        onSetPoint={onSetPoint}
      />,
    )

    const xInput = screen.getByRole('spinbutton', { name: 'X (%)' })
    expect(xInput).toHaveValue(5)

    // Clearing a single-digit value (simulating Backspace) stays empty and does not call onSetPoint.
    fireEvent.focus(xInput)
    fireEvent.change(xInput, { target: { value: '' } })
    expect(xInput).toHaveValue(null)
    expect(onSetPoint).not.toHaveBeenCalled()

    // Typing "12" buffers the draft until Enter commits 0.12.
    fireEvent.change(xInput, { target: { value: '12' } })
    expect(onSetPoint).not.toHaveBeenCalled()
    fireEvent.keyDown(xInput, { key: 'Enter' })
    expect(onSetPoint).toHaveBeenCalledTimes(1)
    expect(onSetPoint).toHaveBeenLastCalledWith('corner-0', [0.12, 0.05])

    // Blur commits Y percentage.
    const yInput = screen.getByRole('spinbutton', { name: 'Y (%)' })
    fireEvent.focus(yInput)
    fireEvent.change(yInput, { target: { value: '18' } })
    expect(onSetPoint).toHaveBeenCalledTimes(1)
    fireEvent.blur(yInput)
    expect(onSetPoint).toHaveBeenCalledTimes(2)
    expect(onSetPoint).toHaveBeenLastCalledWith('corner-0', [0.05, 0.18])
  })

  it('restores the previous percentage on Escape or empty blur without calling onSetPoint', () => {
    const onSetPoint = vi.fn()
    render(
      <PointGeometryControls
        points={POINTS}
        selectedId="corner-0"
        onSelectPoint={vi.fn()}
        onNudgePoint={vi.fn()}
        onSetPoint={onSetPoint}
      />,
    )

    const xInput = screen.getByRole('spinbutton', { name: 'X (%)' })
    xInput.focus()
    fireEvent.change(xInput, { target: { value: '44' } })
    fireEvent.keyDown(xInput, { key: 'Escape' })
    expect(xInput).toHaveValue(5)
    expect(document.activeElement).not.toBe(xInput)
    expect(onSetPoint).not.toHaveBeenCalled()

    const yInput = screen.getByRole('spinbutton', { name: 'Y (%)' })
    fireEvent.focus(yInput)
    fireEvent.change(yInput, { target: { value: '' } })
    fireEvent.blur(yInput)
    expect(yInput).toHaveValue(5)
    expect(onSetPoint).not.toHaveBeenCalled()
  })

  it('resets any in-progress draft when selectedId changes', () => {
    const onSetPoint = vi.fn()
    const { rerender } = render(
      <PointGeometryControls
        points={POINTS}
        selectedId="corner-0"
        onSelectPoint={vi.fn()}
        onNudgePoint={vi.fn()}
        onSetPoint={onSetPoint}
      />,
    )

    const yInput = screen.getByRole('spinbutton', { name: 'Y (%)' })
    fireEvent.focus(yInput)
    fireEvent.change(yInput, { target: { value: '88' } })
    expect(yInput).toHaveValue(88)

    // Switching to corner-1 (which also has yPct = 5) still discards the stale draft.
    rerender(
      <PointGeometryControls
        points={POINTS}
        selectedId="corner-1"
        onSelectPoint={vi.fn()}
        onNudgePoint={vi.fn()}
        onSetPoint={onSetPoint}
      />,
    )
    expect(yInput).toHaveValue(5)
    expect(onSetPoint).not.toHaveBeenCalled()
  })
})
