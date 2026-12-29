/**
 * The bar above the canvas: on the left how to draw, on the right what comes next.
 *
 * A single row: what every page needs is in view (tools, recognise, comparison); the rest — new
 * class, reading flow, manual save, start over — is in "More", written in full and one click
 * away. The bar tightens the details by degrees (`useFitOneRow`, levels in index.css); when the
 * space is no longer enough, the actions on the right wrap one at a time. They are direct
 * children of the bar — their container is `display: contents` — and the `mr-auto` on the last
 * control on the left keeps them on the right, with `justify-end` aligning them right on the next
 * row too.
 */
import { memo, useRef } from 'react'
import {
  IconCheck,
  IconCompare,
  IconFlow,
  IconHand,
  IconMerge,
  IconPlus,
  IconPolygon,
  IconPrefill,
  IconRectangle,
  IconSave,
  IconSelect,
  IconSplit,
  IconTrash,
} from '../../app/icons'
import type { LiveParticipant } from '../../app/live'
import { Menu, Select } from '../../app/ui'
import { tn, useI18n } from '../../i18n'
import { labelName } from '../../i18n/labelName'
import { initialsOf } from '../../lib/avatar'
import { useFitOneRow } from '../../lib/fitRow'
import type { LabelDef } from '../../lib/types'
import type { SplitAxis, Tool } from '../types'
import type { DisplaySettings } from '../useDisplaySettings'
import { useStudioShortcuts } from '../useStudioShortcuts'
import DisplayControlsPopover from './DisplayControlsPopover'

const TOOLS = [
  { id: 'select', labelKey: 'annotate.select', key: 'V', Icon: IconSelect },
  { id: 'rect', labelKey: 'annotate.rect', key: 'R', Icon: IconRectangle },
  { id: 'polygon', labelKey: 'annotate.polygon', key: 'P', Icon: IconPolygon },
  { id: 'split', labelKey: 'annotate.split', key: 'S', Icon: IconSplit },
  { id: 'pan', labelKey: 'annotate.pan', key: 'H', Icon: IconHand },
] as const

const MAX_AVATARS = 4

export interface StudioToolbarProps {
  /** The open page: null disables what acts on it. */
  pageId: number | null
  tool: Tool
  onTool: (tool: Tool) => void
  splitAxis?: SplitAxis
  onSplitAxis?: (axis: SplitAxis) => void
  /** Insert a default centered rectangle block without dragging on the canvas. */
  onNewBlock?: () => void
  /** True when drawing a polygon with at least 3 vertices that can be closed. */
  canFinishPolygon?: boolean
  onFinishPolygon?: () => void
  selectedCount?: number
  canMerge?: boolean
  selectionHasTable?: boolean
  onMerge?: () => void
  labels: LabelDef[]
  activeLabel: string
  onActiveLabel: (label: string) => void
  peers: LiveParticipant[]
  /** A page is being opened. */
  navBusy: boolean
  prefillBusy: boolean
  transformOpen: boolean
  onTransform: () => void
  onPrefill: () => void
  onStopPrefill: () => void
  consensusOn: boolean
  onConsensus: () => void
  showFlow: boolean
  onShowFlow: () => void
  onNewLabel: () => void
  onSave: () => void
  /** The page has something to clear. */
  canClear: boolean
  onClear: () => void
  display?: {
    settings: DisplaySettings
    onChange: (patch: Partial<DisplaySettings>) => void
    onReset: () => void
  }
}

const StudioToolbar = memo(function StudioToolbar(p: StudioToolbarProps) {
  const { t } = useI18n()
  const { mode: shortcutMode } = useStudioShortcuts()
  const barRef = useRef<HTMLDivElement>(null)
  useFitOneRow(barRef, 5, [
    t,
    p.tool,
    p.splitAxis,
    p.canFinishPolygon,
    p.selectedCount,
    p.canMerge,
    p.pageId,
    p.prefillBusy,
    p.labels.length,
    shortcutMode,
  ])
  const drawing = p.tool === 'rect' || p.tool === 'polygon'
  const splitting = p.tool === 'split'
  const off = p.pageId == null || p.prefillBusy
  const selectedCount = p.selectedCount ?? 0
  const mergeKeyLabel =
    shortcutMode === 'disabled' ? null : shortcutMode === 'modifier' ? 'Alt+M' : 'M'
  const mergeTitle =
    selectedCount < 2
      ? t('annotate.mergeNeedTwo')
      : p.selectionHasTable
        ? t('annotate.mergeNoTable')
        : mergeKeyLabel
          ? t('annotate.mergeTitle', { key: mergeKeyLabel })
          : t('annotate.merge')
  const xKeyLabel = shortcutMode === 'disabled' ? null : shortcutMode === 'modifier' ? 'Alt+X' : 'X'

  return (
    <div
      ref={barRef}
      className="studio-bar flex flex-wrap items-start justify-end gap-2 border-b border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] px-2 py-1.5"
    >
      <div
        className="flex overflow-hidden rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
        role="toolbar"
        aria-label={t('annotate.toolsAria')}
      >
        {TOOLS.map((tool) => {
          const on = p.tool === tool.id
          const keyLabel =
            shortcutMode === 'disabled'
              ? null
              : shortcutMode === 'modifier'
                ? `Alt+${tool.key}`
                : tool.key
          const toolLabel = t(tool.labelKey)
          return (
            <button
              key={tool.id}
              type="button"
              onClick={() => p.onTool(tool.id)}
              aria-pressed={on}
              aria-keyshortcuts={keyLabel ?? undefined}
              title={
                keyLabel ? t('annotate.toolTitle', { tool: toolLabel, key: keyLabel }) : toolLabel
              }
              className={`btn whitespace-nowrap rounded-none border-0 border-r border-[color:var(--color-rule)] last:border-r-0 ${
                on ? 'btn-active' : ''
              }`}
            >
              <tool.Icon size={13} />
              <span className="tb-label">{toolLabel}</span>
              {keyLabel && (
                <span
                  aria-hidden="true"
                  className={`tb-key mono text-2xs ${on ? 'text-white/70' : 'text-[color:var(--color-ink-3)]'}`}
                >
                  {keyLabel}
                </span>
              )}
            </button>
          )
        })}
      </div>
      {splitting && p.onSplitAxis && (
        <div
          className="flex overflow-hidden rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
          role="group"
          aria-label={t('annotate.splitAxisAria')}
        >
          {(['horizontal', 'vertical'] as const).map((axis) => {
            const active = (p.splitAxis ?? 'horizontal') === axis
            const axisLabel = t(
              axis === 'horizontal' ? 'annotate.splitHorizontal' : 'annotate.splitVertical',
            )
            return (
              <button
                key={axis}
                type="button"
                onClick={() => p.onSplitAxis?.(axis)}
                aria-pressed={active}
                title={
                  xKeyLabel
                    ? t('annotate.splitAxisTitle', { axis: axisLabel, key: xKeyLabel })
                    : axisLabel
                }
                className={`btn whitespace-nowrap rounded-none border-0 border-r border-[color:var(--color-rule)] last:border-r-0 ${
                  active
                    ? 'bg-[color:var(--color-fill-2)] font-semibold text-[color:var(--color-ink)]'
                    : 'text-[color:var(--color-ink-2)]'
                }`}
              >
                <span>{axisLabel}</span>
              </button>
            )
          })}
        </div>
      )}
      {p.onNewBlock && (
        <button
          type="button"
          onClick={p.onNewBlock}
          disabled={off}
          title={t('canvas.newBlockTitle')}
          className="btn whitespace-nowrap"
        >
          <IconPlus size={12} />
          <span className="tb-label">{t('canvas.newBlock')}</span>
        </button>
      )}
      {p.tool === 'polygon' && p.canFinishPolygon && p.onFinishPolygon && (
        <button
          type="button"
          onClick={p.onFinishPolygon}
          disabled={off}
          title={t('canvas.finishPolygonTitle')}
          className="btn btn-primary whitespace-nowrap"
        >
          <IconCheck size={12} />
          <span>{t('canvas.finishPolygon')}</span>
        </button>
      )}
      {p.onMerge && (
        <button
          type="button"
          onClick={p.onMerge}
          disabled={off || !p.canMerge}
          aria-keyshortcuts={mergeKeyLabel ?? undefined}
          title={mergeTitle}
          className={`btn whitespace-nowrap ${!drawing ? 'mr-auto' : ''}`}
        >
          <IconMerge size={12} />
          <span className="tb-label">
            {selectedCount >= 2
              ? t('annotate.mergeCount', { n: selectedCount })
              : t('annotate.merge')}
          </span>
          {mergeKeyLabel && (
            <span
              aria-hidden="true"
              className="tb-key mono text-2xs text-[color:var(--color-ink-3)]"
            >
              {mergeKeyLabel}
            </span>
          )}
        </button>
      )}
      <div className={drawing ? 'mr-auto' : p.onMerge ? 'hidden' : 'mr-auto invisible'}>
        <Select
          value={p.activeLabel}
          onChange={p.onActiveLabel}
          disabled={!drawing}
          ariaLabel={t('inspector.class')}
          title={t('inspector.class')}
          className="fld !w-auto"
          options={p.labels.map((l) => ({
            value: l.name,
            label: labelName(l.name),
          }))}
        />
      </div>
      <div className="contents">
        <Peers peers={p.peers} />
        {p.prefillBusy && (
          <button
            type="button"
            onClick={p.onStopPrefill}
            className="btn btn-danger"
            aria-label={t('annotate.stopInference')}
          >
            {t('annotate.stopInference')}
          </button>
        )}
        {p.display && (
          <DisplayControlsPopover
            settings={p.display.settings}
            onChange={p.display.onChange}
            onReset={p.display.onReset}
            disabled={p.pageId == null}
          />
        )}
        <button
          type="button"
          className={`btn ${p.transformOpen ? 'border-[color:var(--color-sig)]/40 bg-[color:var(--color-sig-wash)] text-[color:var(--color-sig-text)]' : ''}`}
          aria-pressed={p.transformOpen}
          disabled={off || p.navBusy}
          onClick={p.onTransform}
        >
          <IconCompare size={12} />
          <span>{t('annotate.transformOpen')}</span>
        </button>
        <button type="button" className="btn" disabled={off || p.navBusy} onClick={p.onPrefill}>
          <IconPrefill size={12} />
          {t('work.recognize')}
        </button>
        <button
          type="button"
          className={`btn ${p.consensusOn ? 'btn-active' : ''}`}
          aria-pressed={p.consensusOn}
          disabled={off}
          onClick={p.onConsensus}
        >
          {t('consensus.toggle')}
        </button>
        <Menu label={t('annotate.more')}>
          <button
            type="button"
            onClick={p.onNewLabel}
            title={t('labels.newTitle')}
            aria-label={t('labels.newTitle')}
            className="menu-item"
          >
            <IconPlus size={12} />
            <span className="tb-label">{t('labels.new')}</span>
          </button>
          <button
            type="button"
            onClick={p.onShowFlow}
            aria-pressed={p.showFlow}
            className="menu-item"
          >
            <IconFlow size={12} />
            {p.showFlow ? t('annotate.showFlow') : t('annotate.viewFlow')}
            {p.showFlow && (
              <IconCheck size={12} className="ml-auto text-[color:var(--color-sig-text)]" />
            )}
          </button>
          <hr className="menu-sep" />
          <button type="button" onClick={p.onSave} disabled={off} className="menu-item">
            <IconSave size={12} />
            {t('annotate.save')}
          </button>
          {/* Destructive and rare: at the bottom of the menu, with its own confirmation. */}
          <button
            type="button"
            onClick={p.onClear}
            disabled={off || !p.canClear}
            className="menu-item !text-[color:var(--color-sig-text)]"
            title={t('annotate.clearAllTitle')}
          >
            <IconTrash size={12} />
            {t('annotate.clearAll')}
          </button>
        </Menu>
      </div>
    </div>
  )
})

export default StudioToolbar

/** Who else is on the page, and who is writing. */
function Peers({ peers }: { peers: LiveParticipant[] }) {
  const { t } = useI18n()
  if (peers.length === 0) return null
  const title = tn('live.onlineTitle', peers.length, { n: peers.length })
  const editing = peers.find((peer) => peer.editing)
  const avatar =
    'inline-flex h-6 w-6 items-center justify-center rounded-full border border-[color:var(--color-sheet)] leading-none tracking-tight'
  return (
    <>
      <div className="flex items-center -space-x-1" title={title} aria-label={title}>
        {peers.slice(0, MAX_AVATARS).map((peer) => (
          <span
            key={peer.connId}
            className={`${avatar} text-2xs font-semibold uppercase text-white`}
            style={{ backgroundColor: peer.color }}
            title={peer.username}
          >
            {initialsOf(peer.username)}
          </span>
        ))}
        {peers.length > MAX_AVATARS && (
          <span
            className={`${avatar} bg-[color:var(--color-ink-3)] text-2xs font-semibold text-white`}
          >
            +{peers.length - MAX_AVATARS}
          </span>
        )}
      </div>
      {editing && (
        <span className="tb-label whitespace-nowrap text-[11px] text-[color:var(--color-ink-3)]">
          {t('live.editing', { name: editing.username })}
        </span>
      )}
    </>
  )
}
