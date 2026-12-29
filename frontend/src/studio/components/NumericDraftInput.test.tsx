// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import NumericDraftInput from './NumericDraftInput'

afterEach(cleanup)

describe('NumericDraftInput', () => {
  it('buffers draft keystrokes without committing until Enter or blur', () => {
    const onCommit = vi.fn()
    render(<NumericDraftInput value={120} onCommit={onCommit} aria-label="Width" />)

    const input = screen.getByRole('spinbutton', { name: 'Width' })
    expect(input).toHaveValue(120)

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    expect(input).toHaveValue(null)
    expect(onCommit).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '24' } })
    expect(input).toHaveValue(24)
    expect(onCommit).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '240' } })
    expect(input).toHaveValue(240)
    expect(onCommit).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(240)

    // Subsequent blur after Enter must not double-commit.
    fireEvent.blur(input)
    expect(onCommit).toHaveBeenCalledTimes(1)
  })

  it('commits a valid finite number on blur and ignores unchanged values', () => {
    const onCommit = vi.fn()
    render(<NumericDraftInput value={50} onCommit={onCommit} aria-label="X" />)

    const input = screen.getByRole('spinbutton', { name: 'X' })
    fireEvent.focus(input)
    fireEvent.blur(input)
    expect(onCommit).not.toHaveBeenCalled()

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '80' } })
    fireEvent.blur(input)
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(80)
  })

  it('reverts to the committed value without calling onCommit when blurring or pressing Enter on empty draft', () => {
    const onCommit = vi.fn()
    render(<NumericDraftInput value={42} onCommit={onCommit} aria-label="Y" />)

    const input = screen.getByRole('spinbutton', { name: 'Y' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(onCommit).not.toHaveBeenCalled()
    expect(input).toHaveValue(42)

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCommit).not.toHaveBeenCalled()
    expect(input).toHaveValue(42)
  })

  it('reverts to the committed value and blurs without calling onCommit on Escape', () => {
    const onCommit = vi.fn()
    render(<NumericDraftInput value={75} onCommit={onCommit} aria-label="Height" />)

    const input = screen.getByRole('spinbutton', { name: 'Height' })
    input.focus()
    expect(document.activeElement).toBe(input)

    fireEvent.change(input, { target: { value: '999' } })
    expect(input).toHaveValue(999)

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onCommit).not.toHaveBeenCalled()
    expect(input).toHaveValue(75)
    expect(document.activeElement).not.toBe(input)
  })

  it('resets any in-progress draft when external value or resetKey changes', () => {
    const onCommit = vi.fn()
    const { rerender } = render(
      <NumericDraftInput value={30} resetKey="b1" onCommit={onCommit} aria-label="X" />,
    )

    const input = screen.getByRole('spinbutton', { name: 'X' })
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '99' } })
    expect(input).toHaveValue(99)

    // Switching entity with the same numeric value still resets the draft.
    rerender(<NumericDraftInput value={30} resetKey="b2" onCommit={onCommit} aria-label="X" />)
    expect(input).toHaveValue(30)

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '12' } })
    expect(input).toHaveValue(12)

    // External value update (e.g. undo or nudge) discards draft.
    rerender(<NumericDraftInput value={45} resetKey="b2" onCommit={onCommit} aria-label="X" />)
    expect(input).toHaveValue(45)
    expect(onCommit).not.toHaveBeenCalled()
  })
})
