import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ChecklistItem } from './Checklist'

afterEach(cleanup)

describe('ChecklistItem', () => {
  it('renders waiting rows at full opacity using --color-ink-3 instead of opacity-60', () => {
    render(
      <ol>
        <ChecklistItem n={2} title="Download weights" state="waiting" stateLabel="Waiting">
          Starts after runtime check
        </ChecklistItem>
      </ol>,
    )

    const item = screen.getByRole('listitem')
    expect(item.className).not.toContain('opacity-60')

    const title = screen.getByText('Download weights')
    expect(title.className).toContain('text-[color:var(--color-ink-3)]')

    const body = screen.getByText('Starts after runtime check')
    expect(body.className).toContain('text-[color:var(--color-ink-3)]')
  })
})
