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

  it('exposes a labeled tag group and accessible popover delete button', async () => {
    const user = userEvent.setup()
    const onDeleteTag = vi.fn().mockResolvedValue(undefined)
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

    render(
      <TaggedTextEditor
        value="Anno Dni 1642"
        tags={tags}
        onChange={() => {}}
        ariaLabel="Transcription"
        onUpdateTag={vi.fn().mockResolvedValue({})}
        onDeleteTag={onDeleteTag}
      />,
    )

    const tagGroup = screen.getByRole('group', {
      name: /block tags|tag applicati al blocco|tags appliqués au bloc/i,
    })
    expect(tagGroup).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Dni/i }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toBeInTheDocument()

    const deleteButton = screen.getByRole('button', {
      name: /^(remove tag|rimuovi tag|supprimer le tag)$/i,
    })
    expect(deleteButton).toHaveAttribute('title')
    expect(deleteButton.querySelector('[aria-hidden="true"]')).toHaveTextContent('×')

    await user.click(deleteButton)
    await waitFor(() => {
      expect(onDeleteTag).toHaveBeenCalledWith(1)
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
