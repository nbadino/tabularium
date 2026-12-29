/**
 * Docked collapsible virtual keyboard strip shared by Studio (ContentPane)
 * and Table Workspace (TableWorkspacePanel).
 *
 * All interactive buttons call `preventDefault()` on `mousedown` so clicking
 * a glyph or switching tabs never steals focus or caret position from the
 * active textarea or spreadsheet cell.
 */
import { useEffect, useMemo, useState } from 'react'
import { Tabs } from '../../app/ui'
import { useI18n } from '../../i18n'
import type { VirtualKeyboardKey, VirtualKeyboardLayout } from '../../lib/types'
import { BUILTIN_KEYBOARD_PRESETS, downloadVirtualKeyboardJson } from '../../lib/virtualKeyboard'

export interface VirtualKeyboardStripProps {
  layout: VirtualKeyboardLayout
  projectId?: number | null
  canEdit?: boolean
  onInsert: (value: string) => void
  onCustomize?: () => void
}

interface StripTab {
  id: string
  label: string
  dir?: 'ltr' | 'rtl'
  keys: VirtualKeyboardKey[]
}

export default function VirtualKeyboardStrip({
  layout,
  projectId,
  canEdit = true,
  onInsert,
  onCustomize,
}: VirtualKeyboardStripProps) {
  const { t } = useI18n()

  const tabs = useMemo<StripTab[]>(() => {
    const projectTabs: StripTab[] = layout.groups.map((group) => ({
      id: `group:${group.id}`,
      label:
        group.id === 'project_set' && group.name === 'Project set'
          ? t('virtualKeyboard.defaultGroupName')
          : group.name,
      dir: group.dir ?? undefined,
      keys: group.keys,
    }))
    const presetTabs: StripTab[] = BUILTIN_KEYBOARD_PRESETS.map((preset) => ({
      id: `preset:${preset.id}`,
      label: t(preset.i18nKey),
      dir: preset.dir,
      keys: preset.keys,
    }))
    return [...projectTabs, ...presetTabs]
  }, [layout.groups, t])

  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.id ?? 'preset:diacritics')

  useEffect(() => {
    if (!tabs.some((tab) => tab.id === activeTabId)) {
      setActiveTabId(tabs[0]?.id ?? 'preset:diacritics')
    }
  }, [activeTabId, tabs])

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0]

  const keepFocus = (e: React.MouseEvent) => {
    e.preventDefault()
  }

  return (
    <div
      role="region"
      aria-label={t('virtualKeyboard.stripAria')}
      data-testid="virtual-keyboard-strip"
      className="shrink-0 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2"
    >
      <Tabs
        value={activeTab?.id ?? ''}
        onChange={setActiveTabId}
        ariaLabel={t('virtualKeyboard.tabsAria')}
        className=""
        headerClassName="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-[color:var(--color-rule)] pb-1.5"
        listClassName="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
        tabClassName={(_item, isActive) =>
          `whitespace-nowrap border-b-2 pb-0.5 text-[12px] transition-colors duration-100 ${
            isActive
              ? 'border-[color:var(--color-ink)] font-semibold text-[color:var(--color-ink)]'
              : 'border-transparent font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
          }`
        }
        panelClassName=""
        onTabMouseDown={keepFocus}
        listEnd={
          <div className="flex shrink-0 items-center gap-1.5">
            {onCustomize && canEdit && (
              <button
                type="button"
                onMouseDown={keepFocus}
                onClick={onCustomize}
                className="btn btn-sm !bg-[color:var(--color-sheet)] !px-2 !py-0.5 text-[11px]"
              >
                {t('virtualKeyboard.customize')}
              </button>
            )}
            <button
              type="button"
              onMouseDown={keepFocus}
              onClick={() => downloadVirtualKeyboardJson(layout, projectId)}
              className="btn btn-sm !bg-[color:var(--color-sheet)] !px-2 !py-0.5 text-[11px]"
            >
              {t('virtualKeyboard.exportJson')}
            </button>
          </div>
        }
        items={tabs.map((tab) => ({
          value: tab.id,
          label: tab.label,
          panel:
            tab.keys.length === 0 ? (
              <p className="py-2 text-[11px] text-[color:var(--color-ink-3)]">
                {t('virtualKeyboard.emptyGroup')}
              </p>
            ) : (
              <div
                dir={tab.dir}
                className="grid grid-cols-[repeat(auto-fill,minmax(42px,1fr))] gap-1"
              >
                {tab.keys.map((keyItem) => {
                  const display = keyItem.label || keyItem.value
                  const titleParts = [keyItem.description || keyItem.value]
                  if (keyItem.label && keyItem.label !== keyItem.value) {
                    titleParts.push(`(${keyItem.value})`)
                  }
                  if (keyItem.shortcut) {
                    titleParts.push(`[${keyItem.shortcut}]`)
                  }
                  return (
                    <button
                      key={keyItem.id}
                      type="button"
                      onMouseDown={keepFocus}
                      onClick={() => onInsert(keyItem.value)}
                      title={titleParts.join(' ')}
                      aria-label={t('virtualKeyboard.insertKeyAria', { value: display })}
                      aria-keyshortcuts={keyItem.shortcut || undefined}
                      data-glyph={keyItem.value}
                      className="flex h-9 min-w-0 flex-col items-center justify-center rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] px-1 transition-[background-color,transform] duration-100 hover:bg-[color:var(--color-fill-2)] active:scale-[0.97]"
                    >
                      <span className="max-w-full truncate font-mono text-[13px] leading-tight text-[color:var(--color-ink)]">
                        {display}
                      </span>
                      {keyItem.shortcut && (
                        <span
                          aria-hidden="true"
                          className="text-2xs leading-none text-[color:var(--color-ink-3)]"
                        >
                          {keyItem.shortcut}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            ),
        }))}
      />
    </div>
  )
}
