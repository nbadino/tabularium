/**
 * Project virtual keyboard configuration modal.
 * Allows adding, removing, reordering, and grouping keys, appending Unicode
 * codepoint ranges or historical presets, assigning optional Alt shortcuts,
 * and importing/exporting JSON layouts.
 */
import { useMemo, useRef, useState } from 'react'
import { useConfirm } from '../../app/confirm'
import { IconDown, IconPlus, IconTrash, IconUp } from '../../app/icons'
import { ErrorNotice, Field, Modal, Notice, Select } from '../../app/ui'
import { useI18n } from '../../i18n'
import type { VirtualKeyboardDirection, VirtualKeyboardLayout } from '../../lib/types'
import {
  areKeyboardLayoutsEqual,
  BUILTIN_KEYBOARD_PRESETS,
  type BuiltinPresetId,
  cloneKeyboardLayout,
  countKeyboardKeys,
  createKeyId,
  DEFAULT_PROJECT_KEYBOARD,
  downloadVirtualKeyboardJson,
  expandUnicodeRange,
  isValidAltShortcutInput,
  normalizeAltShortcut,
  parseVirtualKeyboardJson,
  VIRTUAL_KEYBOARD_MAX_KEYS,
} from '../../lib/virtualKeyboard'

export interface VirtualKeyboardDialogProps {
  projectId?: number | null
  layout: VirtualKeyboardLayout
  canEdit?: boolean
  onSave: (layout: VirtualKeyboardLayout) => Promise<unknown>
  onClose: () => void
}

export default function VirtualKeyboardDialog({
  projectId,
  layout,
  canEdit = true,
  onSave,
  onClose,
}: VirtualKeyboardDialogProps) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const [draft, setDraft] = useState<VirtualKeyboardLayout>(() => cloneKeyboardLayout(layout))
  const [selectedGroupId, setSelectedGroupId] = useState<string>(() => layout.groups[0]?.id ?? '')
  const [newGroupName, setNewGroupName] = useState('')

  // Add key form state
  const [keyValue, setKeyValue] = useState('')
  const [keyLabel, setKeyLabel] = useState('')
  const [keyDescription, setKeyDescription] = useState('')
  const [keyShortcut, setKeyShortcut] = useState('')

  // Unicode range form state
  const [rangeStart, setRangeStart] = useState('00C0')
  const [rangeEnd, setRangeEnd] = useState('00CF')

  // Preset append state
  const [selectedPreset, setSelectedPreset] = useState<BuiltinPresetId>('diacritics')

  const [error, setError] = useState<unknown>(null)
  const [saving, setSaving] = useState(false)
  const confirmingRef = useRef(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const totalKeys = countKeyboardKeys(draft)
  const activeGroup = draft.groups.find((g) => g.id === selectedGroupId) ?? draft.groups[0] ?? null
  const isDirty = useMemo(
    () => canEdit && !areKeyboardLayoutsEqual(draft, layout),
    [canEdit, draft, layout],
  )

  const showValidationError = (message: string) => {
    setError(new Error(message))
  }

  // --- Group operations ---
  const addGroup = () => {
    const trimmed = newGroupName.trim()
    if (!trimmed) {
      showValidationError(t('virtualKeyboard.errors.emptyGroupName'))
      return
    }
    setError(null)
    const id = createKeyId('grp')
    setDraft((prev) => ({
      ...prev,
      groups: [...prev.groups, { id, name: trimmed.slice(0, 80), keys: [] }],
    }))
    setSelectedGroupId(id)
    setNewGroupName('')
  }

  const renameGroup = (groupId: string, name: string) => {
    setDraft((prev) => ({
      ...prev,
      groups: prev.groups.map((g) => (g.id === groupId ? { ...g, name } : g)),
    }))
  }

  const setGroupDirection = (groupId: string, dir: VirtualKeyboardDirection) => {
    setDraft((prev) => ({
      ...prev,
      groups: prev.groups.map((g) => (g.id === groupId ? { ...g, dir } : g)),
    }))
  }

  const moveGroup = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= draft.groups.length) return
    setDraft((prev) => {
      const next = [...prev.groups]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item)
      return { ...prev, groups: next }
    })
  }

  const deleteGroup = (groupId: string) => {
    setDraft((prev) => {
      const next = prev.groups.filter((g) => g.id !== groupId)
      if (selectedGroupId === groupId) {
        setSelectedGroupId(next[0]?.id ?? '')
      }
      return { ...prev, groups: next }
    })
  }

  // --- Key operations ---
  const addKey = () => {
    if (!activeGroup) return
    if (!keyValue) {
      showValidationError(t('virtualKeyboard.errors.emptyValue'))
      return
    }
    if (totalKeys >= VIRTUAL_KEYBOARD_MAX_KEYS) {
      showValidationError(
        t('virtualKeyboard.errors.tooManyKeys', { max: VIRTUAL_KEYBOARD_MAX_KEYS }),
      )
      return
    }
    if (!isValidAltShortcutInput(keyShortcut)) {
      showValidationError(t('virtualKeyboard.errors.invalidShortcut'))
      return
    }
    setError(null)
    const normShortcut = normalizeAltShortcut(keyShortcut)
    const entry = {
      id: createKeyId('k'),
      value: keyValue.slice(0, 64),
      ...(keyLabel.trim() ? { label: keyLabel.trim().slice(0, 32) } : {}),
      ...(keyDescription.trim() ? { description: keyDescription.trim().slice(0, 120) } : {}),
      ...(normShortcut ? { shortcut: normShortcut } : {}),
    }
    setDraft((prev) => ({
      ...prev,
      groups: prev.groups.map((g) =>
        g.id === activeGroup.id ? { ...g, keys: [...g.keys, entry] } : g,
      ),
    }))
    setKeyValue('')
    setKeyLabel('')
    setKeyDescription('')
    setKeyShortcut('')
  }

  const moveKey = (groupId: string, index: number, delta: -1 | 1) => {
    setDraft((prev) => ({
      ...prev,
      groups: prev.groups.map((g) => {
        if (g.id !== groupId) return g
        const target = index + delta
        if (target < 0 || target >= g.keys.length) return g
        const nextKeys = [...g.keys]
        const [item] = nextKeys.splice(index, 1)
        nextKeys.splice(target, 0, item)
        return { ...g, keys: nextKeys }
      }),
    }))
  }

  const removeKey = (groupId: string, keyId: string) => {
    setDraft((prev) => ({
      ...prev,
      groups: prev.groups.map((g) =>
        g.id === groupId ? { ...g, keys: g.keys.filter((k) => k.id !== keyId) } : g,
      ),
    }))
  }

  const updateKeyShortcut = (groupId: string, keyId: string, raw: string) => {
    if (!isValidAltShortcutInput(raw)) {
      showValidationError(t('virtualKeyboard.errors.invalidShortcut'))
      return
    }
    setError(null)
    const norm = normalizeAltShortcut(raw)
    setDraft((prev) => ({
      ...prev,
      groups: prev.groups.map((g) =>
        g.id === groupId
          ? {
              ...g,
              keys: g.keys.map((k) => (k.id === keyId ? { ...k, shortcut: norm ?? undefined } : k)),
            }
          : g,
      ),
    }))
  }

  // --- Unicode range & preset append ---
  const appendRange = () => {
    if (!activeGroup) return
    const remaining = VIRTUAL_KEYBOARD_MAX_KEYS - totalKeys
    const res = expandUnicodeRange(rangeStart, rangeEnd, remaining)
    if (!res.ok) {
      if (res.code === 'invalid_hex')
        showValidationError(t('virtualKeyboard.errors.rangeInvalidHex'))
      else if (res.code === 'reversed')
        showValidationError(t('virtualKeyboard.errors.rangeReversed'))
      else if (res.code === 'out_of_range')
        showValidationError(t('virtualKeyboard.errors.rangeOutOfRange'))
      else if (res.code === 'too_many')
        showValidationError(
          t('virtualKeyboard.errors.rangeTooMany', { max: VIRTUAL_KEYBOARD_MAX_KEYS }),
        )
      else showValidationError(t('virtualKeyboard.errors.rangeEmpty'))
      return
    }
    setError(null)
    setDraft((prev) => ({
      ...prev,
      groups: prev.groups.map((g) =>
        g.id === activeGroup.id ? { ...g, keys: [...g.keys, ...res.keys] } : g,
      ),
    }))
  }

  const appendPreset = () => {
    const preset = BUILTIN_KEYBOARD_PRESETS.find((p) => p.id === selectedPreset)
    if (!preset) return
    const remaining = VIRTUAL_KEYBOARD_MAX_KEYS - totalKeys
    if (preset.keys.length > remaining) {
      showValidationError(
        t('virtualKeyboard.errors.tooManyKeys', { max: VIRTUAL_KEYBOARD_MAX_KEYS }),
      )
      return
    }
    setError(null)
    const clonedKeys = preset.keys.map((k) => ({ ...k, id: createKeyId('k') }))
    if (activeGroup) {
      setDraft((prev) => ({
        ...prev,
        groups: prev.groups.map((g) => {
          if (g.id !== activeGroup.id) return g
          const nextDir = g.keys.length === 0 && !g.dir && preset.dir ? preset.dir : g.dir
          return {
            ...g,
            ...(nextDir ? { dir: nextDir } : {}),
            keys: [...g.keys, ...clonedKeys],
          }
        }),
      }))
    } else {
      const id = createKeyId('grp')
      setDraft((prev) => ({
        ...prev,
        groups: [
          ...prev.groups,
          {
            id,
            name: t(preset.i18nKey),
            ...(preset.dir ? { dir: preset.dir } : {}),
            keys: clonedKeys,
          },
        ],
      }))
      setSelectedGroupId(id)
    }
  }

  // --- JSON Import / Export ---
  const handleImportText = (raw: string) => {
    const parsed = parseVirtualKeyboardJson(raw)
    if (!parsed.ok) {
      if (parsed.code === 'syntax') {
        showValidationError(t('virtualKeyboard.errors.invalidJson', { detail: parsed.detail }))
      } else if (parsed.code === 'too_many_keys') {
        showValidationError(
          t('virtualKeyboard.errors.tooManyKeys', { max: VIRTUAL_KEYBOARD_MAX_KEYS }),
        )
      } else if (parsed.code === 'invalid_shortcut') {
        showValidationError(t('virtualKeyboard.errors.invalidShortcut'))
      } else {
        showValidationError(t('virtualKeyboard.errors.invalidStructure', { detail: parsed.detail }))
      }
      return
    }
    setError(null)
    setDraft(parsed.layout)
    setSelectedGroupId(parsed.layout.groups[0]?.id ?? '')
  }

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      handleImportText(text)
    } catch (err) {
      setError(err)
    }
  }

  const handleResetDefaults = () => {
    setError(null)
    const fresh = cloneKeyboardLayout(DEFAULT_PROJECT_KEYBOARD)
    setDraft(fresh)
    setSelectedGroupId(fresh.groups[0]?.id ?? '')
  }

  const handleSave = async () => {
    if (!canEdit) return
    if (totalKeys > VIRTUAL_KEYBOARD_MAX_KEYS) {
      showValidationError(
        t('virtualKeyboard.errors.tooManyKeys', { max: VIRTUAL_KEYBOARD_MAX_KEYS }),
      )
      return
    }
    for (const group of draft.groups) {
      if (!group.name.trim()) {
        showValidationError(t('virtualKeyboard.errors.emptyGroupName'))
        return
      }
    }
    setError(null)
    setSaving(true)
    try {
      await onSave(draft)
      onClose()
    } catch (err) {
      setError(err)
    } finally {
      setSaving(false)
    }
  }

  const requestClose = async () => {
    if (saving || confirmingRef.current) return
    if (!isDirty) {
      onClose()
      return
    }
    confirmingRef.current = true
    try {
      const ok = await confirm({
        title: t('virtualKeyboard.discardConfirmTitle'),
        message: t('virtualKeyboard.discardConfirmMessage'),
        acceptLabel: t('virtualKeyboard.discardConfirmAccept'),
        cancelLabel: t('virtualKeyboard.discardConfirmCancel'),
      })
      if (ok) onClose()
    } finally {
      confirmingRef.current = false
    }
  }

  return (
    <Modal title={t('virtualKeyboard.dialogTitle')} wide onClose={() => void requestClose()}>
      <div className="flex flex-col gap-3 p-3">
        {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}

        {!canEdit && <Notice>{t('virtualKeyboard.readOnlyHint')}</Notice>}

        {/* Top bar: key count + JSON import/export + reset */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--color-rule)] pb-2">
          <span
            className={`mono text-[12px] ${
              totalKeys >= VIRTUAL_KEYBOARD_MAX_KEYS
                ? 'font-semibold text-[color:var(--color-sig-text)]'
                : 'text-[color:var(--color-ink-2)]'
            }`}
          >
            {t('virtualKeyboard.keyCount', { count: totalKeys, max: VIRTUAL_KEYBOARD_MAX_KEYS })}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {canEdit && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => void handleImportFile(e)}
                  className="hidden"
                  data-testid="vk-import-input"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="btn btn-sm"
                >
                  {t('virtualKeyboard.importJson')}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => downloadVirtualKeyboardJson(draft, projectId)}
              className="btn btn-sm"
            >
              {t('virtualKeyboard.exportJson')}
            </button>
            {canEdit && (
              <button type="button" onClick={handleResetDefaults} className="btn btn-sm">
                {t('virtualKeyboard.resetDefaults')}
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-[260px_1fr]">
          {/* Left column: Groups */}
          <div className="flex flex-col gap-2 border-b border-[color:var(--color-rule)] pb-3 md:border-b-0 md:border-r md:pb-0 md:pr-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
              {t('virtualKeyboard.groupsHeading')}
            </h3>
            <ul className="flex flex-col gap-1.5">
              {draft.groups.map((group, idx) => {
                const selected = group.id === activeGroup?.id
                const displayName =
                  group.id === 'project_set' && group.name === 'Project set'
                    ? t('virtualKeyboard.defaultGroupName')
                    : group.name
                return (
                  <li
                    key={group.id}
                    className={`flex flex-col gap-1.5 rounded-[var(--radius-sm)] border p-2 transition-colors ${
                      selected
                        ? 'border-[color:var(--color-ink)] bg-[color:var(--color-fill)]'
                        : 'border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setSelectedGroupId(group.id)}
                        className={`min-w-0 flex-1 break-words text-left text-[12px] leading-snug text-[color:var(--color-ink)] ${
                          selected ? 'font-semibold' : 'font-medium'
                        }`}
                      >
                        {displayName}
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        {group.dir === 'rtl' && (
                          <span className="mono rounded border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] px-1 py-px text-[11px] font-medium uppercase text-[color:var(--color-ink-2)]">
                            {t('virtualKeyboard.rtlBadge')}
                          </span>
                        )}
                        <span className="mono rounded border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-1.5 py-px text-[11px] text-[color:var(--color-ink-2)]">
                          {group.keys.length}
                        </span>
                      </div>
                    </div>
                    {canEdit && (
                      <div className="flex items-center gap-1 border-t border-[color:var(--color-rule)] pt-1.5">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveGroup(idx, -1)}
                          aria-label={t('virtualKeyboard.moveGroupUp')}
                          title={t('virtualKeyboard.moveGroupUp')}
                          className="btn btn-sm !px-1.5 !py-0.5 text-[11px]"
                        >
                          <IconUp size={11} />
                          <span>{t('common.up')}</span>
                        </button>
                        <button
                          type="button"
                          disabled={idx === draft.groups.length - 1}
                          onClick={() => moveGroup(idx, 1)}
                          aria-label={t('virtualKeyboard.moveGroupDown')}
                          title={t('virtualKeyboard.moveGroupDown')}
                          className="btn btn-sm !px-1.5 !py-0.5 text-[11px]"
                        >
                          <IconDown size={11} />
                          <span>{t('common.down')}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteGroup(group.id)}
                          aria-label={t('virtualKeyboard.deleteGroup')}
                          title={t('virtualKeyboard.deleteGroup')}
                          className="btn btn-sm ml-auto !px-1.5 !py-0.5 text-[11px] text-[color:var(--color-sig-text)]"
                        >
                          <IconTrash size={11} />
                          <span>{t('common.delete')}</span>
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            {canEdit && (
              <div className="mt-1 flex items-end gap-1">
                <div className="min-w-0 flex-1">
                  <Field label={t('virtualKeyboard.newGroupLabel')}>
                    <input
                      type="text"
                      value={newGroupName}
                      onChange={(e) => setNewGroupName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          addGroup()
                        }
                      }}
                      placeholder={t('virtualKeyboard.newGroupPlaceholder')}
                      className="fld w-full text-[12px]"
                    />
                  </Field>
                </div>
                <button
                  type="button"
                  onClick={addGroup}
                  className="btn btn-sm shrink-0"
                  title={t('virtualKeyboard.addGroup')}
                >
                  <IconPlus size={12} />
                  {t('virtualKeyboard.addGroup')}
                </button>
              </div>
            )}
          </div>

          {/* Right column: Keys in selected group + Add key / Unicode range / Preset */}
          <div className="flex min-w-0 flex-col gap-3">
            {activeGroup && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-[12px] font-semibold text-[color:var(--color-ink)]">
                    {t('virtualKeyboard.keysHeading', {
                      name:
                        activeGroup.id === 'project_set' && activeGroup.name === 'Project set'
                          ? t('virtualKeyboard.defaultGroupName')
                          : activeGroup.name,
                    })}
                  </h3>
                  {canEdit ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={activeGroup.name}
                        onChange={(e) => renameGroup(activeGroup.id, e.target.value)}
                        aria-label={t('virtualKeyboard.renameGroupAria')}
                        className="fld w-48 text-[12px]"
                      />
                      <div
                        role="group"
                        aria-label={t('virtualKeyboard.directionAria')}
                        className="inline-flex rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-0.5"
                      >
                        {(['ltr', 'rtl'] as const).map((dirOption) => {
                          const active = (activeGroup.dir ?? 'ltr') === dirOption
                          return (
                            <button
                              key={dirOption}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setGroupDirection(activeGroup.id, dirOption)}
                              className={`mono rounded-[var(--radius-sm)] px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                active
                                  ? 'border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] text-[color:var(--color-ink)] shadow-xs'
                                  : 'border border-transparent text-[color:var(--color-ink-3)] hover:text-[color:var(--color-ink)]'
                              }`}
                            >
                              {dirOption === 'ltr'
                                ? t('virtualKeyboard.directionLtr')
                                : t('virtualKeyboard.directionRtl')}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ) : (
                    activeGroup.dir === 'rtl' && (
                      <span className="mono rounded border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] px-1.5 py-0.5 text-[11px] font-medium uppercase text-[color:var(--color-ink-2)]">
                        {t('virtualKeyboard.rtlBadge')}
                      </span>
                    )
                  )}
                </div>

                {/* Keys list */}
                <div className="max-h-56 overflow-y-auto rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
                  {activeGroup.keys.length === 0 ? (
                    <p className="p-3 text-[12px] text-[color:var(--color-ink-3)]">
                      {t('virtualKeyboard.emptyGroup')}
                    </p>
                  ) : (
                    <ul className="divide-y divide-[color:var(--color-rule)]">
                      {activeGroup.keys.map((keyItem, idx) => (
                        <li
                          key={keyItem.id}
                          className="flex items-center gap-2 px-2 py-1.5 text-[12px]"
                        >
                          <span
                            dir={activeGroup.dir === 'rtl' ? 'rtl' : undefined}
                            className="inline-flex h-7 min-w-9 items-center justify-center rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] px-1.5 font-mono text-[13px] text-[color:var(--color-ink)]"
                          >
                            {keyItem.label || keyItem.value}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-[color:var(--color-ink-2)]">
                            {keyItem.description || keyItem.value}
                            {keyItem.label && keyItem.label !== keyItem.value
                              ? ` (${keyItem.value})`
                              : ''}
                          </span>
                          {canEdit ? (
                            <input
                              type="text"
                              defaultValue={keyItem.shortcut ?? ''}
                              key={`${keyItem.id}:${keyItem.shortcut ?? ''}`}
                              onBlur={(e) =>
                                updateKeyShortcut(activeGroup.id, keyItem.id, e.target.value)
                              }
                              placeholder="Alt+…"
                              aria-label={`${t('virtualKeyboard.shortcutLabel')} ${keyItem.value}`}
                              className="fld w-20 font-mono text-[11px]"
                            />
                          ) : (
                            keyItem.shortcut && (
                              <kbd className="mono text-[11px] text-[color:var(--color-ink-3)]">
                                {keyItem.shortcut}
                              </kbd>
                            )
                          )}
                          {canEdit && (
                            <div className="flex items-center gap-0.5">
                              <button
                                type="button"
                                disabled={idx === 0}
                                onClick={() => moveKey(activeGroup.id, idx, -1)}
                                aria-label={t('virtualKeyboard.moveKeyUp')}
                                title={t('virtualKeyboard.moveKeyUp')}
                                className="btn btn-sm !px-1.5 !py-0.5"
                              >
                                <IconUp size={11} />
                                <span>{t('common.up')}</span>
                              </button>
                              <button
                                type="button"
                                disabled={idx === activeGroup.keys.length - 1}
                                onClick={() => moveKey(activeGroup.id, idx, 1)}
                                aria-label={t('virtualKeyboard.moveKeyDown')}
                                title={t('virtualKeyboard.moveKeyDown')}
                                className="btn btn-sm !px-1.5 !py-0.5"
                              >
                                <IconDown size={11} />
                                <span>{t('common.down')}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => removeKey(activeGroup.id, keyItem.id)}
                                aria-label={t('virtualKeyboard.removeKey')}
                                title={t('virtualKeyboard.removeKey')}
                                className="btn btn-sm !px-1.5 !py-0.5 text-[color:var(--color-sig-text)]"
                              >
                                <IconTrash size={11} />
                                <span>{t('common.delete')}</span>
                              </button>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Add key / macro form */}
                {canEdit && (
                  <div className="rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2.5">
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <label className="flex flex-col gap-0.5 text-[11px] text-[color:var(--color-ink-2)]">
                        <span>{t('virtualKeyboard.valueLabel')}</span>
                        <input
                          type="text"
                          value={keyValue}
                          onChange={(e) => setKeyValue(e.target.value)}
                          placeholder={t('virtualKeyboard.valuePlaceholder')}
                          className="fld font-mono text-[12px]"
                        />
                      </label>
                      <label className="flex flex-col gap-0.5 text-[11px] text-[color:var(--color-ink-2)]">
                        <span>{t('virtualKeyboard.labelLabel')}</span>
                        <input
                          type="text"
                          value={keyLabel}
                          onChange={(e) => setKeyLabel(e.target.value)}
                          placeholder={t('virtualKeyboard.labelPlaceholder')}
                          className="fld text-[12px]"
                        />
                      </label>
                      <label className="flex flex-col gap-0.5 text-[11px] text-[color:var(--color-ink-2)]">
                        <span>{t('virtualKeyboard.descriptionLabel')}</span>
                        <input
                          type="text"
                          value={keyDescription}
                          onChange={(e) => setKeyDescription(e.target.value)}
                          placeholder={t('virtualKeyboard.descriptionPlaceholder')}
                          className="fld text-[12px]"
                        />
                      </label>
                      <label className="flex flex-col gap-0.5 text-[11px] text-[color:var(--color-ink-2)]">
                        <span>{t('virtualKeyboard.shortcutLabel')}</span>
                        <input
                          type="text"
                          value={keyShortcut}
                          onChange={(e) => setKeyShortcut(e.target.value)}
                          placeholder={t('virtualKeyboard.shortcutPlaceholder')}
                          className="fld font-mono text-[12px]"
                        />
                      </label>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] text-[color:var(--color-ink-3)]">
                        {t('virtualKeyboard.shortcutHint')}
                      </span>
                      <button type="button" onClick={addKey} className="btn btn-sm">
                        <IconPlus size={12} />
                        {t('virtualKeyboard.addKey')}
                      </button>
                    </div>
                  </div>
                )}

                {/* Append Unicode range & preset */}
                {canEdit && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2.5">
                      <p className="mb-1.5 text-[11px] font-semibold text-[color:var(--color-ink-2)]">
                        {t('virtualKeyboard.rangeHeading')}
                      </p>
                      <div className="flex items-end gap-1.5">
                        <label className="flex min-w-0 flex-1 flex-col gap-0.5 text-[11px] text-[color:var(--color-ink-3)]">
                          <span>{t('virtualKeyboard.rangeStart')}</span>
                          <input
                            type="text"
                            value={rangeStart}
                            onChange={(e) => setRangeStart(e.target.value)}
                            className="fld font-mono text-[12px]"
                          />
                        </label>
                        <label className="flex min-w-0 flex-1 flex-col gap-0.5 text-[11px] text-[color:var(--color-ink-3)]">
                          <span>{t('virtualKeyboard.rangeEnd')}</span>
                          <input
                            type="text"
                            value={rangeEnd}
                            onChange={(e) => setRangeEnd(e.target.value)}
                            className="fld font-mono text-[12px]"
                          />
                        </label>
                        <button type="button" onClick={appendRange} className="btn btn-sm shrink-0">
                          {t('virtualKeyboard.rangeAppend')}
                        </button>
                      </div>
                    </div>

                    <div className="rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2.5">
                      <p className="mb-1.5 text-[11px] font-semibold text-[color:var(--color-ink-2)]">
                        {t('virtualKeyboard.presetHeading')}
                      </p>
                      <div className="flex items-end gap-1.5">
                        <div className="min-w-0 flex-1">
                          <Select
                            value={selectedPreset}
                            onChange={(v) => setSelectedPreset(v as BuiltinPresetId)}
                            ariaLabel={t('virtualKeyboard.presetHeading')}
                            className="fld w-full text-[12px]"
                            options={BUILTIN_KEYBOARD_PRESETS.map((preset) => ({
                              value: preset.id,
                              label: `${t(preset.i18nKey)} (${preset.keys.length})`,
                            }))}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={appendPreset}
                          className="btn btn-sm shrink-0"
                        >
                          {t('virtualKeyboard.presetAppend')}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--color-rule)] pt-2">
          <div className="min-h-4">
            {isDirty && (
              <span className="inline-flex items-center gap-1.5 text-[12px] text-[color:var(--color-ink-2)]">
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-[color:var(--color-sig)]"
                />
                <span>{t('virtualKeyboard.unsavedChanges')}</span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void requestClose()}
              className="btn btn-sm"
            >
              {t('virtualKeyboard.cancel')}
            </button>
            {canEdit && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="btn btn-sm btn-primary"
              >
                {saving ? t('virtualKeyboard.saving') : t('virtualKeyboard.save')}
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}
