// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useFlipList, useHeightTransition } from './motion'

afterEach(cleanup)

function HeightHarness({ shape, text }: { shape: boolean; text: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useHeightTransition(ref, shape)
  return (
    <div ref={ref} data-testid="height-box">
      {text}
    </div>
  )
}

function FlipHarness({ ids, tick }: { ids: string[]; tick: number }) {
  const ref = useRef<HTMLUListElement>(null)
  useFlipList(ref, ids.join('\0'))
  return (
    <ul ref={ref} data-tick={tick}>
      {ids.map((id) => (
        <li key={id} data-block={id}>
          {id}
        </li>
      ))}
    </ul>
  )
}

it('useHeightTransition skips DOM height reads when shape is unchanged and animates when shape changes', () => {
  let currentHeight = 120
  const animateMock = vi.fn(() => ({ onfinish: null, oncancel: null }))
  const rectSpy = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(() => ({
      width: 200,
      height: currentHeight,
      top: 0,
      left: 0,
      bottom: currentHeight,
      right: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }))

  const { rerender, getByTestId } = render(<HeightHarness shape={false} text="a" />)
  const el = getByTestId('height-box')
  el.animate = animateMock as unknown as typeof el.animate

  // Initial mount measures once; typing updates with the same shape must not read layout again.
  const readsAfterMount = rectSpy.mock.calls.length
  rerender(<HeightHarness shape={false} text="ab" />)
  rerender(<HeightHarness shape={false} text="abc" />)
  expect(rectSpy.mock.calls.length).toBe(readsAfterMount)
  expect(animateMock).not.toHaveBeenCalled()

  // Changing shape (collapse) measures and animates from previous height to new height.
  currentHeight = 36
  rerender(<HeightHarness shape={true} text="abc" />)
  expect(rectSpy.mock.calls.length).toBe(readsAfterMount + 1)
  expect(animateMock).toHaveBeenCalledTimes(1)
  expect(animateMock).toHaveBeenCalledWith(
    [{ height: '120px' }, { height: '36px' }],
    expect.objectContaining({ duration: 260 }),
  )

  rectSpy.mockRestore()
})

it('useFlipList skips offsetTop reads when orderKey is unchanged and animates when order changes', () => {
  const offsets: Record<string, number> = { a: 0, b: 100 }
  let offsetReads = 0
  const origOffsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get() {
      offsetReads += 1
      const id = (this as HTMLElement).dataset.block ?? ''
      return offsets[id] ?? 0
    },
  })

  try {
    const { rerender, container } = render(<FlipHarness ids={['a', 'b']} tick={0} />)
    const rowA = container.querySelector<HTMLElement>('[data-block="a"]')!
    const rowB = container.querySelector<HTMLElement>('[data-block="b"]')!
    const animateA = vi.fn()
    const animateB = vi.fn()
    rowA.animate = animateA as unknown as typeof rowA.animate
    rowB.animate = animateB as unknown as typeof rowB.animate

    const readsAfterMount = offsetReads
    rerender(<FlipHarness ids={['a', 'b']} tick={1} />)
    rerender(<FlipHarness ids={['a', 'b']} tick={2} />)
    expect(offsetReads).toBe(readsAfterMount)
    expect(animateA).not.toHaveBeenCalled()
    expect(animateB).not.toHaveBeenCalled()

    // Reordering updates orderKey, reads offsetTop, and animates moved rows.
    offsets.a = 100
    offsets.b = 0
    rerender(<FlipHarness ids={['b', 'a']} tick={3} />)
    expect(offsetReads).toBeGreaterThan(readsAfterMount)
    expect(animateA).toHaveBeenCalledTimes(1)
    expect(animateB).toHaveBeenCalledTimes(1)
  } finally {
    if (origOffsetTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', origOffsetTop)
  }
})
