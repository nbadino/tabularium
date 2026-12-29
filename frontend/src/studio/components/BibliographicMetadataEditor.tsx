/**
 * Project-level bibliographic metadata editor: two-column standard archival
 * fields, inline editable custom key-value rows, and Save metadata action.
 */
import { useState } from 'react'
import { Field, Select } from '../../app/ui'
import { useI18n } from '../../i18n'

export type MetadataPair = {
  key: string
  value: string
}

export type ProjectMetadata = {
  author: string
  date: string
  language: string
  script: string
  read_direction: '' | 'ltr' | 'rtl' | 'ttb'
  repository: string
  shelfmark: string
  rights: string
  attribution: string
  description: string
  custom: MetadataPair[]
}

export const EMPTY_PROJECT_METADATA: ProjectMetadata = {
  author: '',
  date: '',
  language: '',
  script: '',
  read_direction: '',
  repository: '',
  shelfmark: '',
  rights: '',
  attribution: '',
  description: '',
  custom: [],
}

export function normalizeProjectMetadata(raw: unknown): ProjectMetadata {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const str = (key: string) => (typeof obj[key] === 'string' ? (obj[key] as string) : '')
  const rawDir = str('read_direction')
  const read_direction: ProjectMetadata['read_direction'] =
    rawDir === 'ltr' || rawDir === 'rtl' || rawDir === 'ttb' ? rawDir : ''
  const custom: MetadataPair[] = Array.isArray(obj.custom)
    ? obj.custom
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === 'object'),
        )
        .map((item) => ({
          key: typeof item.key === 'string' ? item.key : '',
          value: typeof item.value === 'string' ? item.value : '',
        }))
    : []
  return {
    author: str('author'),
    date: str('date'),
    language: str('language'),
    script: str('script'),
    read_direction,
    repository: str('repository'),
    shelfmark: str('shelfmark'),
    rights: str('rights'),
    attribution: str('attribution'),
    description: str('description'),
    custom,
  }
}

export default function BibliographicMetadataEditor({
  metadata,
  canEdit,
  busy,
  saved,
  onChange,
  onSave,
}: {
  metadata: ProjectMetadata
  canEdit: boolean
  busy: boolean
  saved: boolean
  onChange: (next: ProjectMetadata) => void
  onSave: () => void
}) {
  const { t } = useI18n()
  const [nextRowId, setNextRowId] = useState(0)
  const [rowIds, setRowIds] = useState<number[]>(() => metadata.custom.map((_, i) => i))

  // Keep stable React keys aligned when metadata.custom changes from outside (e.g. project switch).
  const keys =
    rowIds.length === metadata.custom.length
      ? rowIds
      : metadata.custom.map((_, i) => nextRowId + i + 1)

  const scriptPresets = [
    { value: '', label: t('project.metadata.scriptUnset') },
    { value: 'Latin — Printed', label: t('project.metadata.scriptLatinPrinted') },
    { value: 'Latin — Handwritten', label: t('project.metadata.scriptLatinHandwritten') },
    { value: 'Arabic — Printed', label: t('project.metadata.scriptArabicPrinted') },
    { value: 'Arabic — Handwritten', label: t('project.metadata.scriptArabicHandwritten') },
    { value: 'Devanagari — Printed', label: t('project.metadata.scriptDevanagariPrinted') },
    { value: 'Cyrillic — Printed', label: t('project.metadata.scriptCyrillicPrinted') },
    { value: 'Greek — Printed', label: t('project.metadata.scriptGreekPrinted') },
    { value: 'Hebrew — Printed', label: t('project.metadata.scriptHebrewPrinted') },
  ]
  const scriptOptions =
    !metadata.script || scriptPresets.some((o) => o.value === metadata.script)
      ? scriptPresets
      : [{ value: metadata.script, label: metadata.script }, ...scriptPresets]

  const directionOptions = [
    { value: '', label: t('project.metadata.directionUnset') },
    { value: 'ltr', label: t('project.metadata.directionLtr') },
    { value: 'rtl', label: t('project.metadata.directionRtl') },
    { value: 'ttb', label: t('project.metadata.directionTtb') },
  ]

  const updateField = <K extends keyof ProjectMetadata>(field: K, value: ProjectMetadata[K]) => {
    onChange({ ...metadata, [field]: value })
  }

  const updateCustomRow = (index: number, patch: Partial<MetadataPair>) => {
    const nextCustom = metadata.custom.map((row, i) => (i === index ? { ...row, ...patch } : row))
    onChange({ ...metadata, custom: nextCustom })
  }

  const addCustomRow = () => {
    const id = Math.max(nextRowId, ...keys, 0) + 1
    setNextRowId(id)
    setRowIds([...keys, id])
    onChange({ ...metadata, custom: [...metadata.custom, { key: '', value: '' }] })
  }

  const removeCustomRow = (index: number) => {
    setRowIds(keys.filter((_, i) => i !== index))
    onChange({ ...metadata, custom: metadata.custom.filter((_, i) => i !== index) })
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (canEdit && !busy) onSave()
      }}
    >
      <p className="mb-4 text-[12px] text-[color:var(--color-ink-3)]">
        {t('project.metadata.caption')}
      </p>

      <fieldset disabled={!canEdit} className="min-w-0">
        <div className="grid grid-cols-1 gap-x-8 gap-y-3.5 md:grid-cols-2">
          <div className="space-y-3.5">
            <Field label={t('project.metadata.author')}>
              <input
                type="text"
                value={metadata.author}
                onChange={(e) => updateField('author', e.target.value)}
                className="fld"
              />
            </Field>
            <Field label={t('project.metadata.language')}>
              <input
                type="text"
                value={metadata.language}
                onChange={(e) => updateField('language', e.target.value)}
                className="fld"
              />
            </Field>
            <Field label={t('project.metadata.repository')}>
              <input
                type="text"
                value={metadata.repository}
                onChange={(e) => updateField('repository', e.target.value)}
                className="fld"
              />
            </Field>
            <Field label={t('project.metadata.rights')}>
              <input
                type="text"
                value={metadata.rights}
                onChange={(e) => updateField('rights', e.target.value)}
                className="fld"
              />
            </Field>
          </div>

          <div className="space-y-3.5">
            <Field label={t('project.metadata.date')}>
              <input
                type="text"
                value={metadata.date}
                onChange={(e) => updateField('date', e.target.value)}
                className="fld"
              />
            </Field>
            <Field label={t('project.metadata.script')}>
              <Select
                value={metadata.script}
                onChange={(v) => updateField('script', v)}
                disabled={!canEdit}
                ariaLabel={t('project.metadata.script')}
                className="fld truncate"
                options={scriptOptions}
              />
            </Field>
            <Field label={t('project.metadata.readDirection')}>
              <Select
                value={metadata.read_direction}
                onChange={(v) =>
                  updateField('read_direction', v === 'ltr' || v === 'rtl' || v === 'ttb' ? v : '')
                }
                disabled={!canEdit}
                ariaLabel={t('project.metadata.readDirection')}
                className="fld truncate"
                options={directionOptions}
              />
            </Field>
            <Field label={t('project.metadata.shelfmark')}>
              <input
                type="text"
                value={metadata.shelfmark}
                onChange={(e) => updateField('shelfmark', e.target.value)}
                className="fld"
              />
            </Field>
          </div>
        </div>

        <div className="mt-6">
          <h3 className="mb-2 text-[12px] font-semibold text-[color:var(--color-ink)]">
            {t('project.metadata.customHeading')}
          </h3>
          {metadata.custom.length > 0 && (
            <div className="grid grid-cols-[1fr_2fr_auto] gap-3 pb-1 text-[11px] font-medium text-[color:var(--color-ink-3)]">
              <span>{t('project.metadata.keyLabel')}</span>
              <span>{t('project.metadata.valueLabel')}</span>
              <span className="w-6" />
            </div>
          )}
          <div className="space-y-2">
            {metadata.custom.map((row, index) => (
              <div key={keys[index]} className="grid grid-cols-[1fr_2fr_auto] items-center gap-3">
                <input
                  type="text"
                  aria-label={t('project.metadata.keyAria')}
                  placeholder={t('project.metadata.keyLabel')}
                  value={row.key}
                  onChange={(e) => updateCustomRow(index, { key: e.target.value })}
                  className="fld"
                />
                <input
                  type="text"
                  aria-label={t('project.metadata.valueAria')}
                  placeholder={t('project.metadata.valueLabel')}
                  value={row.value}
                  onChange={(e) => updateCustomRow(index, { value: e.target.value })}
                  className="fld"
                />
                <button
                  type="button"
                  onClick={() => removeCustomRow(index)}
                  title={t('project.metadata.removeField')}
                  aria-label={t('project.metadata.removeField')}
                  className="flex h-7 w-7 items-center justify-center rounded text-[color:var(--color-ink-3)] hover:bg-[color:var(--color-fill)] hover:text-[color:var(--color-ink)] disabled:opacity-40"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <div className="mt-3">
            <button type="button" onClick={addCustomRow} className="btn btn-sm">
              {t('project.metadata.addField')}
            </button>
          </div>
        </div>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          <button type="submit" disabled={!canEdit || busy} className="btn btn-sm btn-primary">
            {busy ? t('project.metadata.saving') : t('project.metadata.save')}
          </button>
          <span className="text-[12px] text-[color:var(--color-ink-3)]">
            {saved ? t('project.metadata.saved') : t('project.metadata.includedHint')}
          </span>
        </div>
      </fieldset>
    </form>
  )
}
