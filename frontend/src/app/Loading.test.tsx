// @vitest-environment jsdom
/**
 * "Loading": the movement is one more sign, not the only one. The sentence stays readable and the
 * state can still be announced by a screen reader.
 */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Loading, LoadingGrid, PageSkeleton, SkeletonLines } from './ui'

afterEach(() => cleanup())

describe('Loading', () => {
  it('says the sentence and carries the running thread', () => {
    render(<Loading label="Loading grid…" />)
    expect(screen.getByText('Loading grid…')).toBeTruthy()
    expect(screen.getByRole('status', { name: 'Loading grid…' })).toHaveClass('load-rail')
  })

  it('the skeleton has the shape of the grid and stays announced', () => {
    const { container } = render(<LoadingGrid label="Loading grid…" rows={3} />)
    expect(screen.getByRole('status', { name: 'Loading grid…' })).toBeTruthy()
    expect(container.querySelectorAll('.load-cell')).toHaveLength(12) // 3 rows × 4 columns
    // The columns start staggered: the veil crosses the row, it does not blink.
    const delays = [...container.querySelectorAll('.load-cell')].map((cell) =>
      (cell as HTMLElement).style.getPropertyValue('--load-delay'),
    )
    expect(delays.slice(0, 4)).toEqual(['0ms', '80ms', '160ms', '240ms'])
  })

  it('renders SkeletonLines and PageSkeleton as accessible status regions', () => {
    const { container, unmount } = render(<SkeletonLines label="Loading details…" lines={4} />)
    expect(screen.getByRole('status', { name: 'Loading details…' })).toBeInTheDocument()
    expect(container.querySelectorAll('.load-cell').length).toBe(4)
    unmount()

    render(<PageSkeleton label="Loading page…" />)
    expect(screen.getByRole('status', { name: 'Loading page…' })).toBeInTheDocument()
  })
})
