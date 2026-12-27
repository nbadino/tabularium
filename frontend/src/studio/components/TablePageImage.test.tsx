// @vitest-environment jsdom
/**
 * The scan next to the sheet is fitted once per image. The Studio re-renders by itself (session
 * polling) passing a new `imageSize` at every round: the annotator's zoom must not go back to
 * "fit".
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import TablePageImage from './TablePageImage'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 400,
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 400,
  })
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

it('keeps the zoom when the parent re-renders with an equal imageSize', () => {
  const view = (size: { w: number; h: number }) => (
    <TablePageImage src="/p.jpg" pageId={1} imageSize={size} />
  )
  const { rerender, container } = render(view({ w: 2000, h: 2000 }))
  const label = () => container.querySelector('.mono')?.textContent
  expect(label()).toBe('19%') // 400 / 2000 × 0,96
  fireEvent.click(screen.getAllByRole('button')[1]) // zoom in
  expect(label()).toBe('24%')
  rerender(view({ w: 2000, h: 2000 }))
  expect(label()).toBe('24%')
})

it('switches between the table crop and the full page from the scan header with visible labels', () => {
  const onModeChange = vi.fn()
  render(
    <TablePageImage
      src="/p.jpg"
      pageId={1}
      imageSize={{ w: 2000, h: 2000 }}
      mode="crop"
      onModeChange={onModeChange}
    />,
  )
  const cropBtn = screen.getByRole('button', { name: 'Tabella' })
  const pageBtn = screen.getByRole('button', { name: 'Pagina intera' })
  expect(cropBtn.textContent).toContain('Tabella')
  expect(pageBtn.textContent).toContain('Pagina intera')
  expect(cropBtn.getAttribute('aria-pressed')).toBe('true')
  expect(pageBtn.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(pageBtn)
  expect(onModeChange).toHaveBeenCalledWith('page')
})

it('pans with single-pointer directional buttons and keyboard shortcuts', () => {
  const { container } = render(
    <TablePageImage src="/p.jpg" pageId={1} imageSize={{ w: 2000, h: 2000 }} />,
  )
  const img = container.querySelector('img') as HTMLImageElement
  const initialTransform = img.style.transform

  const panRight = screen.getByRole('button', {
    name: /Pan right|Sposta vista a destra|Déplacer la vue à droite/i,
  })
  fireEvent.click(panRight)
  expect(img.style.transform).not.toBe(initialTransform)

  const status = screen.getByRole('status')
  expect(status.textContent?.length).toBeGreaterThan(0)

  const afterClickTransform = img.style.transform
  const focusableViewport = container.querySelector('[tabindex="0"]') as HTMLElement
  fireEvent.keyDown(focusableViewport, { key: 'ArrowDown', shiftKey: true })
  expect(img.style.transform).not.toBe(afterClickTransform)

  fireEvent.keyDown(focusableViewport, { key: 'Home' })
  expect(img.style.transform).toBe(initialTransform)
})

it('applies persistent brightness, contrast, and invert CSS filters to page and tile images', () => {
  const { container } = render(
    <TablePageImage src="/p.jpg" pageId={1} imageSize={{ w: 2000, h: 2000 }} />,
  )

  fireEvent.click(screen.getByRole('button', { name: 'Visualizza' }))
  fireEvent.change(screen.getByLabelText('Luminosità'), { target: { value: '125' } })
  fireEvent.change(screen.getByLabelText('Contrasto'), { target: { value: '140' } })
  fireEvent.click(screen.getByRole('switch', { name: 'Inverti colori' }))

  const imgs = Array.from(container.querySelectorAll('img'))
  expect(imgs.length).toBeGreaterThanOrEqual(2) // main scan + at least one tile
  for (const img of imgs) {
    expect(img.style.filter).toBe('brightness(125%) contrast(140%) invert(100%)')
  }

  fireEvent.click(screen.getByRole('button', { name: 'Ripristina' }))
  for (const img of imgs) {
    expect(img.style.filter).toBe('')
  }
})
