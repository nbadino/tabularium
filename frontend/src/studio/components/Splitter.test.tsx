// @vitest-environment jsdom
/**
 * The splitter makes the studio's three columns adaptable. Contract: dragging and arrows govern
 * the width of the adjacent panel, the double click returns to the resting measure, the values
 * stay in the range.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import Splitter from './Splitter'

afterEach(cleanup)

beforeAll(() => {
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = () => {}
    Element.prototype.releasePointerCapture = () => {}
  }
})

function renderSplitter(onChange = vi.fn(), onReset = vi.fn(), side: 'left' | 'right' = 'left') {
  render(
    <Splitter
      value={240}
      min={176}
      max={420}
      side={side}
      label="Colonna pagine"
      onChange={onChange}
      onReset={onReset}
    />,
  )
  return screen.getByRole('separator', { name: 'Colonna pagine' })
}

describe('Splitter', () => {
  it('dragging right widens the panel on the left of the handle', () => {
    const onChange = vi.fn()
    const handle = renderSplitter(onChange, vi.fn(), 'left')
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(handle, { clientX: 140 })
    expect(onChange).toHaveBeenLastCalledWith(280)
    fireEvent.pointerUp(handle, { pointerId: 1 })
  })

  it('dragging right narrows the panel on the right of the handle', () => {
    const onChange = vi.fn()
    const handle = renderSplitter(onChange, vi.fn(), 'right')
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(handle, { clientX: 60 })
    expect(onChange).toHaveBeenLastCalledWith(280)
    fireEvent.pointerUp(handle, { pointerId: 1 })
  })

  it('the value stays in the allowed range', () => {
    const onChange = vi.fn()
    const handle = renderSplitter(onChange)
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(handle, { clientX: 1000 })
    expect(onChange).toHaveBeenLastCalledWith(420)
    fireEvent.pointerMove(handle, { clientX: -1000 })
    expect(onChange).toHaveBeenLastCalledWith(176)
    fireEvent.pointerUp(handle, { pointerId: 1 })
  })

  it('the keyboard arrows move the width in fixed steps', () => {
    const onChange = vi.fn()
    const handle = renderSplitter(onChange)
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith(256)
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith(224)
  })

  it('the double click goes back to the resting width', () => {
    const onReset = vi.fn()
    const handle = renderSplitter(vi.fn(), onReset)
    fireEvent.doubleClick(handle)
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('dragging with the right button moves nothing', () => {
    const onChange = vi.fn()
    const handle = renderSplitter(onChange)
    fireEvent.pointerDown(handle, { button: 2, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(handle, { clientX: 200 })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('Enter and 0 reset the splitter from the keyboard', () => {
    const onReset = vi.fn()
    const handle = renderSplitter(vi.fn(), onReset)
    fireEvent.keyDown(handle, { key: 'Enter' })
    fireEvent.keyDown(handle, { key: '0' })
    expect(onReset).toHaveBeenCalledTimes(2)
  })

  it('Home and End jump to the min and max bounds', () => {
    const onChange = vi.fn()
    const handle = renderSplitter(onChange)
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(onChange).toHaveBeenLastCalledWith(176)
    fireEvent.keyDown(handle, { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith(420)
  })

  it('Shift+arrows resize in coarse steps', () => {
    const onChange = vi.fn()
    const handle = renderSplitter(onChange)
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
    expect(onChange).toHaveBeenLastCalledWith(288)
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true })
    expect(onChange).toHaveBeenLastCalledWith(192)
  })

  it('single-pointer narrower, reset, and wider buttons work without dragging and are not nested in the separator', () => {
    const onChange = vi.fn()
    const onReset = vi.fn()
    const handle = renderSplitter(onChange, onReset)
    const toggle = screen.getByRole('button', { name: /Colonna pagine/i })
    expect(handle.contains(toggle)).toBe(false)
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    const narrower = screen.getByRole('button', { name: /narrower|riduci|réduire/i })
    const reset = screen.getByRole('button', { name: /reset|ripristina|réinitialiser/i })
    const wider = screen.getByRole('button', { name: /wider|aumenta|augmenter/i })

    expect(handle.contains(narrower)).toBe(false)
    expect(handle.contains(reset)).toBe(false)
    expect(handle.contains(wider)).toBe(false)

    fireEvent.click(narrower)
    expect(onChange).toHaveBeenLastCalledWith(224)
    fireEvent.click(wider)
    expect(onChange).toHaveBeenLastCalledWith(256)
    fireEvent.click(reset)
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('exposes a 24px wide separator grab box and 24x24px controls toggle', () => {
    const handle = renderSplitter()
    expect(handle).toHaveClass('w-6', 'min-w-[24px]')
    const toggle = screen.getByRole('button', { name: /Colonna pagine/i })
    expect(toggle).toHaveClass('h-6', 'w-6', 'min-h-[24px]', 'min-w-[24px]')
  })
})
