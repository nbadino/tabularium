/**
 * Settings: four administrative zones, only one dominant at a time.
 *
 * Before, it was a single column of seven stacked modules — account, general, inference card,
 * compute profiles, backup, model for the prefill, environment — where three of those modules
 * wrote the same configuration and none said which was in force. The mosaic's density holds a
 * dense form, not seven different subjects in a row.
 *
 * Model, provider and endpoint live in the Models hub; here remain the advanced per-model
 * parameters, so the active preset can be checked and adjusted.
 */
import { useEffect, useState } from 'react'
import { Navigate, useSearchParams } from 'react-router'
import { useAuth, useCanAdminister } from '../../app/auth'
import { PageHeader } from '../../app/ui'
import { useUnsavedChangesGuard } from '../../app/unsavedChanges'
import { useI18n } from '../../i18n'
import { apiGet } from '../../lib/api'
import type { HealthResponse } from '../../lib/types'
import AccountSection from './AccountSection'
import DataSection from './DataSection'
import EnvironmentSection from './EnvironmentSection'
import InstanceSection from './InstanceSection'

/** Every zone receives only what changes its behaviour: who governs. */
export interface SectionProps {
  isAdmin: boolean
}

const SECTIONS: Array<{
  id: string
  labelKey: string
  Section: (props: SectionProps) => React.ReactElement
}> = [
  { id: 'account', labelKey: 'settings.tabAccount', Section: AccountSection },
  { id: 'instance', labelKey: 'settings.tabInstance', Section: InstanceSection },
  { id: 'data', labelKey: 'settings.tabData', Section: DataSection },
  { id: 'environment', labelKey: 'settings.tabEnv', Section: EnvironmentSection },
]

/** Backwards-compatible Italian query aliases for `?s=`. */
const SECTION_ALIASES: Record<string, string> = {
  istanza: 'instance',
  dati: 'data',
  ambiente: 'environment',
}

export default function SettingsPage() {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const { hasUnsavedChanges, confirmIfDirty } = useUnsavedChangesGuard()
  // The version lives here, not in the user menu: it is needed when reporting a problem, not on
  // every page.
  const [version, setVersion] = useState<string | null>(null)
  useEffect(() => {
    apiGet<HealthResponse>('/health')
      .then((h) => setVersion(h.version))
      .catch(() => {})
  }, [])

  const { user } = useAuth()
  const isAdmin = useCanAdminister()
  const visibleSections = isAdmin ? SECTIONS : [SECTIONS[0]]

  const rawSection = params.get('s')
  // Compatibility with old links: model and provider now have a single home, the Models hub,
  // instead of being duplicated in the settings.
  if (rawSection === 'calcolo' || rawSection === 'modelli' || rawSection === 'models') {
    return <Navigate to="/models" replace />
  }

  const requestedSection = rawSection ? (SECTION_ALIASES[rawSection] ?? rawSection) : null
  // In local mode (`TABULARIUM_AUTH=off`, `user === null`), Account only shows an informational
  // notice, so default to Instance while keeping Account accessible as a tab.
  const defaultSection =
    user === null
      ? (visibleSections.find((s) => s.id === 'instance') ?? visibleSections[0])
      : visibleSections[0]
  const current =
    (requestedSection ? visibleSections.find((s) => s.id === requestedSection) : undefined) ??
    defaultSection
  const Section = current.Section

  const selectSection = (sectionId: string) => {
    if (sectionId === current.id) return
    const next: Record<string, string> = sectionId === defaultSection.id ? {} : { s: sectionId }
    if (!hasUnsavedChanges()) {
      setParams(next)
      return
    }
    void confirmIfDirty().then((ok) => {
      if (ok) setParams(next)
    })
  }

  return (
    <div className="p-3">
      <PageHeader
        title={t('settings.title')}
        className="pb-2"
        aux={
          version && (
            <span className="mono text-[12px] text-[color:var(--color-ink-3)]">
              Tabularium v{version}
            </span>
          )
        }
      />

      <nav
        aria-label={t('settings.sections')}
        className="-mx-3 flex overflow-x-auto border-b border-[color:var(--color-rule)]"
      >
        <span className="w-px shrink-0 bg-[color:var(--color-rule)]" />
        {visibleSections.map((section) => (
          <button
            key={section.id}
            type="button"
            onClick={() => selectSection(section.id)}
            aria-current={section.id === current.id ? 'page' : undefined}
            className="shrink-0"
          >
            <span className="navtab" data-active={section.id === current.id}>
              {t(section.labelKey)}
            </span>
          </button>
        ))}
      </nav>

      {/* `key`: the change of zone is an in-place swap, not an accumulation. */}
      <div key={current.id} className="swap pt-3">
        <Section isAdmin={isAdmin} />
      </div>
    </div>
  )
}
