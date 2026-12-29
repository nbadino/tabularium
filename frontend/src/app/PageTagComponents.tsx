/**
 * Project-scoped color page tag UI:
 * - PageTagBadge: compact color-dot badge for thumbnail cards and table rows
 * - PageTagFilterStrip: horizontal AND-filter bar above the Page Wall / Table
 * - BulkTagsMenu: tri-state checkbox popover inside the bulk selection bar
 * - ManageTagsDialog: modal to create, rename, recolor, and delete project tags
 */
import type { FormEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { PAGE_TAG_COLOR_LABEL_KEY, PAGE_TAG_COLORS, pageTagHex } from '../lib/pageTags'
import type { PageItem, PageTagColor, PageTagItem } from '../lib/types'
import { IconChevron, IconTag, IconTrash } from './icons'
import { ErrorNotice, Modal, useOutsidePointerDismiss } from './ui'

export function PageTagBadge({ tag }: { tag: PageTagItem }) {
  return (
    <span
      data-testid={`page-tag-badge-${tag.id}`}
      className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-1.5 py-0.5 text-[11px] font-medium leading-tight text-[color:var(--color-ink-2)]"
    >
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: pageTagHex(tag.color) }}
      />
      <span className="truncate">{tag.name}</span>
    </span>
  )
}

export function PageTagFilterStrip({
  tags,
  activeTagIds,
  countByTagId,
  canEdit,
  onToggleTag,
  onClearTags,
  onManageTags,
}: {
  tags: PageTagItem[]
  activeTagIds: Set<number>
  countByTagId: Map<number, number>
  canEdit: boolean
  onToggleTag: (tagId: number) => void
  onClearTags: () => void
  onManageTags: () => void
}) {
  const { t } = useI18n()

  // Quiet single link when a project has no tags yet, preserving visual density.
  if (tags.length === 0) {
    if (!canEdit) return null
    return (
      <div className="mb-3 flex items-center justify-end" data-testid="tag-filter-strip-empty">
        <button
          type="button"
          className="text-[12px] text-[color:var(--color-sig-text)] underline-offset-2 hover:underline"
          onClick={onManageTags}
        >
          + {t('pageTags.addFirst')}
        </button>
      </div>
    )
  }

  return (
    <section
      aria-label={t('pageTags.filterAria')}
      data-testid="tag-filter-strip"
      className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--color-rule)] pb-2.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-0.5 text-[12px] font-medium text-[color:var(--color-ink-2)]">
          {t('pageTags.label')}
        </span>
        {tags.map((tag) => {
          const active = activeTagIds.has(tag.id)
          const count = countByTagId.get(tag.id) ?? tag.pages
          return (
            <button
              key={tag.id}
              type="button"
              aria-pressed={active}
              onClick={() => onToggleTag(tag.id)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] leading-snug transition-colors ${
                active
                  ? 'border-[color:var(--color-ink)] bg-[color:var(--color-fill)] font-semibold text-[color:var(--color-ink)]'
                  : 'border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] font-medium text-[color:var(--color-ink-2)] hover:bg-[color:var(--color-fill)]'
              }`}
            >
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: pageTagHex(tag.color) }}
              />
              <span>{tag.name}</span>
              <span className="mono text-[11px] tabular-nums text-[color:var(--color-ink-3)]">
                {count}
              </span>
            </button>
          )
        })}
        {activeTagIds.size > 0 && (
          <button
            type="button"
            onClick={onClearTags}
            className="ml-1 text-[12px] text-[color:var(--color-ink-2)] underline-offset-2 hover:text-[color:var(--color-ink)] hover:underline"
          >
            {t('pageTags.clear')}
          </button>
        )}
      </div>
      {canEdit && (
        <button
          type="button"
          onClick={onManageTags}
          className="text-[12px] font-medium text-[color:var(--color-sig-text)] underline-offset-2 hover:underline"
        >
          + {t('pageTags.manage')}
        </button>
      )}
    </section>
  )
}

type TriState = 'all' | 'some' | 'none'

function initialTriStates(
  tags: PageTagItem[],
  selectedPages: PageItem[],
): Record<number, TriState> {
  const out: Record<number, TriState> = {}
  for (const tag of tags) {
    let matches = 0
    for (const page of selectedPages) {
      if (page.tag_ids?.includes(tag.id)) matches += 1
    }
    out[tag.id] = matches === 0 ? 'none' : matches === selectedPages.length ? 'all' : 'some'
  }
  return out
}

function TriCheckbox({
  state,
  onChange,
  label,
  color,
}: {
  state: TriState
  onChange: () => void
  label: string
  color: string
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some'
  }, [state])
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-[12px] hover:bg-[color:var(--color-fill)]">
      <input
        ref={ref}
        type="checkbox"
        checked={state === 'all'}
        onChange={onChange}
        className="h-3.5 w-3.5 shrink-0"
      />
      <span
        aria-hidden="true"
        className="h-2 w-2 shrink-0 rounded-full"
        style={{ backgroundColor: color }}
      />
      <span className="min-w-0 flex-1 truncate text-[color:var(--color-ink)]">{label}</span>
    </label>
  )
}

export function BulkTagsMenu({
  tags,
  selectedPages,
  busy,
  onApply,
  onManageTags,
}: {
  tags: PageTagItem[]
  selectedPages: PageItem[]
  busy: boolean
  onApply: (addTagIds: number[], removeTagIds: number[]) => Promise<void>
  onManageTags: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [initial, setInitial] = useState<Record<number, TriState>>({})
  const [draft, setDraft] = useState<Record<number, TriState>>({})
  const containerRef = useRef<HTMLDivElement>(null)

  useOutsidePointerDismiss([containerRef], () => setOpen(false), open)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  const openMenu = () => {
    if (open) {
      setOpen(false)
      return
    }
    const base = initialTriStates(tags, selectedPages)
    setInitial(base)
    setDraft(base)
    setOpen(true)
  }

  const toggleTag = (tagId: number) => {
    setDraft((cur) => {
      const prev = cur[tagId] ?? 'none'
      const next: TriState = prev === 'all' ? 'none' : 'all'
      return { ...cur, [tagId]: next }
    })
  }

  const addIds: number[] = []
  const removeIds: number[] = []
  for (const tag of tags) {
    const start = initial[tag.id] ?? 'none'
    const end = draft[tag.id] ?? 'none'
    if (end === start) continue
    if (end === 'all') addIds.push(tag.id)
    else if (end === 'none') removeIds.push(tag.id)
  }
  const hasChanges = addIds.length > 0 || removeIds.length > 0

  const handleApply = async () => {
    if (!hasChanges || busy) return
    await onApply(addIds, removeIds)
    setOpen(false)
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="bulk-tags-button"
        onClick={openMenu}
        className={`btn btn-sm inline-flex items-center gap-1.5 ${
          open ? 'border-[color:var(--color-ink)] bg-[color:var(--color-fill)] font-semibold' : ''
        }`}
      >
        <IconTag size={12} />
        <span>{t('pageTags.bulkButton')}</span>
        <IconChevron size={11} />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t('pageTags.bulkButton')}
          data-testid="bulk-tags-popover"
          className="absolute left-0 top-full z-30 mt-1.5 w-60 rounded-[var(--radius-md)] border border-[color:var(--color-ink)] bg-[color:var(--color-sheet)] p-2 shadow-md"
        >
          {tags.length === 0 ? (
            <p className="px-2 py-2 text-[12px] text-[color:var(--color-ink-2)]">
              {t('pageTags.bulkEmpty')}
            </p>
          ) : (
            <div className="max-h-56 overflow-y-auto">
              {tags.map((tag) => (
                <TriCheckbox
                  key={tag.id}
                  state={draft[tag.id] ?? 'none'}
                  onChange={() => toggleTag(tag.id)}
                  label={tag.name}
                  color={pageTagHex(tag.color)}
                />
              ))}
            </div>
          )}
          <div className="mt-2 flex items-center justify-between gap-2 border-t border-[color:var(--color-rule)] pt-2">
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onManageTags()
              }}
              className="text-[11px] font-medium text-[color:var(--color-sig-text)] underline-offset-2 hover:underline"
            >
              + {t('pageTags.manage')}
            </button>
            {tags.length > 0 && (
              <button
                type="button"
                disabled={!hasChanges || busy}
                onClick={() => void handleApply()}
                className="btn btn-sm btn-primary"
              >
                {t('pageTags.bulkApply')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function ColorPicker({
  value,
  onChange,
}: {
  value: PageTagColor
  onChange: (color: PageTagColor) => void
}) {
  const { t } = useI18n()
  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      role="group"
      aria-label={t('pageTags.colorLabel')}
    >
      {PAGE_TAG_COLORS.map((color) => {
        const selected = value === color
        const label = t(PAGE_TAG_COLOR_LABEL_KEY[color])
        return (
          <button
            key={color}
            type="button"
            aria-label={label}
            aria-pressed={selected}
            title={label}
            onClick={() => onChange(color)}
            className={`inline-flex h-6 w-6 items-center justify-center rounded-full border transition-transform ${
              selected
                ? 'border-[color:var(--color-ink)] ring-2 ring-[color:var(--color-ink)]/25 scale-105'
                : 'border-[color:var(--color-rule)] hover:scale-105'
            }`}
          >
            <span
              aria-hidden="true"
              className="h-3.5 w-3.5 rounded-full"
              style={{ backgroundColor: pageTagHex(color) }}
            />
          </button>
        )
      })}
    </div>
  )
}

export function ManageTagsDialog({
  tags,
  onCreate,
  onUpdate,
  onDelete,
  onClose,
}: {
  tags: PageTagItem[]
  onCreate: (name: string, color: PageTagColor) => Promise<void>
  onUpdate: (tagId: number, name: string, color: PageTagColor) => Promise<void>
  onDelete: (tagId: number) => Promise<void>
  onClose: () => void
}) {
  const { t, tn } = useI18n()
  const [newName, setNewName] = useState('')
  const [newColor, setNewColor] = useState<PageTagColor>('slate')
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editName, setEditName] = useState('')
  const [editColor, setEditColor] = useState<PageTagColor>('slate')
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = newName.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    try {
      await onCreate(trimmed, newColor)
      setNewName('')
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const startEdit = (tag: PageTagItem) => {
    setConfirmDeleteId(null)
    setEditingId(tag.id)
    setEditName(tag.name)
    setEditColor(tag.color)
    setError(null)
  }

  const handleSaveEdit = async (e: FormEvent, tagId: number) => {
    e.preventDefault()
    const trimmed = editName.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    try {
      await onUpdate(tagId, trimmed, editColor)
      setEditingId(null)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (tagId: number) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await onDelete(tagId)
      setConfirmDeleteId(null)
      if (editingId === tagId) setEditingId(null)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={t('pageTags.dialogTitle')} onClose={onClose} maxWidth="max-w-[520px]">
      <div className="space-y-4">
        {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}

        <form onSubmit={(e) => void handleCreate(e)} className="space-y-2.5">
          <label className="block">
            <span className="mb-1 block text-[12px] font-medium text-[color:var(--color-ink)]">
              {t('pageTags.nameLabel')}
            </span>
            <input
              type="text"
              data-autofocus
              maxLength={64}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t('pageTags.namePlaceholder')}
              className="fld"
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ColorPicker value={newColor} onChange={setNewColor} />
            <button
              type="submit"
              disabled={!newName.trim() || busy}
              className="btn btn-sm btn-primary"
            >
              {t('pageTags.create')}
            </button>
          </div>
        </form>

        <div className="border-t border-[color:var(--color-rule)] pt-3">
          {tags.length === 0 ? (
            <p className="py-3 text-[12px] text-[color:var(--color-ink-2)]">
              {t('pageTags.emptyList')}
            </p>
          ) : (
            <ul className="divide-y divide-[color:var(--color-rule)]">
              {tags.map((tag) => {
                const isEditing = editingId === tag.id
                const isConfirming = confirmDeleteId === tag.id
                return (
                  <li key={tag.id} className="py-2">
                    {isEditing ? (
                      <form onSubmit={(e) => void handleSaveEdit(e, tag.id)} className="space-y-2">
                        <input
                          type="text"
                          maxLength={64}
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          aria-label={t('pageTags.nameLabel')}
                          className="fld !py-1 !text-[12px]"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <ColorPicker value={editColor} onChange={setEditColor} />
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => setEditingId(null)}
                            >
                              {t('pageTags.cancel')}
                            </button>
                            <button
                              type="submit"
                              disabled={!editName.trim() || busy}
                              className="btn btn-sm btn-primary"
                            >
                              {t('pageTags.save')}
                            </button>
                          </div>
                        </div>
                      </form>
                    ) : isConfirming ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] bg-[color:var(--color-sig-wash)] px-2.5 py-2 text-[12px]">
                        <div>
                          <p className="font-semibold text-[color:var(--color-ink)]">
                            {t('pageTags.deleteConfirm', { name: tag.name })}
                          </p>
                          <p className="text-[11px] text-[color:var(--color-ink-2)]">
                            {tn('pageTags.deleteConfirmDetail', tag.pages)}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            {t('pageTags.cancel')}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            className="btn btn-sm btn-danger"
                            onClick={() => void handleDelete(tag.id)}
                          >
                            {t('pageTags.delete')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: pageTagHex(tag.color) }}
                          />
                          <span className="truncate text-[13px] font-medium text-[color:var(--color-ink)]">
                            {tag.name}
                          </span>
                          <span className="text-[11px] text-[color:var(--color-ink-3)]">
                            {tn('pageTags.pagesCount', tag.pages)}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => startEdit(tag)}
                          >
                            {t('pageTags.edit')}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            aria-label={`${t('pageTags.delete')} ${tag.name}`}
                            onClick={() => {
                              setEditingId(null)
                              setConfirmDeleteId(tag.id)
                            }}
                          >
                            <IconTrash size={12} />
                            {t('pageTags.delete')}
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  )
}
