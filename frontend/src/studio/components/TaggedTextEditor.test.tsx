// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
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

  it('moves focus into the popover when opened from a tag chip and restores focus to chip on Escape or Apply, or textarea on Delete', async () => {
    const initialTag: BlockTag = {
      id: 1,
      block_id: 42,
      tag_type: 'abbreviation',
      start_offset: 5,
      end_offset: 8,
      attrs: { expansion: 'Domini' },
      author: 'local',
      created_at: '2026-01-01T00:00:00Z',
    }

    function Host() {
      const [tags, setTags] = useState<BlockTag[]>([initialTag])
      return (
        <TaggedTextEditor
          value="Anno Dni 1642"
          tags={tags}
          onChange={() => {}}
          ariaLabel="Transcription"
          onUpdateTag={async (id, patch) => {
            setTags((prev) =>
              prev.map((tg) => (tg.id === id ? { ...tg, ...patch, attrs: patch.attrs ?? {} } : tg)),
            )
          }}
          onDeleteTag={async (id) => {
            setTags((prev) => prev.filter((tg) => tg.id !== id))
          }}
        />
      )
    }

    render(<Host />)
    const chip = screen.getByRole('button', { name: /Dni/ })
    const textarea = screen.getByRole('textbox', { name: 'Transcription' })

    // Open via tag chip -> focus moves inside the popover.
    chip.focus()
    fireEvent.click(chip)
    const dialog = screen.getByRole('dialog')
    expect(dialog.contains(document.activeElement)).toBe(true)

    // Escape closes popover and restores focus to the triggering chip.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(chip).toHaveFocus()

    // Reopen via chip and Apply -> restores focus to the chip, in an effect after the close.
    chip.focus()
    fireEvent.click(chip)
    fireEvent.click(screen.getByRole('button', { name: /Applica|Apply/i }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(chip).toHaveFocus()
    })

    // Reopen via chip and Delete -> chip is removed, focus falls back to the textarea.
    chip.focus()
    fireEvent.click(chip)
    const popoverDialog = screen.getByRole('dialog')
    fireEvent.click(within(popoverDialog).getByRole('button', { name: /Rimuovi tag|Remove tag/i }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(textarea).toHaveFocus()
    })
  })

  it('does not steal focus during keyboard textarea selection and keeps focus in textarea on Escape', () => {
    render(
      <TaggedTextEditor
        value="Anno Dni 1642"
        tags={[]}
        onChange={() => {}}
        ariaLabel="Transcription"
        onCreateTag={vi.fn().mockResolvedValue({})}
      />,
    )

    const textarea = screen.getByRole('textbox', { name: 'Transcription' }) as HTMLTextAreaElement
    textarea.focus()
    textarea.setSelectionRange(5, 8)
    fireEvent.select(textarea)

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(textarea).toHaveFocus()

    // Pressing Escape (keydown + keyup) closes the popover and keeps focus in the textarea.
    fireEvent.keyDown(textarea, { key: 'Escape' })
    fireEvent.keyUp(textarea, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(textarea).toHaveFocus()
  })

  it('propagates dir to backdrop, textarea, and tag snippet spans and syncs RTL scrollLeft', () => {
    const arabicText = 'في بيان حسابات ولاية الشام الشريفة'
    const tags: BlockTag[] = [
      {
        id: 2,
        block_id: 42,
        tag_type: 'abbreviation',
        start_offset: 3,
        end_offset: 7,
        attrs: { expansion: 'بيان' },
        author: 'local',
        created_at: '2026-01-01T00:00:00Z',
      },
    ]

    const { container, rerender } = render(
      <TaggedTextEditor
        value={arabicText}
        tags={tags}
        dir="rtl"
        onChange={() => {}}
        ariaLabel="RTL Transcription"
      />,
    )

    const textarea = screen.getByRole('textbox', {
      name: 'RTL Transcription',
    }) as HTMLTextAreaElement
    const backdrop = container.querySelector('div[aria-hidden="true"]') as HTMLDivElement
    const snippetSpan = container.querySelector('span[dir="rtl"]') as HTMLSpanElement

    expect(textarea).toHaveAttribute('dir', 'rtl')
    expect(backdrop).toHaveAttribute('dir', 'rtl')
    expect(snippetSpan).toBeInTheDocument()
    expect(snippetSpan).toHaveTextContent('“بيان”')

    // Simulate negative RTL scrollLeft convention (Chromium/Firefox/modern Safari)
    Object.defineProperty(textarea, 'scrollWidth', { configurable: true, value: 420 })
    Object.defineProperty(textarea, 'clientWidth', { configurable: true, value: 200 })
    Object.defineProperty(backdrop, 'scrollWidth', { configurable: true, value: 420 })
    Object.defineProperty(backdrop, 'clientWidth', { configurable: true, value: 200 })
    textarea.scrollTop = 24
    textarea.scrollLeft = -80
    fireEvent.scroll(textarea)

    expect(backdrop.scrollTop).toBe(24)
    expect(backdrop.scrollLeft).toBe(-80)

    // Switch to auto and verify unicode-bidi plaintext on backdrop
    rerender(
      <TaggedTextEditor
        value={arabicText}
        tags={tags}
        dir="auto"
        onChange={() => {}}
        ariaLabel="RTL Transcription"
      />,
    )
    expect(textarea).toHaveAttribute('dir', 'auto')
    expect(backdrop).toHaveAttribute('dir', 'auto')
    expect(backdrop.style.unicodeBidi).toBe('plaintext')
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

  it('catches rejected comment mutations in BlockComments, shows dismissible ErrorNotice, and preserves draft', async () => {
    const user = userEvent.setup()
    const onCreateComment = vi.fn().mockRejectedValue(new Error('HTTP 500: save failed'))
    const onToggleResolved = vi.fn().mockRejectedValue(new Error('HTTP 409: conflict'))
    const onDeleteComment = vi.fn().mockRejectedValue(new Error('HTTP 500: delete failed'))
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
        onDeleteComment={onDeleteComment}
      />,
    )

    // Create failure preserves draft and renders ErrorNotice
    const input = screen.getByRole('textbox') as HTMLInputElement
    await user.type(input, 'Unsent editorial note')
    await user.click(screen.getByRole('button', { name: /Pubblica|Post/i }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(input.value).toBe('Unsent editorial note')

    // Dismissing clears the alert
    await user.click(screen.getByRole('button', { name: /Chiudi|Close/i }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Toggle resolved failure shows alert
    await user.click(screen.getByRole('button', { name: /Risolvi|Resolve/i }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()

    // Dismiss and test delete failure
    await user.click(screen.getByRole('button', { name: /Chiudi|Close/i }))
    await user.click(screen.getByRole('button', { name: /Elimina|Delete|Supprimer/i }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })

  it('catches rejected tag apply in TaggedTextEditor, keeps popover open with fields, and shows inline ErrorNotice', async () => {
    const user = userEvent.setup()
    const onCreateTag = vi.fn().mockRejectedValue(new Error('HTTP 409: revision conflict'))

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
    const attrInput = within(dialog).getByRole('textbox', {
      name: /Scioglimento|Expansion|Développement/i,
    }) as HTMLInputElement
    await user.type(attrInput, 'Domini')
    await user.click(within(dialog).getByRole('button', { name: /Applica|Apply|Appliquer/i }))

    await waitFor(() => {
      expect(within(dialog).getByRole('alert')).toBeInTheDocument()
    })
    // Popover remains open with user's typed attribute preserved
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(attrInput.value).toBe('Domini')
  })

  it('catches rejected tag update and popover delete in TaggedTextEditor and keeps popover open', async () => {
    const user = userEvent.setup()
    const onUpdateTag = vi.fn().mockRejectedValue(new Error('HTTP 500: update failed'))
    const onDeleteTag = vi.fn().mockRejectedValue(new Error('HTTP 500: delete failed'))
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
        onUpdateTag={onUpdateTag}
        onDeleteTag={onDeleteTag}
      />,
    )

    await user.click(screen.getByRole('button', { name: /Dni/i }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /Applica|Apply|Appliquer/i }))
    await waitFor(() => {
      expect(within(dialog).getByRole('alert')).toBeInTheDocument()
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // Dismissing error does not close popover; popover delete failure renders alert inside popover
    await user.click(within(dialog).getByRole('button', { name: /Chiudi|Close|Fermer/i }))
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
    await user.click(
      within(dialog).getByRole('button', { name: /Rimuovi tag|Remove tag|Supprimer le tag/i }),
    )
    await waitFor(() => {
      expect(within(dialog).getByRole('alert')).toBeInTheDocument()
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('catches rejected chip delete in TaggedTextEditor and shows dismissible ErrorNotice below editor', async () => {
    const user = userEvent.setup()
    const onDeleteTag = vi.fn().mockRejectedValue(new Error('HTTP 500: delete failed'))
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
        onDeleteTag={onDeleteTag}
      />,
    )

    const chipDeleteBtn = screen.getByRole('button', { name: /Rimuovi|Remove|Supprimer/i })
    await user.click(chipDeleteBtn)

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Chiudi|Close|Fermer/i }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
