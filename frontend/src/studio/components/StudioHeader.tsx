/**
 * The Studio's header (docs/UX_SIMPLIFICATION.md, Studio): back to the pages,
 * which page this is, and one way to finish it — "verify and go to the next",
 * also as Ctrl/Cmd+Enter. J and K move between pages when not typing.
 */

import type { ReactNode } from 'react'
import { memo, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { IconCheck, IconHistory, IconNext, IconPrev, IconRedo, IconUndo } from '../../app/icons'
import { Modal } from '../../app/ui'
import { useI18n } from '../../i18n'
import { shouldIgnoreShortcut } from '../shortcutGuard'
import {
  formatStudioKeys,
  matchStudioShortcut,
  type ShortcutMode,
  useStudioShortcuts,
} from '../useStudioShortcuts'

export type StudioFinish = {
  /** verify: approve then move on; next: already approved, only move on; last: approve, nothing after. */
  kind: 'verify' | 'next' | 'last'
  onClick: () => void
  disabled: boolean
}

/** Assignment and review only matter once more than one person works on the project. */
export function isTeamWork(
  project: { members_count?: number | null } | undefined,
  page: { work?: { assignee_id?: number | null; reviewer_id?: number | null } | null } | undefined,
): boolean {
  if ((project?.members_count ?? 1) > 1) return true
  return Boolean(page?.work?.assignee_id || page?.work?.reviewer_id)
}

const StudioHeader = memo(function StudioHeader({
  backTo,
  pageName,
  index,
  total,
  finish,
  onPrev,
  onNext,
  sidebarOpen,
  onToggleSidebar,
  mode,
  onMode,
  undo,
  history,
  children,
}: {
  backTo: string
  pageName: string | null
  /** Zero-based position of the page in the list, or -1. */
  index: number
  total: number
  finish: StudioFinish | null
  onPrev: () => void
  onNext: () => void
  sidebarOpen: boolean
  onToggleSidebar: () => void
  mode?: 'all' | 'canvas' | 'transcription'
  onMode?: (mode: 'all' | 'canvas' | 'transcription') => void
  undo?: {
    canUndo: boolean
    canRedo: boolean
    onUndo: () => void
    onRedo: () => void
    disabled?: boolean
  }
  history?: {
    open: boolean
    onToggle: () => void
    disabled?: boolean
  }
  /** Team controls (assignment, review), rendered only for team work. */
  children?: ReactNode
}) {
  const { t } = useI18n()
  const { mode: shortcutMode, setMode: setShortcutMode } = useStudioShortcuts()
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const latest = useRef({ finish, onPrev, onNext, shortcutMode })
  latest.current = { finish, onPrev, onNext, shortcutMode }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { finish: f, onPrev: prev, onNext: next, shortcutMode: activeMode } = latest.current
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        if (shouldIgnoreShortcut(e, { allowModifiers: true, allowEditable: true })) return
        if (f && !f.disabled) {
          e.preventDefault()
          f.onClick()
        }
        return
      }
      if (shouldIgnoreShortcut(e, { allowModifiers: activeMode === 'modifier' })) return
      if (matchStudioShortcut(e, activeMode, 'j')) {
        if (activeMode === 'modifier') e.preventDefault()
        next()
      } else if (matchStudioShortcut(e, activeMode, 'k')) {
        if (activeMode === 'modifier') e.preventDefault()
        prev()
      } else if (matchStudioShortcut(e, activeMode, '?')) {
        e.preventDefault()
        setShortcutsOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const finishLabel =
    finish?.kind === 'next'
      ? t('studio.next')
      : finish?.kind === 'last'
        ? t('studio.verify')
        : t('studio.verifyNext')

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[color:var(--color-rule)] px-3 py-1.5">
      <Link to={backTo} className="btn btn-sm no-underline">
        <IconPrev size={11} />
        {t('studio.backToPages')}
      </Link>
      <button
        type="button"
        className="btn btn-sm"
        aria-pressed={sidebarOpen}
        onClick={onToggleSidebar}
      >
        {t('studio.pagesList')}
      </button>
      {mode && onMode && (
        <div
          role="group"
          aria-label={t('annotate.viewModeAria')}
          className="inline-flex overflow-hidden rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
        >
          {(['all', 'canvas', 'transcription'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => onMode(m)}
              className={`btn btn-sm whitespace-nowrap rounded-none border-0 border-r border-[color:var(--color-rule)] last:border-r-0 ${
                mode === m ? 'bg-[color:var(--color-ink)] text-white' : ''
              }`}
            >
              {t(`annotate.view${m[0].toUpperCase()}${m.slice(1)}`)}
            </button>
          ))}
        </div>
      )}
      <div className="flex min-w-0 items-baseline gap-2">
        <h1 className={`${pageName ? 'mono ' : ''}max-w-[32ch] truncate text-[13px] font-semibold`}>
          {pageName ?? t('studio.title')}
        </h1>
        {pageName && index >= 0 && total > 0 && (
          <span className="whitespace-nowrap text-[12px] text-[color:var(--color-ink-2)]">
            {t('studio.position', { n: index + 1, total })}
          </span>
        )}
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {undo && (
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={undo.onUndo}
              disabled={!undo.canUndo || undo.disabled}
              title={t('annotate.undoTitle')}
              className="btn btn-sm"
            >
              <IconUndo size={12} />
              <span className="hidden sm:inline">{t('annotate.undo')}</span>
            </button>
            <button
              type="button"
              onClick={undo.onRedo}
              disabled={!undo.canRedo || undo.disabled}
              title={t('annotate.redoTitle')}
              className="btn btn-sm"
            >
              <IconRedo size={12} />
              <span className="hidden sm:inline">{t('annotate.redo')}</span>
            </button>
          </div>
        )}
        {history && (
          <button
            type="button"
            aria-pressed={history.open}
            disabled={history.disabled}
            onClick={history.onToggle}
            title={t('history.title')}
            className={`btn btn-sm ${
              history.open
                ? 'border-[color:var(--color-ink)] bg-[color:var(--color-fill-2)] text-[color:var(--color-ink)]'
                : ''
            }`}
          >
            <IconHistory size={12} />
            <span className="hidden sm:inline">{t('history.button')}</span>
          </button>
        )}
        <button
          type="button"
          className="btn btn-sm mono"
          aria-label={t('studio.shortcutsTitle')}
          title={t('studio.shortcutsTitle')}
          onClick={() => setShortcutsOpen(true)}
        >
          ?
        </button>
        {children}
        {finish && (
          <button
            type="button"
            onClick={finish.onClick}
            disabled={finish.disabled}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            title={t('studio.finishShortcut')}
            className="btn btn-primary whitespace-nowrap"
          >
            {finish.kind === 'next' ? <IconNext size={12} /> : <IconCheck size={12} />}
            {finishLabel}
          </button>
        )}
      </div>
      {shortcutsOpen && (
        <Modal title={t('studio.shortcutsTitle')} onClose={() => setShortcutsOpen(false)}>
          <div className="space-y-3 p-3 text-[13px]">
            <fieldset className="rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2.5">
              <legend className="px-1 text-[12px] font-semibold text-[color:var(--color-ink)]">
                {t('studio.shortcutModeLegend')}
              </legend>
              <div className="mt-1 flex flex-col gap-1.5">
                {(
                  [
                    ['single', t('studio.shortcutModeSingle')],
                    ['modifier', t('studio.shortcutModeModifier')],
                    ['disabled', t('studio.shortcutModeDisabled')],
                  ] as ReadonlyArray<readonly [ShortcutMode, string]>
                ).map(([value, label]) => (
                  <label
                    key={value}
                    className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-[color:var(--color-ink)]"
                  >
                    <input
                      type="radio"
                      name="studio-shortcut-mode"
                      value={value}
                      checked={shortcutMode === value}
                      onChange={() => setShortcutMode(value)}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
              <p className="mt-2 text-[12px] text-[color:var(--color-ink-2)]">
                {t('studio.shortcutModeHint')}
              </p>
            </fieldset>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
              {[
                {
                  id: 'tools',
                  keys: formatStudioKeys(
                    shortcutMode,
                    ['V', 'R', 'P', 'H'],
                    t('studio.shortcutDisabled'),
                  ),
                  desc: t('studio.shortcutTools'),
                  muted: shortcutMode === 'disabled',
                },
                {
                  id: 'pages',
                  keys: formatStudioKeys(shortcutMode, ['J', 'K'], t('studio.shortcutDisabled')),
                  desc: t('studio.shortcutPages'),
                  muted: shortcutMode === 'disabled',
                },
                {
                  id: 'overlays',
                  keys: formatStudioKeys(shortcutMode, ['M'], t('studio.shortcutDisabled')),
                  desc: t('studio.shortcutOverlays'),
                  muted: shortcutMode === 'disabled',
                },
                {
                  id: 'peekRaw',
                  keys: formatStudioKeys(shortcutMode, ['O'], t('studio.shortcutDisabled')),
                  desc: t('studio.shortcutPeekRaw'),
                  muted: shortcutMode === 'disabled',
                },
                {
                  id: 'help',
                  keys: formatStudioKeys(shortcutMode, ['?'], t('studio.shortcutDisabled')),
                  desc: t('studio.shortcutHelp'),
                  muted: shortcutMode === 'disabled',
                },
                {
                  id: 'consensus',
                  keys: formatStudioKeys(
                    shortcutMode,
                    ['N', '1–6', 'X', 'A'],
                    t('studio.shortcutDisabled'),
                  ),
                  desc: t('studio.shortcutConsensus'),
                  muted: shortcutMode === 'disabled',
                },
                {
                  id: 'zoom',
                  keys: 'Alt+Shift++ / - / 0',
                  desc: t('studio.shortcutCanvasZoom'),
                  muted: false,
                },
                { id: 'pan', keys: 'Space', desc: t('studio.shortcutPan'), muted: false },
                {
                  id: 'undo',
                  keys: 'Ctrl+Z / Ctrl+Shift+Z',
                  desc: t('studio.shortcutUndoRedo'),
                  muted: false,
                },
                {
                  id: 'copyPaste',
                  keys: 'Ctrl+C / Ctrl+V',
                  desc: t('studio.shortcutCopyPaste'),
                  muted: false,
                },
                {
                  id: 'duplicate',
                  keys: 'Ctrl+D',
                  desc: t('studio.shortcutDuplicate'),
                  muted: false,
                },
                {
                  id: 'verify',
                  keys: 'Ctrl+Enter',
                  desc: t('studio.shortcutVerify'),
                  muted: false,
                },
              ].map(({ id, keys, desc, muted }) => (
                <div key={id} className="contents">
                  <dt
                    className={`mono font-semibold ${muted ? 'text-[color:var(--color-ink-3)]' : 'text-[color:var(--color-ink)]'}`}
                  >
                    {keys}
                  </dt>
                  <dd className="text-[color:var(--color-ink-2)]">{desc}</dd>
                </div>
              ))}
            </dl>
          </div>
        </Modal>
      )}
    </div>
  )
})

export default StudioHeader
