/**
 * Monospace transcription editor with standoff inline span highlights and a
 * selection-triggered tagging popover.
 *
 * Plain text stays in a native `<textarea>` so keyboard editing, IME, undo/redo,
 * and accessibility remain untouched, while a scroll-synced backdrop renders the
 * colored category underlines underneath.
 */
import { type FocusEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ErrorNotice, Popover } from '../../app/ui'
import { useI18n } from '../../i18n'
import { buildHighlightedSegments, TAG_TYPES } from '../../lib/standoff'
import type { BlockTag, BlockTagType } from '../../lib/types'
import type { TextDirection } from '../useDisplaySettings'
import type { BlockTagCreateInput } from '../usePageBlocks'

const TAG_HIGHLIGHT_CLASS: Record<BlockTagType, string> = {
  abbreviation:
    'bg-[color:var(--color-sig-wash)] border-b-2 border-[color:var(--color-sig)] rounded-t-[2px]',
  unclear:
    'bg-[color:var(--color-warn-wash)] border-b-2 border-dotted border-[color:var(--color-warn)] rounded-t-[2px]',
  gap: 'bg-[color:var(--color-fill-2)] border-b-2 border-dashed border-[color:var(--color-ink-3)] rounded-t-[2px]',
  strikethrough:
    'bg-[color:var(--color-sig-wash)] border-b border-[color:var(--color-sig)] line-through decoration-[color:var(--color-sig)] rounded-t-[2px]',
  superscript:
    'bg-[color:var(--color-fill)] border-b-2 border-double border-[color:var(--color-ink-2)] rounded-t-[2px]',
}

const TAG_CHIP_CLASS: Record<BlockTagType, string> = {
  abbreviation:
    'border-[color:var(--color-sig)]/40 bg-[color:var(--color-sig-wash)] text-[color:var(--color-sig)]',
  unclear:
    'border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] text-[color:var(--color-warn)]',
  gap: 'border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill-2)] text-[color:var(--color-ink-2)]',
  strikethrough:
    'border-[color:var(--color-sig)]/35 bg-[color:var(--color-sheet)] text-[color:var(--color-sig)] line-through',
  superscript:
    'border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] text-[color:var(--color-ink)]',
}

function attrKeyFor(tagType: BlockTagType): 'expansion' | 'alternative' | 'reason' | null {
  if (tagType === 'abbreviation') return 'expansion'
  if (tagType === 'unclear') return 'alternative'
  if (tagType === 'gap') return 'reason'
  return null
}

export interface TaggedTextEditorProps {
  value: string
  tags: BlockTag[]
  onChange: (value: string) => void
  onFocus?: (e: FocusEvent<HTMLTextAreaElement>) => void
  placeholder?: string
  ariaLabel: string
  rows?: number
  fontSize?: number
  dir?: TextDirection
  vkKind?: string
  vkId?: string
  onCreateTag?: (input: BlockTagCreateInput) => Promise<unknown>
  onUpdateTag?: (
    tagId: number,
    patch: { tag_type?: BlockTagType; attrs?: Record<string, string> },
  ) => Promise<unknown>
  onDeleteTag?: (tagId: number) => Promise<unknown>
}

export default function TaggedTextEditor({
  value,
  tags,
  onChange,
  onFocus,
  placeholder,
  ariaLabel,
  rows,
  fontSize,
  dir = 'auto',
  vkKind,
  vkId,
  onCreateTag,
  onUpdateTag,
  onDeleteTag,
}: TaggedTextEditorProps) {
  const { t } = useI18n()
  const rootRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)

  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null)
  const [editingTagId, setEditingTagId] = useState<number | null>(null)
  const [openSource, setOpenSource] = useState<'selection' | 'chip' | null>(null)
  const [tagType, setTagType] = useState<BlockTagType>('abbreviation')
  const [attrValue, setAttrValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const segments = useMemo(() => buildHighlightedSegments(value, tags), [value, tags])
  const estimatedWrappedLines = value
    .split('\n')
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 34)), 0)
  const computedRows = rows ?? Math.min(10, Math.max(3, estimatedWrappedLines + 1))

  const tagLabel = (kind: BlockTagType) => t(`tags.type.${kind}`)
  const attrKey = attrKeyFor(tagType)
  const attrLabel = attrKey ? t(`tags.attr.${attrKey}`) : null

  const closePopover = () => {
    setSelection(null)
    setEditingTagId(null)
    setOpenSource(null)
    setAttrValue('')
    setError(null)
  }

  const syncScroll = useCallback(() => {
    const textarea = textareaRef.current
    const backdrop = backdropRef.current
    if (!textarea || !backdrop) return
    backdrop.scrollTop = textarea.scrollTop
    const maxTextareaScroll = Math.max(0, textarea.scrollWidth - textarea.clientWidth)
    const maxBackdropScroll = Math.max(0, backdrop.scrollWidth - backdrop.clientWidth)
    if (maxTextareaScroll === 0 || maxBackdropScroll === 0) {
      backdrop.scrollLeft = 0
      return
    }
    const raw = textarea.scrollLeft
    if (raw < 0) {
      backdrop.scrollLeft = Math.max(-maxBackdropScroll, raw)
    } else {
      backdrop.scrollLeft = Math.min(maxBackdropScroll, raw)
    }
  }, [])

  useEffect(() => {
    syncScroll()
  }, [dir, fontSize, value, syncScroll])

  const handleSelect = () => {
    if (!onCreateTag || !textareaRef.current) return
    const start = textareaRef.current.selectionStart ?? 0
    const end = textareaRef.current.selectionEnd ?? 0
    if (end > start && value.slice(start, end).trim().length > 0) {
      setError(null)
      setEditingTagId(null)
      setOpenSource('selection')
      setSelection({ start, end })
      const matching = tags.find((tg) => tg.start_offset === start && tg.end_offset === end)
      if (matching) {
        setEditingTagId(matching.id)
        setTagType(matching.tag_type)
        const key = attrKeyFor(matching.tag_type)
        setAttrValue(key ? String(matching.attrs?.[key] ?? '') : '')
      } else {
        setAttrValue('')
      }
    } else if (editingTagId == null) {
      setSelection(null)
      setOpenSource(null)
    }
  }

  const openEditTag = (tag: BlockTag) => {
    setError(null)
    setOpenSource('chip')
    setSelection({ start: tag.start_offset, end: tag.end_offset })
    setEditingTagId(tag.id)
    setTagType(tag.tag_type)
    const key = attrKeyFor(tag.tag_type)
    setAttrValue(key ? String(tag.attrs?.[key] ?? '') : '')
  }

  const handleApply = async () => {
    if (!selection || busy) return
    setBusy(true)
    setError(null)
    try {
      const attrs: Record<string, string> = {}
      if (attrKey && attrValue.trim()) {
        attrs[attrKey] = attrValue.trim()
      }
      if (editingTagId != null && onUpdateTag) {
        await onUpdateTag(editingTagId, { tag_type: tagType, attrs })
      } else if (onCreateTag) {
        await onCreateTag({
          tag_type: tagType,
          start_offset: selection.start,
          end_offset: selection.end,
          attrs,
        })
      }
      closePopover()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (tagId: number) => {
    if (!onDeleteTag || busy) return
    setBusy(true)
    setError(null)
    try {
      await onDeleteTag(tagId)
      if (editingTagId === tagId) closePopover()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const popoverOpen = Boolean(selection && (onCreateTag || onUpdateTag))

  return (
    <div ref={rootRef} className="relative min-w-0">
      {popoverOpen && (
        <Popover
          ariaLabel={t('tags.popoverAria')}
          onClose={closePopover}
          outsideClickRef={rootRef}
          fallbackFocusRef={textareaRef}
          moveFocusOnOpen={openSource === 'chip'}
          className="absolute bottom-full left-0 z-30 mb-1.5 w-[min(330px,100%)] rounded-lg border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] p-2.5 shadow-md"
        >
          {error != null && (
            <div className="mb-2">
              <ErrorNotice error={error} onDismiss={() => setError(null)} />
            </div>
          )}
          <div className="mb-2 flex flex-wrap gap-1">
            {TAG_TYPES.map((kind) => {
              const active = tagType === kind
              return (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setTagType(kind)
                    if (editingTagId != null) {
                      const existing = tags.find((tg) => tg.id === editingTagId)
                      const nextKey = attrKeyFor(kind)
                      setAttrValue(
                        nextKey && existing ? String(existing.attrs?.[nextKey] ?? '') : '',
                      )
                    }
                  }}
                  className={`segmented-btn ${
                    active
                      ? '!border-[color:var(--color-sig)] !bg-[color:var(--color-sig-wash)] !text-[color:var(--color-sig)]'
                      : '!border-[color:var(--color-rule)] !bg-[color:var(--color-fill)]'
                  }`}
                >
                  {tagLabel(kind)}
                </button>
              )
            })}
          </div>
          <div className="flex items-end gap-2">
            {attrLabel ? (
              <label className="min-w-0 flex-1">
                <span className="mb-0.5 block text-2xs font-medium text-[color:var(--color-ink-2)]">
                  {attrLabel}
                </span>
                <input
                  type="text"
                  value={attrValue}
                  onChange={(e) => setAttrValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void handleApply()
                    }
                  }}
                  placeholder={t('tags.attrPlaceholder')}
                  className="fld !py-1 text-xs"
                />
              </label>
            ) : (
              <span
                dir={dir}
                className="min-w-0 flex-1 truncate font-mono text-2xs text-[color:var(--color-ink-2)]"
              >
                “{value.slice(selection!.start, selection!.end)}”
              </span>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleApply()}
              className="btn btn-sm btn-primary shrink-0"
            >
              {t('tags.apply')}
            </button>
            {editingTagId != null && onDeleteTag && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDelete(editingTagId)}
                aria-label={t('tags.remove')}
                className="btn btn-sm shrink-0"
                title={t('tags.remove')}
              >
                <span aria-hidden="true">×</span>
              </button>
            )}
          </div>
        </Popover>
      )}

      <div className="relative rounded-sm border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] focus-within:border-[color:var(--color-sig)]">
        {/* Scroll-synced highlight backdrop rendered beneath the transparent textarea text */}
        <div
          ref={backdropRef}
          aria-hidden="true"
          dir={dir}
          style={{
            scrollbarColor: 'transparent transparent',
            ...(dir === 'auto' ? { unicodeBidi: 'plaintext' } : {}),
            ...(fontSize ? { fontSize: `${fontSize}px` } : {}),
          }}
          className="pointer-events-none absolute inset-0 overflow-y-scroll whitespace-pre-wrap break-words px-2 py-1.5 text-start font-mono text-xs leading-relaxed text-transparent [&::-webkit-scrollbar]:bg-transparent"
        >
          {segments.map((seg) => {
            const topTag = seg.tags[0]
            if (!topTag) {
              return <span key={`${seg.start}-${seg.end}`}>{seg.text}</span>
            }
            return (
              <mark
                key={`${seg.start}-${seg.end}`}
                data-tag-type={topTag.tag_type}
                className={`text-transparent ${TAG_HIGHLIGHT_CLASS[topTag.tag_type]}`}
              >
                {seg.text}
              </mark>
            )
          })}
          {value.endsWith('\n') ? '\n ' : null}
        </div>

        <textarea
          ref={textareaRef}
          dir={dir}
          data-vk-kind={vkKind}
          data-vk-id={vkId}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={onFocus}
          onSelect={handleSelect}
          onKeyUp={(e) => {
            if (e.key === 'Escape') return
            handleSelect()
          }}
          onMouseUp={handleSelect}
          onScroll={syncScroll}
          rows={computedRows}
          placeholder={placeholder}
          aria-label={ariaLabel}
          style={fontSize ? { fontSize: `${fontSize}px` } : undefined}
          className="relative z-10 block w-full resize-y overflow-y-scroll bg-transparent px-2 py-1.5 text-start font-mono text-xs leading-relaxed text-[color:var(--color-ink)] caret-[color:var(--color-ink)] outline-none placeholder:text-[color:var(--color-ink-3)]"
        />
      </div>

      {tags.length > 0 && (
        <div role="group" className="mt-1.5 flex flex-wrap gap-1" aria-label={t('tags.listAria')}>
          {tags.map((tag) => {
            const snippet = value.slice(tag.start_offset, tag.end_offset)
            const key = attrKeyFor(tag.tag_type)
            const extra = key && tag.attrs?.[key] ? String(tag.attrs[key]) : ''
            return (
              <span
                key={tag.id}
                className={`inline-flex max-w-full items-center gap-0.5 rounded border pl-1.5 pr-0.5 text-2xs ${TAG_CHIP_CLASS[tag.tag_type]}`}
              >
                <button
                  type="button"
                  onClick={() => openEditTag(tag)}
                  className="inline-flex min-h-6 min-w-6 max-w-full items-center overflow-hidden text-left hover:underline"
                  title={extra ? `${tagLabel(tag.tag_type)}: ${extra}` : tagLabel(tag.tag_type)}
                >
                  <span className="truncate">
                    <span className="font-semibold">{tagLabel(tag.tag_type)}</span>
                    {snippet && (
                      <span dir={dir} className="ml-1 font-mono">
                        “{snippet}”
                      </span>
                    )}
                    {extra && <span className="ml-1 opacity-80">→ {extra}</span>}
                  </span>
                </button>
                {onDeleteTag && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDelete(tag.id)}
                    aria-label={t('tags.removeNamed', { type: tagLabel(tag.tag_type) })}
                    className="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] leading-none opacity-70 hover:opacity-100"
                  >
                    ×
                  </button>
                )}
              </span>
            )
          })}
        </div>
      )}

      {!popoverOpen && error != null && (
        <div className="mt-1.5">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}
    </div>
  )
}
