/**
 * The page's content: **a single zone** in the right rail.
 *
 * Before, there were three stacked modules — the transcription rules, the layers, the content —
 * and neither of the first two showed what one is there to look at: the extracted data. The list
 * of layers was moreover the same list of blocks as the content, written twice; the rules are
 * reference material, not a panel that takes up the rail forever.
 *
 * Here there is one row per block — order number, crop, text or sheet — and above, while the
 * model writes, the live output. The reading order is governed from the same rows (arrows,
 * Alt+arrows, Delete), so the list remains the DOM equivalent of the Konva canvas: navigable from
 * the keyboard and readable by a screen reader, which is the reason the list of layers existed.
 * The rules live behind their own button.
 */

import type { RefObject } from 'react'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  IconCheck,
  IconDown,
  IconKeyboard,
  IconMerge,
  IconMinus,
  IconPlus,
  IconTrash,
  IconUp,
} from '../../app/icons'
import { useLiveAnnounce } from '../../app/LiveAnnouncer'
import { Menu, Modal, Module, Select } from '../../app/ui'
import { useI18n } from '../../i18n'
import { labelName } from '../../i18n/labelName'
import type { Pt } from '../../lib/coords'
import { API_BASE } from '../../lib/endpoints'
import { useFlipList, useHeightTransition } from '../../lib/motion'
import type { BlockComment, BlockTag, BlockTagType, LabelDef, TableGrid } from '../../lib/types'
import {
  insertAtTextareaCaret,
  matchesAltShortcut,
  useVirtualKeyboard,
} from '../../lib/virtualKeyboard'
import type {
  DisplayBlock,
  LivePrefillOutput,
  PrefillDraft,
  SplitAxis,
  UpdateBlockOptions,
} from '../types'
import {
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  type TextDirection,
  useDisplaySettings,
} from '../useDisplaySettings'
import type { BlockTagCreateInput } from '../usePageBlocks'
import BlockComments from './BlockComments'
import BlockGeometryControls from './BlockGeometryControls'
import ConventionsChecklist from './ConventionsChecklist'
import LabelsEditor from './LabelsEditor'
import LiveStream from './LiveStream'
import TableHintEditor from './TableHintEditor'
import { TableWorkspacePanel } from './TableWorkspacePanel'
import TaggedTextEditor from './TaggedTextEditor'
import VirtualKeyboardDialog from './VirtualKeyboardDialog'
import VirtualKeyboardStrip from './VirtualKeyboardStrip'

const TEXT_DIRECTION_OPTIONS: ReadonlyArray<{ value: TextDirection; labelKey: string }> = [
  { value: 'auto', labelKey: 'display.textDirectionAuto' },
  { value: 'ltr', labelKey: 'display.textDirectionLtr' },
  { value: 'rtl', labelKey: 'display.textDirectionRtl' },
]

/**
 * The classes that carry text to transcribe. The others (Picture, Column) enter only the layout:
 * the row declares it instead of faking an editor.
 */
const NO_CONTENT_LABELS = new Set(['Picture', 'Column'])

/**
 * The crop is served from the block's current bbox: when the region changes, the URL is the same
 * and the browser would show the old image.
 */
const cropUrlFor = (serverId: number, version = 0) =>
  version
    ? `${API_BASE}/blocks/${serverId}/crop?v=${version}`
    : `${API_BASE}/blocks/${serverId}/crop`

/**
 * The table does not live in the rail: in the rail there is its card, with the crop and the
 * command that opens it.
 *
 * The sheet opens almost full screen: the researcher works on the data in a single wide surface,
 * while the crop stays visible in the card.
 */
function TableBlockEditor({
  serverId,
  projectId,
  pageId,
  pageTitle,
  pageImageUrl,
  pageImageSize,
  onSaveTable,
  tableVersion,
  confirmed,
  onConfirmed,
  canEdit = true,
}: {
  serverId: number | null
  projectId?: number | null
  pageId?: number | null
  pageTitle?: string
  pageImageUrl?: string | null
  pageImageSize?: { w: number; h: number } | null
  onSaveTable: (serverId: number, grid: TableGrid) => Promise<string>
  /**
   * It changes when the server has a new version of the grid (redetect or live realignment). It
   * must not remount the whole editor: it would close the modal while the annotator is working in
   * it.
   */
  tableVersion?: number
  /** The block's "Verified", the same checkbox as the card's. */
  confirmed: boolean
  onConfirmed: (confirmed: boolean) => void
  canEdit?: boolean
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [closeFailureCount, setCloseFailureCount] = useState(0)
  const flushRef = useRef<(() => Promise<void>) | null>(null)
  const close = useCallback(() => {
    void (async () => {
      try {
        await flushRef.current?.()
        setCloseFailureCount(0)
        setOpen(false)
      } catch {
        /* The panel focuses the inline save error notice and offers Retry or Discard and close. */
        setCloseFailureCount((count) => count + 1)
      }
    })()
  }, [])
  const discardAndClose = useCallback(() => {
    setCloseFailureCount(0)
    setOpen(false)
  }, [])

  if (!serverId) {
    return (
      <p className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[11px] text-[color:var(--color-ink-2)]">
        {t('content.cropUnsaved')}
      </p>
    )
  }
  return (
    <>
      <div className="flex items-center gap-2">
        {pageId && (
          // A window of its own, opened by script and with one name per table: so it knows which
          // window it comes from (its "Close and go back" closes it and returns here), and a
          // second click brings it back instead of duplicating it.
          <button
            type="button"
            onClick={() => {
              const titleParam = pageTitle ? `&title=${encodeURIComponent(pageTitle)}` : ''
              const projectParam = projectId != null ? `&project=${projectId}` : ''
              const url = `/table/${serverId}?page=${pageId}${projectParam}${titleParam}&width=${pageImageSize?.w ?? ''}&height=${pageImageSize?.h ?? ''}&confirmed=${confirmed ? 1 : 0}`
              const w = Math.round(window.screen.availWidth * 0.85)
              const h = Math.round(window.screen.availHeight * 0.85)
              window
                .open(url, `tabularium-table-${serverId}`, `popup,width=${w},height=${h}`)
                ?.focus()
            }}
            className="btn btn-sm"
            title={t('table.openSecondScreen')}
          >
            {t('table.openSecondScreen')}
          </button>
        )}
        <button type="button" onClick={() => setOpen(true)} className="btn btn-sm btn-primary">
          {t('table.openWorkspace')}
        </button>
      </div>
      {open && (
        <Modal
          title={`${t('table.workspaceTitle')}${pageTitle ? ` · ${pageTitle}` : ''}`}
          extraWide
          closeOnBackdrop={false}
          closeOnEscape={true}
          keyboardExitHint={t('table.escapeExitHint')}
          onClose={close}
          headerAux={<VerifiedToggle checked={confirmed} onChange={onConfirmed} compact />}
        >
          {/* The grid is read again from the server on opening: the card does not hold a second
              copy of the model to keep aligned. */}
          <div className="flex min-h-0 flex-1 flex-col p-3">
            <TableWorkspacePanel
              serverId={serverId}
              projectId={projectId ?? null}
              version={tableVersion}
              flushRef={flushRef}
              closeFailureCount={closeFailureCount}
              onDiscardAndClose={discardAndClose}
              pageImageUrl={pageImageUrl ?? null}
              pageId={pageId ?? null}
              pageImageSize={pageImageSize ?? null}
              onSaveTable={onSaveTable}
              canEdit={canEdit}
            />
          </div>
        </Modal>
      )}
    </>
  )
}

/** The block's "Verified" checkbox, inside the table's views too. */
export function VerifiedToggle({
  checked,
  onChange,
  className = '',
  compact = false,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  className?: string
  compact?: boolean
}) {
  const { t } = useI18n()
  const hintId = useId()
  return (
    <div className={className}>
      <label
        className="flex w-fit cursor-pointer items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]"
        title={t('table.blockVerifiedHint')}
        aria-describedby={compact ? hintId : undefined}
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className="accent-[color:var(--color-sig)]"
        />
        {t('content.confirmDraft')}
      </label>
      {compact ? (
        <span id={hintId} className="sr-only">
          {t('table.blockVerifiedHint')}
        </span>
      ) : (
        <p className="mt-1 max-w-[95ch] text-[11px] text-[color:var(--color-ink-3)]">
          {t('table.blockVerifiedHint')}
        </p>
      )}
    </div>
  )
}

/**
 * Outcome of the re-detection after the box was resized.
 *
 * It lives next to the table and not elsewhere because it is that table it talks about: the row
 * says what happened to the grid while the user was looking at the image, and in the `stale` case
 * it asks for permission instead of taking it.
 */
function RedetectNotice({
  state,
  message,
  onRun,
  onDismiss,
}: {
  state: 'busy' | 'done' | 'stale' | 'error'
  message?: string
  onRun: () => void
  onDismiss: () => void
}) {
  const { t } = useI18n()
  const tone =
    state === 'error'
      ? 'border-[color:var(--color-sig)] text-[color:var(--color-sig-text)]'
      : state === 'stale'
        ? 'border-[color:var(--color-warn)] text-[color:var(--color-warn)]'
        : 'border-[color:var(--color-rule-strong)] text-[color:var(--color-ink-2)]'
  return (
    <div
      role={state === 'error' ? 'alert' : 'status'}
      className={`mb-2 flex items-center gap-2 border ${tone} bg-[color:var(--color-fill)] px-2 py-1 text-[11px]`}
    >
      <span className="min-w-0 flex-1">
        {state === 'busy' && t('table.redetectBusy')}
        {state === 'stale' && t('table.redetectStale')}
        {state === 'done' && (message ?? t('table.redetectDoneShort'))}
        {state === 'error' && t('table.redetectFailedWith', { msg: message ?? '' })}
      </span>
      {(state === 'stale' || state === 'error') && (
        <button type="button" onClick={onRun} className="btn btn-sm">
          {t('table.redetectRun')}
        </button>
      )}
      {state !== 'busy' && (
        <button type="button" onClick={onDismiss} className="btn btn-sm">
          {t('common.close')}
        </button>
      )}
    </div>
  )
}

interface RowShellProps {
  id: string
  /** Reading order number, or `null` for a draft not yet on the canvas. */
  order: number | null
  label: string
  color?: string
  labels?: LabelDef[]
  onLabel?: (label: string) => void
  /** Automatic origin of the content, with the text that explains it. */
  badge?: { text: string; title: string }
  confirmed: boolean
  onConfirmed: (v: boolean) => void
  onDelete?: () => void
  /** Triggered on keyboard Delete from the row's order button (may delete all selected blocks). */
  onDeleteKey?: () => void
  deleteTitle: string
  selected: boolean
  onSelect?: (opts?: { toggle?: boolean; range?: boolean }) => void
  onMergeSelected?: () => void
  /** Alt+Enter confirms an active pending draft and advances focus to the next pending draft. */
  onConfirmAndAdvance?: () => void
  onMove?: (dir: -1 | 1) => void
  canMoveUp?: boolean
  canMoveDown?: boolean
  rowAria: string
  cropUrl: string | null
  cropAlt: string
  cropUnsavedHint: string
  wide?: boolean
  /**
   * A single line: a block already verified and not selected. Finished work shrinks to number,
   * class, preview and ✓; it reopens with a click.
   */
  collapsed?: boolean
  preview?: string
  previewDir?: TextDirection
  /** Model comparison: the verdict of the area this row reads, and its detail when selected. */
  chip?: React.ReactNode
  detail?: React.ReactNode
  /** Optional header badge/toggle (e.g. open editorial comments count). */
  headerAux?: React.ReactNode
  /** Optional footer rendered below the row body (e.g. collapsible comment thread). */
  footer?: React.ReactNode
  children: React.ReactNode
}

/**
 * Shell common to every row: number and commands in the header, crop on the left, editor on the
 * right. A confirmed block and a prefill draft share the same shell — only where the data and
 * callbacks come from changes. The commands are always in the DOM, visible: they do not appear on
 * mouse hover (see DESIGN.md).
 */
function RowShell({
  id,
  order,
  label,
  color,
  labels,
  onLabel,
  badge,
  confirmed,
  onConfirmed,
  onDelete,
  onDeleteKey,
  deleteTitle,
  selected,
  onSelect,
  onMergeSelected,
  onConfirmAndAdvance,
  onMove,
  canMoveUp,
  canMoveDown,
  rowAria,
  cropUrl,
  cropAlt,
  cropUnsavedHint,
  wide,
  collapsed,
  preview,
  previewDir,
  chip,
  detail,
  headerAux,
  footer,
  children,
}: RowShellProps) {
  const { t } = useI18n()
  // Once verified, the row closes into a single line: it gets there by sliding, and what is below
  // it moves up with it instead of jumping.
  const rowRef = useRef<HTMLLIElement>(null)
  useHeightTransition(rowRef, collapsed)
  const orderButton = (
    <button
      type="button"
      onClick={(e) => onSelect?.({ toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })}
      aria-pressed={selected}
      aria-label={rowAria}
      onKeyDown={(e) => {
        if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          e.preventDefault()
          onMove?.(e.key === 'ArrowUp' ? -1 : 1)
          return
        }
        if (e.key === 'Delete') {
          e.preventDefault()
          ;(onDeleteKey ?? onDelete)?.()
          return
        }
        if ((e.key === ' ' || e.key === 'Enter') && (e.ctrlKey || e.metaKey || e.shiftKey)) {
          e.preventDefault()
          onSelect?.({ toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })
          return
        }
        if (
          e.key.toLowerCase() === 'm' &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          onMergeSelected
        ) {
          e.preventDefault()
          onMergeSelected()
        }
      }}
      className="mono flex min-h-6 min-w-6 shrink-0 items-center justify-center gap-1.5 text-[11px] text-[color:var(--color-ink-3)]"
    >
      <span className="w-5 text-right">{order ?? '—'}</span>
      {color && (
        <span
          aria-hidden
          className="h-3 w-3 rounded-sm border border-[color:var(--color-rule-strong)]"
          style={{ background: color }}
        />
      )}
    </button>
  )
  if (collapsed) {
    return (
      <li
        ref={rowRef}
        id={`content-row-${id}`}
        data-block={id}
        className={`stream-in flex cursor-pointer items-center gap-2 border-b border-[color:var(--color-rule)] px-2.5 py-1.5 last:border-b-0 hover:bg-[color:var(--color-fill)] ${
          selected ? 'bg-[color:var(--color-sig-wash)]' : ''
        }`}
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest('button')) {
            onSelect?.({ toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })
          }
        }}
      >
        {orderButton}
        <button
          type="button"
          onClick={(e) => onSelect?.({ toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })}
          className="flex min-h-6 min-w-6 flex-1 items-center gap-2 text-left"
        >
          <span className="shrink-0 text-[12px] font-semibold">{labelName(label)}</span>{' '}
          <span
            dir={previewDir}
            className="min-w-0 flex-1 truncate text-start font-mono text-[12px] text-[color:var(--color-ink-2)]"
          >
            {preview}
          </span>
        </button>
        {chip}
        {headerAux}
        <span
          className="shrink-0 text-[11px] text-[color:var(--color-ok)]"
          title={t('content.confirmDraft')}
        >
          ✓ {t('content.confirmDraft')}
        </span>
      </li>
    )
  }
  return (
    <li
      ref={rowRef}
      id={`content-row-${id}`}
      data-block={id}
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest('button, input, select, textarea, label'))
          onSelect?.()
      }}
      onKeyDown={(e) => {
        if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'Enter' && onConfirmAndAdvance) {
          e.preventDefault()
          e.stopPropagation()
          onConfirmAndAdvance()
        }
      }}
      // Every row enters animated and becomes a stacking context of its own: without `z-40` the
      // class drop-down would end up under the next row.
      className={`stream-in relative border-b border-[color:var(--color-rule)] p-2.5 last:border-b-0 has-[details[open]]:z-40 ${
        selected
          ? 'border-l-2 border-l-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)]'
          : ''
      }`}
    >
      <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1.5">
        {orderButton}

        {onLabel && labels ? (
          <Select
            value={label}
            onChange={onLabel}
            onFocus={() => onSelect?.()}
            ariaLabel={t('inspector.class')}
            className="fld !w-auto text-xs"
            options={labels.map((l) => ({ value: l.name, label: labelName(l.name) }))}
          />
        ) : (
          <span className="mono text-[11px] uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
            {labelName(label)}
          </span>
        )}

        {badge && (
          <span
            className="badge max-w-full truncate text-[color:var(--color-ink-3)]"
            title={badge.title}
          >
            {badge.text}
          </span>
        )}

        {chip}

        {headerAux}

        <label
          className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[color:var(--color-ink-2)]"
          title={label === 'Table' ? t('table.blockVerifiedHint') : undefined}
        >
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => onConfirmed(e.target.checked)}
            className="accent-[color:var(--color-sig)]"
          />
          {t('content.confirmDraft')}
        </label>

        <span className="ml-auto flex shrink-0 items-center gap-1">
          {onMove && (
            <>
              <button
                type="button"
                onClick={() => onMove(-1)}
                disabled={!canMoveUp}
                aria-label={t('layers.moveUp', { label: labelName(label) })}
                title={t('layers.moveUp', { label: labelName(label) })}
                className="btn btn-sm"
              >
                <IconUp size={11} />
                <span>{t('common.up')}</span>
              </button>
              <button
                type="button"
                onClick={() => onMove(1)}
                disabled={!canMoveDown}
                aria-label={t('layers.moveDown', { label: labelName(label) })}
                title={t('layers.moveDown', { label: labelName(label) })}
                className="btn btn-sm"
              >
                <IconDown size={11} />
                <span>{t('common.down')}</span>
              </button>
            </>
          )}
          {onDelete && (
            <button
              type="button"
              onClick={onDelete}
              title={deleteTitle}
              aria-label={deleteTitle}
              className="btn btn-sm text-[color:var(--color-sig-text)]"
            >
              <IconTrash size={12} />
              <span>{t('common.delete')}</span>
            </button>
          )}
        </span>
      </div>

      {/* A table needs the whole width of the row: an eight-column register in a quarter of a
          panel shows two and a half columns. Its crop here is the card's reference; the real work
          is done in the work view, which opens separately. */}
      <div className={wide ? 'flex min-w-0 flex-col gap-2' : 'flex min-w-0 items-start gap-3'}>
        <figure
          onClick={(e) => onSelect?.({ toggle: e.ctrlKey || e.metaKey, range: e.shiftKey })}
          className={`m-0 shrink-0 ${wide ? 'max-h-32 w-full overflow-hidden' : 'w-1/4'} ${onSelect ? 'cursor-pointer' : ''}`}
        >
          {cropUrl ? (
            <img
              data-fade
              src={cropUrl}
              alt={cropAlt}
              loading="lazy"
              className={`w-full rounded-sm border border-[color:var(--color-rule)] bg-[color:var(--color-table)] object-contain ${wide ? 'max-h-32 object-top' : ''}`}
            />
          ) : (
            <p className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[11px] text-[color:var(--color-ink-2)]">
              {cropUnsavedHint}
            </p>
          )}
        </figure>
        <div className="min-w-0 flex-1">{children}</div>
      </div>
      {detail}
      {footer}
    </li>
  )
}

/** `model:ocria-1:official` → `ocria-1`; every other automatic origin stays "OCR". */
export function defaultSourceName(source: string): string {
  const [kind, model] = source.split(':')
  if (kind !== 'model' || !model) return 'OCR'
  // A fine-tuned checkpoint is served by its path: the run names it, the folders do not.
  return /\/runs\/([^/]+)\//.exec(model)?.[1] ?? model.split('/').pop() ?? model
}

const EMPTY_TAGS: BlockTag[] = []
const EMPTY_COMMENTS: BlockComment[] = []
const EMPTY_DRAFTS: PrefillDraft[] = []

type ActiveTextareaTarget =
  | { el: HTMLTextAreaElement; kind: 'block'; id: string }
  | { el: HTMLTextAreaElement; kind: 'draft'; serverId: number }

interface BlockRowProps {
  block: DisplayBlock
  order: number
  canMoveUp: boolean
  canMoveDown: boolean
  selected: boolean
  isPrimarySelected: boolean
  color?: string
  labels: LabelDef[]
  onLabel: (id: string, label: string) => void
  onContent: (id: string, content: string) => void
  onConfirmed: (id: string, confirmed: boolean) => void
  onDelete: (id: string) => void
  /** Set on the rows of a multiple selection: keyboard Delete removes all of it. */
  onDeleteSelection?: () => void
  onSelect: (
    id: string | null,
    opts?: { toggle?: boolean; range?: boolean; orderedIds?: string[] },
  ) => void
  orderedIds: string[]
  canMerge: boolean
  onMergeBlocks?: () => void
  onMove?: (id: string, dir: -1 | 1) => void
  onUpdateBlock?: (id: string, points: Pt[], opts?: UpdateBlockOptions) => void
  splitAxis?: SplitAxis
  onSplitAxisChange?: (axis: SplitAxis) => void
  onSplitBlock?: (id: string, axis: SplitAxis, cutCoord: number) => boolean
  onAnnounce?: (message: string) => void
  canvasImageSize?: { w: number; h: number } | null
  pageId?: number | null
  pageTitle?: string
  pageImageUrl?: string | null
  pageImageSize?: { w: number; h: number } | null
  projectId?: number
  canEdit: boolean
  onSaveTable: (serverId: number, grid: TableGrid) => Promise<string>
  tableVersion: number
  tableRedetect: ContentPaneProps['tableRedetect']
  onDismissRedetect?: () => void
  onRedetectNow?: (serverId: number) => void
  activeFontSize: number
  textDirection: TextDirection
  activeTextareaRef: RefObject<ActiveTextareaTarget | null>
  sourceLabel?: (source: string) => string
  commentsExpanded: boolean
  onToggleComments: (blockId: string, current: boolean) => void
  onCreateTag?: ContentPaneProps['onCreateTag']
  onUpdateTag?: ContentPaneProps['onUpdateTag']
  onDeleteTag?: ContentPaneProps['onDeleteTag']
  onCreateComment?: ContentPaneProps['onCreateComment']
  onToggleCommentResolved?: ContentPaneProps['onToggleCommentResolved']
  onDeleteComment?: ContentPaneProps['onDeleteComment']
  consensusRow?: NonNullable<ContentPaneProps['consensus']>['row']
}

const BlockRow = memo(function BlockRow({
  block,
  order,
  canMoveUp,
  canMoveDown,
  selected,
  isPrimarySelected,
  color,
  labels,
  onLabel,
  onContent,
  onConfirmed,
  onDelete,
  onDeleteSelection,
  onSelect,
  orderedIds,
  canMerge,
  onMergeBlocks,
  onMove,
  onUpdateBlock,
  splitAxis,
  onSplitAxisChange,
  onSplitBlock,
  onAnnounce,
  canvasImageSize,
  pageId,
  pageTitle,
  pageImageUrl,
  pageImageSize,
  projectId,
  canEdit,
  onSaveTable,
  tableVersion,
  tableRedetect,
  onDismissRedetect,
  onRedetectNow,
  activeFontSize,
  textDirection,
  activeTextareaRef,
  sourceLabel,
  commentsExpanded,
  onToggleComments,
  onCreateTag,
  onUpdateTag,
  onDeleteTag,
  onCreateComment,
  onToggleCommentResolved,
  onDeleteComment,
  consensusRow,
}: BlockRowProps) {
  const { t, tn } = useI18n()
  const isTable = block.label === 'Table'
  const noContent = NO_CONTENT_LABELS.has(block.label)
  const verdict = consensusRow?.(block.id)
  const blockTags = block.tags ?? EMPTY_TAGS
  const blockComments = block.comments ?? EMPTY_COMMENTS
  const openCommentCount = blockComments.filter((c) => !c.resolved).length
  const sourceName = (source: string) => sourceLabel?.(source) ?? defaultSourceName(source)

  const commentToggleBtn = onCreateComment ? (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        if (!selected) onSelect(block.id)
        onToggleComments(block.id, commentsExpanded)
      }}
      aria-expanded={commentsExpanded}
      aria-label={t('comments.toggleAria')}
      className={
        openCommentCount > 0
          ? 'inline-flex min-h-6 min-w-6 items-center justify-center gap-1 rounded border border-amber-500/40 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100'
          : 'inline-flex min-h-6 min-w-6 items-center justify-center gap-1 rounded border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-1.5 py-0.5 text-[11px] text-[color:var(--color-ink-3)] hover:text-[color:var(--color-ink)]'
      }
    >
      <span aria-hidden="true">💬</span>
      {openCommentCount > 0
        ? tn('comments.badge', openCommentCount)
        : blockComments.length > 0
          ? blockComments.length
          : ''}
    </button>
  ) : undefined

  return (
    <RowShell
      id={block.id}
      order={order}
      label={block.label}
      color={color}
      labels={labels}
      onLabel={(label) => onLabel(block.id, label)}
      badge={
        block.prefill && !block.confirmed
          ? {
              text: sourceName(block.prefill),
              title: t('layers.prefillTitle', { source: block.prefill }),
            }
          : undefined
      }
      collapsed={block.confirmed && !selected && !isTable && !verdict?.detail}
      chip={verdict?.chip}
      detail={verdict?.detail}
      headerAux={commentToggleBtn}
      footer={
        onCreateComment &&
        onToggleCommentResolved &&
        (blockComments.length > 0 || commentsExpanded) ? (
          <BlockComments
            comments={blockComments}
            open={commentsExpanded}
            onToggleOpen={() => onToggleComments(block.id, commentsExpanded)}
            onCreateComment={(body) => onCreateComment(block.id, body)}
            onToggleResolved={(commentId, resolved) =>
              onToggleCommentResolved(block.id, commentId, resolved)
            }
            onDeleteComment={
              onDeleteComment ? (commentId) => onDeleteComment(block.id, commentId) : undefined
            }
          />
        ) : undefined
      }
      preview={noContent ? '' : block.content.replace(/\s+/g, ' ')}
      previewDir={textDirection}
      confirmed={block.confirmed}
      onConfirmed={(v) => onConfirmed(block.id, v)}
      onDelete={() => onDelete(block.id)}
      onDeleteKey={onDeleteSelection}
      deleteTitle={t('inspector.deleteBlock')}
      selected={selected}
      onSelect={(opts) => {
        if (opts?.toggle || opts?.range) onSelect(block.id, { ...opts, orderedIds })
        else onSelect(block.id)
      }}
      onMergeSelected={canMerge && onMergeBlocks ? onMergeBlocks : undefined}
      onMove={onMove ? (dir) => onMove(block.id, dir) : undefined}
      canMoveUp={canMoveUp}
      canMoveDown={canMoveDown}
      rowAria={t('layers.blockAria', { n: order, label: labelName(block.label) })}
      cropUrl={block.serverId ? cropUrlFor(block.serverId, tableVersion) : null}
      cropAlt={t('content.cropAlt', { label: labelName(block.label) })}
      cropUnsavedHint={t('content.cropUnsaved')}
      wide={isTable}
    >
      {isTable ? (
        <>
          {tableRedetect && tableRedetect.serverId === block.serverId && (
            <RedetectNotice
              state={tableRedetect.state}
              message={tableRedetect.message}
              onRun={() => onRedetectNow?.(tableRedetect.serverId)}
              onDismiss={() => onDismissRedetect?.()}
            />
          )}
          <TableBlockEditor
            serverId={block.serverId}
            projectId={projectId}
            tableVersion={tableVersion}
            pageId={pageId ?? null}
            pageTitle={pageTitle}
            pageImageUrl={pageImageUrl ?? null}
            pageImageSize={pageImageSize ?? null}
            onSaveTable={onSaveTable}
            confirmed={block.confirmed}
            onConfirmed={(v) => onConfirmed(block.id, v)}
            canEdit={canEdit}
          />
        </>
      ) : noContent ? (
        <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('content.noContentBody')}</p>
      ) : (
        <TaggedTextEditor
          value={block.content}
          tags={blockTags}
          vkKind="block"
          vkId={block.id}
          fontSize={activeFontSize}
          dir={textDirection}
          onChange={(next) => onContent(block.id, next)}
          onFocus={(e) => {
            activeTextareaRef.current = {
              el: e.currentTarget,
              kind: 'block',
              id: block.id,
            }
            onSelect(block.id)
          }}
          placeholder={t('inspector.transcriptionPlaceholder')}
          ariaLabel={t('content.blockAria', { label: labelName(block.label) })}
          onCreateTag={onCreateTag ? (input) => onCreateTag(block.id, input) : undefined}
          onUpdateTag={
            onUpdateTag ? (tagId, patch) => onUpdateTag(block.id, tagId, patch) : undefined
          }
          onDeleteTag={onDeleteTag ? (tagId) => onDeleteTag(block.id, tagId) : undefined}
        />
      )}
      {isPrimarySelected &&
        onUpdateBlock &&
        canvasImageSize &&
        canvasImageSize.w > 0 &&
        canvasImageSize.h > 0 && (
          <BlockGeometryControls
            block={block}
            imageNatural={canvasImageSize}
            onUpdateBlock={onUpdateBlock}
            onAnnounce={onAnnounce}
            splitAxis={splitAxis}
            onSplitAxisChange={onSplitAxisChange}
            onSplitBlock={onSplitBlock}
          />
        )}
    </RowShell>
  )
})

interface ContentPaneProps {
  /** Confirmed blocks and hand-drawn blocks: those that also live on the canvas. */
  blocks: DisplayBlock[]
  /**
   * Prefill drafts not verified yet: they live only here, never on the canvas, until the user
   * confirms them.
   */
  drafts: PrefillDraft[]
  labels: LabelDef[]
  selectedId: string | null
  selectedIds?: string[]
  onSelect: (
    id: string | null,
    opts?: { toggle?: boolean; range?: boolean; orderedIds?: string[] },
  ) => void
  canMerge?: boolean
  selectionHasTable?: boolean
  onMergeBlocks?: () => void
  onContent: (id: string, content: string) => void
  onLabel: (id: string, label: string) => void
  onBulkLabel?: (ids: string[], label: string) => void
  onConfirmed: (id: string, confirmed: boolean) => void
  onBulkConfirmed?: (ids: string[], confirmed: boolean) => void
  onDelete: (id: string) => void
  onDeleteBlocks?: (ids: string[]) => void
  onSaveTable: (serverId: number, grid: TableGrid) => Promise<string>
  pageId?: number | null
  pageTitle?: string
  pageImageUrl?: string | null
  pageImageSize?: { w: number; h: number } | null
  /**
   * Version of the crop per block: it grows when the region changes, and forces grid and image to
   * be read again from the server.
   */
  tableVersions?: Record<number, number>
  /** Outcome of the re-detection that followed the last resize. */
  tableRedetect?: {
    serverId: number
    state: 'busy' | 'done' | 'stale' | 'error'
    message?: string
  } | null
  onDismissRedetect?: () => void
  onRedetectNow?: (serverId: number) => void
  onDraftContent: (serverId: number, content: string) => void
  /**
   * Change a draft's class: drafts live only here, so their label is governed from here (not from
   * the canvas).
   */
  onDraftLabel?: (serverId: number, label: string) => void
  onDraftGrid: (serverId: number, grid: TableGrid) => void
  onSaveDraftGrid: (serverId: number, grid: TableGrid) => Promise<string>
  onDraftConfirmed: (serverId: number, confirmed: boolean) => void
  onConfirmAllDrafts?: () => Promise<void> | void
  onDraftReject: (serverId: number) => void
  /** Reading order: governed by the rows, not by a second list. */
  onMove?: (id: string, dir: -1 | 1) => void
  /** Geometry updates routed through `onUpdateBlock` (display coordinates). */
  onUpdateBlock?: (id: string, points: Pt[], opts?: UpdateBlockOptions) => void
  /** Split orientation and split action shared with `StudioCanvas`. */
  splitAxis?: SplitAxis
  onSplitAxisChange?: (axis: SplitAxis) => void
  onSplitBlock?: (id: string, axis: SplitAxis, cutCoord: number) => boolean
  /** Preview canvas dimensions for clamping block geometry edits. */
  canvasImageSize?: { w: number; h: number } | null
  onReorderReset?: () => void
  colorFor?: (label: string) => string
  /** It serves only to open the project's rules: nothing is annotated here. */
  projectId?: number
  /** Whether the current user can edit project-level settings (defaults to true). */
  canEdit?: boolean
  liveOutput?: LivePrefillOutput | null
  /** Active model: it serves to say which classes it already knows (badge). */
  activeAdapterId?: string | null
  /** The classes panel has saved: the caller realigns the taxonomy. */
  onLabelsSaved?: (labels: LabelDef[]) => void
  /**
   * Present while the model writes: the live output is above the list and the blocks arrive
   * BELOW, live, without covering anything.
   */
  working: {
    engine: string
    startedAt: number
    blocks: number
    last: string | null
    output?: LivePrefillOutput | null
  } | null
  /**
   * Readable name of a draft's origin: the model that wrote it (default: the served name, or
   * "OCR").
   */
  sourceLabel?: (source: string) => string
  /** Model comparison: a head above the rows, a verdict in each row, and the areas only the models read below. */
  consensus?: {
    summary: React.ReactNode
    /** Row id: a block's client id, or `draft-<serverId>`. */
    row: (rowId: string) => { chip: React.ReactNode; detail: React.ReactNode | null } | null
    footer: React.ReactNode
  }
  /** Transcription textarea font size in px (11–20). Falls back to persisted display settings. */
  fontSize?: number
  onFontSizeChange?: (size: number) => void
  /** Transcription text direction (`auto`, `ltr`, or `rtl`). Falls back to persisted display settings. */
  textDirection?: TextDirection
  onTextDirectionChange?: (dir: TextDirection) => void
  /** Standoff inline tags & per-block editorial comments. */
  onCreateTag?: (blockId: string, input: BlockTagCreateInput) => Promise<unknown>
  onUpdateTag?: (
    blockId: string,
    tagId: number,
    patch: { tag_type?: BlockTagType; attrs?: Record<string, string> },
  ) => Promise<unknown>
  onDeleteTag?: (blockId: string, tagId: number) => Promise<unknown>
  onCreateComment?: (blockId: string, body: string) => Promise<unknown>
  onToggleCommentResolved?: (
    blockId: string,
    commentId: number,
    resolved: boolean,
  ) => Promise<unknown>
  onDeleteComment?: (blockId: string, commentId: number) => Promise<unknown>
}

export default function ContentPane({
  blocks,
  drafts,
  labels,
  selectedId,
  selectedIds,
  onSelect,
  canMerge = false,
  selectionHasTable = false,
  onMergeBlocks,
  onContent,
  onLabel,
  onBulkLabel,
  onConfirmed,
  onBulkConfirmed,
  onDelete,
  onDeleteBlocks,
  onSaveTable,
  pageId,
  pageTitle,
  pageImageUrl,
  pageImageSize,
  tableVersions,
  tableRedetect,
  onDismissRedetect,
  onRedetectNow,
  onDraftContent,
  onDraftLabel,
  onDraftGrid,
  onSaveDraftGrid,
  onDraftConfirmed,
  onConfirmAllDrafts,
  onDraftReject,
  onMove,
  onUpdateBlock,
  splitAxis,
  onSplitAxisChange,
  onSplitBlock,
  canvasImageSize,
  onReorderReset,
  colorFor,
  projectId,
  canEdit = true,
  liveOutput,
  activeAdapterId,
  onLabelsSaved,
  working,
  consensus,
  sourceLabel,
  fontSize,
  onFontSizeChange,
  textDirection,
  onTextDirectionChange,
  onCreateTag,
  onUpdateTag,
  onDeleteTag,
  onCreateComment,
  onToggleCommentResolved,
  onDeleteComment,
}: ContentPaneProps) {
  const { t, tn } = useI18n()
  const announce = useLiveAnnounce()
  const display = useDisplaySettings()
  const activeFontSize = fontSize ?? display.settings.fontSize
  const setFontSize = (next: number) => {
    const clamped = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, next))
    if (onFontSizeChange) onFontSizeChange(clamped)
    else display.update({ fontSize: clamped })
  }
  const activeTextDirection = textDirection ?? display.settings.textDirection
  const setTextDirection = (next: TextDirection) => {
    if (onTextDirectionChange) onTextDirectionChange(next)
    else display.update({ textDirection: next })
  }
  const sourceName = (source: string) => sourceLabel?.(source) ?? defaultSourceName(source)
  // Rows that change place glide (see lib/motion.ts).
  const listRef = useRef<HTMLUListElement>(null)
  const [rulesInlineOpen, setRulesInlineOpen] = useState(false)
  const [confirmingAllDrafts, setConfirmingAllDrafts] = useState(false)
  const [labelsOpen, setLabelsOpen] = useState(false)
  const [hintOpen, setHintOpen] = useState(false)
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const [keyboardDialogOpen, setKeyboardDialogOpen] = useState(false)
  const { keyboard, saveKeyboard } = useVirtualKeyboard(projectId)
  const [openComments, setOpenComments] = useState<Record<string, boolean>>({})
  const [announcement, setAnnouncement] = useState('')

  const isCommentsOpen = (blockId: string, count: number, isSelected: boolean) =>
    openComments[blockId] ?? (isSelected && count > 0)
  const toggleComments = useCallback(
    (blockId: string, current: boolean) =>
      setOpenComments((prev) => ({ ...prev, [blockId]: !current })),
    [],
  )

  const activeTextareaRef = useRef<ActiveTextareaTarget | null>(null)
  const latestCallbacksRef = useRef({ onContent, onDraftContent, keyboard })
  latestCallbacksRef.current = { onContent, onDraftContent, keyboard }

  const insertIntoActiveTextarea = useCallback((text: string) => {
    let target = activeTextareaRef.current
    if (
      (!target || !target.el.isConnected) &&
      document.activeElement instanceof HTMLTextAreaElement
    ) {
      const el = document.activeElement
      const kind = el.dataset.vkKind
      const id = el.dataset.vkId
      if (kind === 'block' && id) {
        target = { el, kind: 'block', id }
      } else if (kind === 'draft' && id) {
        target = { el, kind: 'draft', serverId: Number(id) }
      }
    }
    if (!target || !target.el.isConnected) return
    const { el } = target
    const { nextValue, caret } = insertAtTextareaCaret(el, text)
    if (target.kind === 'block') {
      latestCallbacksRef.current.onContent(target.id, nextValue)
    } else {
      latestCallbacksRef.current.onDraftContent(target.serverId, nextValue)
    }
    const restoreCaret = () => {
      if (!el.isConnected) return
      if (document.activeElement !== el) el.focus()
      try {
        el.setSelectionRange(caret, caret)
      } catch {
        /* ignore if textarea cannot accept selection */
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(restoreCaret)
    } else {
      queueMicrotask(restoreCaret)
    }
  }, [])

  // Alt+<key> virtual keyboard shortcuts while typing in a ContentPane textarea.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return
      const target = activeTextareaRef.current
      if (!target || document.activeElement !== target.el) return
      const groups = latestCallbacksRef.current.keyboard.groups
      for (const group of groups) {
        for (const keyItem of group.keys) {
          if (matchesAltShortcut(event, keyItem.shortcut)) {
            event.preventDefault()
            event.stopPropagation()
            insertIntoActiveTextarea(keyItem.value)
            return
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [insertIntoActiveTextarea])

  // The drafts already confirmed have already reappeared among the blocks after the reload from
  // the server: only those still to review stay here, otherwise the same transcription would
  // appear twice.
  const confirmedServerIds = useMemo(
    () => new Set(blocks.map((b) => b.serverId).filter((x): x is number => x != null)),
    [blocks],
  )
  const pendingDrafts = useMemo(
    () =>
      drafts.length === 0
        ? EMPTY_DRAFTS
        : drafts.filter((d) => !confirmedServerIds.has(d.serverId)),
    [drafts, confirmedServerIds],
  )

  const sortedBlocks = useMemo(
    () =>
      [...blocks].sort(
        (a, b) => (a.orderIdx ?? Number.MAX_SAFE_INTEGER) - (b.orderIdx ?? Number.MAX_SAFE_INTEGER),
      ),
    [blocks],
  )
  const orderedIdsRef = useRef<string[]>([])
  const orderedIds = useMemo(() => {
    const next = sortedBlocks.map((b) => b.id)
    const prev = orderedIdsRef.current
    if (prev.length === next.length && prev.every((id, i) => id === next[i])) {
      return prev
    }
    orderedIdsRef.current = next
    return next
  }, [sortedBlocks])
  const effectiveSelectedIds = useMemo(
    () => (selectedIds && selectedIds.length > 0 ? selectedIds : selectedId ? [selectedId] : []),
    [selectedId, selectedIds],
  )
  const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds])
  const flipOrderKey = useMemo(
    () => [...orderedIds, ...pendingDrafts.map((d) => `draft-${d.serverId}`)].join('\0'),
    [orderedIds, pendingDrafts],
  )
  useFlipList(listRef, flipOrderKey)
  const selectedBlocks = sortedBlocks.filter((b) => selectedSet.has(b.id))
  const isMultiSelect = selectedBlocks.length >= 2
  const bulkSelectedIds = selectedBlocks.map((b) => b.id)
  const bulkUniqueLabels = new Set(selectedBlocks.map((b) => b.label))
  const bulkSharedLabel = bulkUniqueLabels.size === 1 ? selectedBlocks[0].label : ''
  const bulkAllConfirmed = isMultiSelect && selectedBlocks.every((b) => b.confirmed)
  const bulkClassOptions = [
    ...(bulkSharedLabel
      ? []
      : [{ value: '', label: t('annotate.bulkClassMixed'), disabled: true }]),
    ...labels.map((l) => ({
      value: l.name,
      label: labelName(l.name),
    })),
  ]
  const bulkDeleteRef = useRef(() => {})
  bulkDeleteRef.current = () => {
    if (onDeleteBlocks) onDeleteBlocks(bulkSelectedIds)
    else for (const id of bulkSelectedIds) onDelete(id)
  }
  // Stable, so that the memoised rows do not render again at every keystroke.
  const deleteSelection = useCallback(() => bulkDeleteRef.current(), [])

  // Follows the selection made on the canvas: the corresponding row comes into view.
  useEffect(() => {
    if (!selectedId) return
    document.getElementById(`content-row-${selectedId}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedId])

  const total = sortedBlocks.length + pendingDrafts.length
  const stream = working?.output ?? liveOutput ?? null
  const empty = total === 0

  return (
    <Module
      tab={t('content.paneTab')}
      flush
      aux={
        <>
          <span
            className="mono text-[11px] text-[color:var(--color-ink-3)]"
            title={onMove ? t('layers.keys') : undefined}
          >
            {tn('content.blocksCount', total)}
          </span>
          <div
            role="group"
            aria-label={t('display.fontSizeAria')}
            className="inline-flex items-center overflow-hidden rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
          >
            <button
              type="button"
              className="btn btn-sm rounded-none border-0 border-r border-[color:var(--color-rule)] px-1.5"
              aria-label={t('display.fontSizeDecrease')}
              title={t('display.fontSizeDecrease')}
              disabled={activeFontSize <= FONT_SIZE_MIN}
              onClick={() => setFontSize(activeFontSize - 1)}
            >
              <IconMinus size={11} />
            </button>
            <span
              className="mono px-1.5 text-[11px] text-[color:var(--color-ink)]"
              data-testid="font-size-value"
            >
              {activeFontSize}px
            </span>
            <button
              type="button"
              className="btn btn-sm rounded-none border-0 border-l border-[color:var(--color-rule)] px-1.5"
              aria-label={t('display.fontSizeIncrease')}
              title={t('display.fontSizeIncrease')}
              disabled={activeFontSize >= FONT_SIZE_MAX}
              onClick={() => setFontSize(activeFontSize + 1)}
            >
              <IconPlus size={11} />
            </button>
          </div>
          <div
            role="group"
            aria-label={t('display.textDirectionAria')}
            className="inline-flex items-center overflow-hidden rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
          >
            {TEXT_DIRECTION_OPTIONS.map((option, idx) => {
              const active = activeTextDirection === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setTextDirection(option.value)}
                  className={`btn btn-sm rounded-none border-0 px-1.5 ${
                    idx > 0 ? 'border-l border-[color:var(--color-rule)]' : ''
                  } ${
                    active
                      ? '!bg-[color:var(--color-sig-wash)] font-semibold !text-[color:var(--color-sig-text)]'
                      : ''
                  }`}
                >
                  {t(option.labelKey)}
                </button>
              )
            })}
          </div>
          {projectId != null && (
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={rulesInlineOpen}
              aria-label={t('content.rulesInlineToggle')}
              onClick={() => setRulesInlineOpen((v) => !v)}
            >
              {t('content.rulesInline')}
            </button>
          )}
          <button
            type="button"
            className={`btn btn-sm ${keyboardOpen ? 'btn-primary' : ''}`}
            aria-pressed={keyboardOpen}
            aria-expanded={keyboardOpen}
            aria-label={t('virtualKeyboard.toggleAria')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setKeyboardOpen((v) => !v)}
          >
            <IconKeyboard size={12} />
            {t('virtualKeyboard.toggle')}
          </button>
          <Menu label={t('work.contentOptions')}>
            {onReorderReset && !empty && (
              <button
                type="button"
                aria-label={t('layers.renumber')}
                onClick={onReorderReset}
                className="menu-item"
                title={t('layers.renumberTitle')}
              >
                {t('layers.renumber')}
              </button>
            )}
            <button
              type="button"
              aria-label={t('virtualKeyboard.menuItem')}
              onClick={() => setKeyboardDialogOpen(true)}
              className="menu-item"
            >
              {t('virtualKeyboard.menuItem')}
            </button>
            {projectId != null && (
              <button
                type="button"
                aria-label={t('labels.tab')}
                onClick={() => setLabelsOpen(true)}
                className="menu-item"
              >
                {t('labels.tab')}
              </button>
            )}
            {projectId != null && (
              <button
                type="button"
                aria-label={t('tableHint.tab')}
                onClick={() => setHintOpen(true)}
                className="menu-item"
              >
                {t('tableHint.tab')}
              </button>
            )}
          </Menu>
        </>
      }
    >
      {isMultiSelect && (
        <div
          role="toolbar"
          aria-label={t('annotate.bulkActions')}
          data-testid="content-bulk-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-1.5"
        >
          <span className="mono text-[11px] font-medium text-[color:var(--color-ink-2)]">
            {t('annotate.bulkActions')} ·{' '}
            {t('annotate.selectedCount', { n: selectedBlocks.length })}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {labels.length > 0 && (
              <Select
                value={bulkSharedLabel}
                onChange={(nextLabel) => {
                  if (!nextLabel) return
                  if (onBulkLabel) {
                    onBulkLabel(bulkSelectedIds, nextLabel)
                  } else {
                    for (const id of bulkSelectedIds) onLabel(id, nextLabel)
                  }
                  announce(
                    t('canvas.announceBlocksLabelChanged', {
                      label: labelName(nextLabel),
                      n: bulkSelectedIds.length,
                    }),
                  )
                }}
                ariaLabel={t('annotate.bulkClassAria')}
                title={t('annotate.bulkClassAria')}
                className="fld !h-7 !w-auto !py-0 text-[12px]"
                options={bulkClassOptions}
              />
            )}
            <button
              type="button"
              onClick={() => {
                const nextConfirmed = !bulkAllConfirmed
                if (onBulkConfirmed) {
                  onBulkConfirmed(bulkSelectedIds, nextConfirmed)
                } else {
                  for (const id of bulkSelectedIds) onConfirmed(id, nextConfirmed)
                }
                announce(
                  t(
                    nextConfirmed
                      ? 'canvas.announceBlocksConfirmed'
                      : 'canvas.announceBlocksUnconfirmed',
                    { n: bulkSelectedIds.length },
                  ),
                )
              }}
              aria-pressed={bulkAllConfirmed}
              className="btn btn-sm"
            >
              <IconCheck size={12} />
              <span>
                {bulkAllConfirmed ? t('annotate.bulkUnconfirm') : t('annotate.bulkConfirm')}
              </span>
            </button>
            {onMergeBlocks && (
              <button
                type="button"
                onClick={() => {
                  onMergeBlocks()
                  announce(t('canvas.announceBlocksMerged', { n: bulkSelectedIds.length }))
                }}
                disabled={!canMerge}
                title={selectionHasTable ? t('annotate.mergeNoTable') : t('annotate.merge')}
                className="btn btn-sm"
              >
                <IconMerge size={12} />
                <span>{t('annotate.mergeCount', { n: bulkSelectedIds.length })}</span>
              </button>
            )}
            <button
              type="button"
              onClick={deleteSelection}
              aria-label={t('annotate.bulkDeleteAria', { n: bulkSelectedIds.length })}
              title={t('annotate.bulkDeleteAria', { n: bulkSelectedIds.length })}
              className="btn btn-sm text-[color:var(--color-sig-text)]"
            >
              <IconTrash size={12} />
              <span>{t('common.delete')}</span>
            </button>
          </div>
        </div>
      )}

      {consensus?.summary}

      {rulesInlineOpen && projectId != null && (
        <div className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2.5">
          <ConventionsChecklist projectId={projectId} embedded />
        </div>
      )}

      {keyboardOpen && (
        <VirtualKeyboardStrip
          layout={keyboard}
          projectId={projectId}
          canEdit={canEdit}
          onInsert={insertIntoActiveTextarea}
          onCustomize={() => setKeyboardDialogOpen(true)}
        />
      )}

      {(working || stream?.text) && (
        <LiveStream working={working} text={stream?.text ?? ''} phase={stream?.phase} />
      )}

      {empty ? (
        <p className="p-3 text-[12px] text-[color:var(--color-ink-2)]">
          {t('content.emptyPageBody')}
        </p>
      ) : (
        <>
          {pendingDrafts.length > 0 && (
            <div
              data-testid="draft-review-bar"
              className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]/95 px-3 py-2 backdrop-blur-sm"
            >
              <div className="flex min-w-0 flex-col">
                <span className="text-[12px] font-semibold text-[color:var(--color-ink)]">
                  {tn('content.pendingDraftsCount', pendingDrafts.length)}
                </span>
                <span className="text-[11px] text-[color:var(--color-ink-2)]">
                  {t('content.draftConfirmAdvanceHint')}
                </span>
              </div>
              <button
                type="button"
                disabled={confirmingAllDrafts || !onConfirmAllDrafts}
                onClick={() => {
                  if (!onConfirmAllDrafts) return
                  setConfirmingAllDrafts(true)
                  void Promise.resolve(onConfirmAllDrafts()).finally(() =>
                    setConfirmingAllDrafts(false),
                  )
                }}
                className="btn btn-sm shrink-0"
              >
                {confirmingAllDrafts
                  ? t('content.confirmingAllDrafts')
                  : t('content.confirmAllDrafts')}
              </button>
            </div>
          )}
          <ul ref={listRef} className="cascade relative flex flex-col">
            {sortedBlocks.map((block, i) => {
              const selected = selectedSet.has(block.id)
              const commentsExpanded = isCommentsOpen(
                block.id,
                block.comments?.length ?? 0,
                selected,
              )
              const blockTableRedetect =
                tableRedetect && tableRedetect.serverId === block.serverId ? tableRedetect : null
              return (
                <BlockRow
                  key={block.id}
                  block={block}
                  order={i + 1}
                  canMoveUp={i > 0}
                  canMoveDown={i < sortedBlocks.length - 1}
                  selected={selected}
                  isPrimarySelected={selectedId === block.id}
                  color={colorFor?.(block.label)}
                  labels={labels}
                  onLabel={onLabel}
                  onContent={onContent}
                  onConfirmed={onConfirmed}
                  onDelete={onDelete}
                  onDeleteSelection={selected && isMultiSelect ? deleteSelection : undefined}
                  onSelect={onSelect}
                  orderedIds={orderedIds}
                  canMerge={canMerge}
                  onMergeBlocks={onMergeBlocks}
                  onMove={onMove}
                  onUpdateBlock={onUpdateBlock}
                  splitAxis={selectedId === block.id ? splitAxis : undefined}
                  onSplitAxisChange={onSplitAxisChange}
                  onSplitBlock={onSplitBlock}
                  onAnnounce={setAnnouncement}
                  canvasImageSize={canvasImageSize}
                  pageId={pageId}
                  pageTitle={pageTitle}
                  pageImageUrl={pageImageUrl}
                  pageImageSize={pageImageSize}
                  projectId={projectId}
                  canEdit={canEdit}
                  onSaveTable={onSaveTable}
                  tableVersion={block.serverId ? (tableVersions?.[block.serverId] ?? 0) : 0}
                  tableRedetect={blockTableRedetect}
                  onDismissRedetect={onDismissRedetect}
                  onRedetectNow={onRedetectNow}
                  activeFontSize={activeFontSize}
                  textDirection={activeTextDirection}
                  activeTextareaRef={activeTextareaRef}
                  sourceLabel={sourceLabel}
                  commentsExpanded={commentsExpanded}
                  onToggleComments={toggleComments}
                  onCreateTag={onCreateTag}
                  onUpdateTag={onUpdateTag}
                  onDeleteTag={onDeleteTag}
                  onCreateComment={onCreateComment}
                  onToggleCommentResolved={onToggleCommentResolved}
                  onDeleteComment={onDeleteComment}
                  consensusRow={consensus?.row}
                />
              )
            })}

            {pendingDrafts.map((draft, draftIndex) => {
              const isTable = draft.label === 'Table'
              const noContent = NO_CONTENT_LABELS.has(draft.label)
              const draftRowId = `draft-${draft.serverId}`
              const verdict = consensus?.row(draftRowId)
              const confirmAndAdvance = () => {
                const nextDraft =
                  pendingDrafts[draftIndex + 1] ?? pendingDrafts[draftIndex - 1] ?? null
                onDraftConfirmed(draft.serverId, true)
                if (nextDraft) {
                  const nextRowId = `draft-${nextDraft.serverId}`
                  onSelect(nextRowId)
                  const nextRow = document.getElementById(`content-row-${nextRowId}`)
                  const focusTarget =
                    nextRow?.querySelector<HTMLElement>('textarea') ??
                    nextRow?.querySelector<HTMLElement>('select, input, button')
                  focusTarget?.focus()
                }
              }
              return (
                <RowShell
                  key={draftRowId}
                  id={draftRowId}
                  order={null}
                  label={draft.label}
                  labels={labels}
                  onLabel={
                    onDraftLabel ? (label) => onDraftLabel(draft.serverId, label) : undefined
                  }
                  badge={{
                    text: draft.source ? sourceName(draft.source) : 'OCR',
                    title: draft.source
                      ? t('layers.prefillTitle', { source: draft.source })
                      : t('content.prefillDraftBody'),
                  }}
                  confirmed={draft.confirmed}
                  onConfirmed={(v) => onDraftConfirmed(draft.serverId, v)}
                  onConfirmAndAdvance={confirmAndAdvance}
                  onDelete={() => onDraftReject(draft.serverId)}
                  deleteTitle={t('content.rejectDraft')}
                  selected={selectedId === draftRowId || Boolean(verdict?.detail)}
                  onSelect={() => onSelect(draftRowId)}
                  chip={verdict?.chip}
                  detail={verdict?.detail}
                  rowAria={t('content.draftAria', { label: labelName(draft.label) })}
                  cropUrl={cropUrlFor(draft.serverId)}
                  cropAlt={t('content.cropAlt', { label: labelName(draft.label) })}
                  cropUnsavedHint={t('content.cropUnsaved')}
                  wide={isTable}
                >
                  {isTable ? (
                    <TableBlockEditor
                      serverId={draft.serverId}
                      projectId={projectId}
                      pageId={pageId ?? null}
                      pageTitle={pageTitle}
                      pageImageUrl={pageImageUrl ?? null}
                      pageImageSize={pageImageSize ?? null}
                      onSaveTable={(serverId, grid) => {
                        onDraftGrid(serverId, grid)
                        return onSaveDraftGrid(serverId, grid)
                      }}
                      confirmed={draft.confirmed}
                      onConfirmed={(v) => onDraftConfirmed(draft.serverId, v)}
                      canEdit={canEdit}
                    />
                  ) : noContent ? (
                    <p className="text-[12px] text-[color:var(--color-ink-2)]">
                      {t('content.noContentBody')}
                    </p>
                  ) : (
                    <textarea
                      value={draft.content}
                      dir={activeTextDirection}
                      data-vk-kind="draft"
                      data-vk-id={String(draft.serverId)}
                      onChange={(e) => onDraftContent(draft.serverId, e.target.value)}
                      onFocus={(e) => {
                        activeTextareaRef.current = {
                          el: e.currentTarget,
                          kind: 'draft',
                          serverId: draft.serverId,
                        }
                        onSelect(draftRowId)
                      }}
                      rows={Math.min(10, Math.max(3, draft.content.split('\n').length + 1))}
                      aria-label={t('content.draftAria', { label: labelName(draft.label) })}
                      className="fld resize-y font-mono leading-relaxed"
                      style={{ fontSize: `${activeFontSize}px` }}
                    />
                  )}
                </RowShell>
              )
            })}
          </ul>
        </>
      )}

      {consensus?.footer}

      {labelsOpen && projectId != null && (
        <Modal title={t('labels.tab')} wide onClose={() => setLabelsOpen(false)}>
          <LabelsEditor
            projectId={projectId}
            labels={labels}
            activeAdapterId={activeAdapterId}
            onSaved={(next) => onLabelsSaved?.(next)}
          />
        </Modal>
      )}

      {hintOpen && projectId != null && (
        <Modal title={t('tableHint.tab')} onClose={() => setHintOpen(false)}>
          <TableHintEditor projectId={projectId} />
        </Modal>
      )}

      {keyboardDialogOpen && (
        <VirtualKeyboardDialog
          projectId={projectId}
          layout={keyboard}
          canEdit={canEdit}
          onSave={saveKeyboard}
          onClose={() => setKeyboardDialogOpen(false)}
        />
      )}

      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>
    </Module>
  )
}
