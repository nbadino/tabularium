// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { BlockComment, BlockTag } from '../../lib/types'
import BlockComments from './BlockComments'
import TaggedTextEditor from './TaggedTextEditor'

afterEach(() => cleanup())

describe('TaggedTextEditor', () => {
  it('renders highlight marks and tag chips for standoff spans', () => {
    const tags: BlockTag[] = [
      {
        id: 1,
        block_id: 42,
        tag_type: 'abbreviation',
        start_offset: 5,
        end_offset: 8,
        attrs: { expansion: 'Domini' },
        author: 'local',
        created_at: '2026-01-01T00:00:00Z',
      },
    ]

    const { container } = render(
      <TaggedTextEditor
        value="Anno Dni 1642"
        tags={tags}
        onChange={() => {}}
        ariaLabel="Transcription"
      />,
    )

    const mark = container.querySelector('mark[data-tag-type="abbreviation"]')
    expect(mark).toBeInTheDocument()
    expect(mark).toHaveTextContent('Dni')
    expect(screen.getByText(/Domini/)).toBeInTheDocument()
  })

  it('opens the tagging popover on text selection and submits a new tag', async () => {
    const user = userEvent.setup()
    const onCreateTag = vi.fn().mockResolvedValue({})

    render(
      <TaggedTextEditor
        value="Anno Dni 1642"
        tags={[]}
        onChange={() => {}}
        ariaLabel="Transcription"
        onCreateTag={onCreateTag}
      />,
    )

    const textarea = screen.getByRole('textbox', { name: 'Transcription' }) as HTMLTextAreaElement
    textarea.setSelectionRange(5, 8)
    fireEvent.select(textarea)

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toBeInTheDocument()

    const attrInput = screen.getByRole('textbox', { name: /Scioglimento|Expansion/i })
    await user.type(attrInput, 'Domini')
    await user.click(screen.getByRole('button', { name: /Applica|Apply/i }))

    await waitFor(() => {
      expect(onCreateTag).toHaveBeenCalledWith({
        tag_type: 'abbreviation',
        start_offset: 5,
        end_offset: 8,
        attrs: { expansion: 'Domini' },
      })
    })
  })
})

describe('BlockComments', () => {
  it('renders comments, toggles resolved state, and posts a new comment', async () => {
    const user = userEvent.setup()
    const onCreateComment = vi.fn().mockResolvedValue({})
    const onToggleResolved = vi.fn().mockResolvedValue({})
    const comments: BlockComment[] = [
      {
        id: 7,
        block_id: 42,
        author: 'local',
        body: 'Verify year digit',
        resolved: false,
        created_at: '2026-01-01T12:00:00Z',
      },
    ]

    render(
      <BlockComments
        comments={comments}
        open={true}
        onToggleOpen={() => {}}
        onCreateComment={onCreateComment}
        onToggleResolved={onToggleResolved}
      />,
    )

    expect(screen.getByText('Verify year digit')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Risolvi|Resolve/i }))
    await waitFor(() => {
      expect(onToggleResolved).toHaveBeenCalledWith(7, true)
    })

    const input = screen.getByRole('textbox')
    await user.type(input, 'Confirmed from ledger')
    await user.click(screen.getByRole('button', { name: /Pubblica|Post/i }))

    await waitFor(() => {
      expect(onCreateComment).toHaveBeenCalledWith('Confirmed from ledger')
    })
  })
})
