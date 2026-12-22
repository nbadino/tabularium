// @vitest-environment jsdom
/**
 * The splitter makes the studio's three columns adaptable. Contract: dragging and arrows govern
 * the width of the adjacent panel, the double click returns to the resting measure, the values
 * stay in the range.
 */
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
})
