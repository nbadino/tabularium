import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en as enDict } from './en'
import { fr as frDict } from './fr'
import {
  __testing,
  DEFAULT_LOCALE,
  getLocale,
  initI18n,
  LOCALES,
  load,
  preloadLocales,
  setLocale,
  t,
  tn,
} from './index'
import { type Dict, it as itDict } from './it'

// Vitest runs in a Node environment: we provide only the DOM fragment the language selector uses,
// without introducing a full browser dependency.
vi.stubGlobal('document', { documentElement: { lang: '' } })

/** Save and restore the language around every test. */
const withLocale = (lang: (typeof LOCALES)[number], fn: () => void) => {
  const prev = getLocale()
  setLocale(lang)
  try {
    fn()
  } finally {
    setLocale(prev)
  }
}

describe('default language', () => {
  const KEY = 'tabularium.locale'
  const withStored = (value: string | null, fn: () => void) => {
    const prev = localStorage.getItem(KEY)
    if (value === null) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, value)
    try {
      fn()
    } finally {
      if (prev === null) localStorage.removeItem(KEY)
      else localStorage.setItem(KEY, prev)
    }
  }

  it('a browser that never chose a language reads English', () => {
    expect(DEFAULT_LOCALE).toBe('en')
    withStored(null, () => expect(load()).toBe('en'))
    withStored('de', () => expect(load()).toBe('en'))
  })

  it('a stored choice is kept, Italian included', () => {
    withStored('it', () => expect(load()).toBe('it'))
    withStored('fr', () => expect(load()).toBe('fr'))
    withStored('en', () => expect(load()).toBe('en'))
  })
})

describe('i18n', () => {
  it('translates simple keys in all the languages', () => {
    for (const l of LOCALES) {
      withLocale(l, () => {
        expect(t('nav.archive').length).toBeGreaterThan(0)
        expect(t('nav.projects').length).toBeGreaterThan(0)
        expect(t('common.chooseProject').length).toBeGreaterThan(0)
        expect(t('vocab.status.approved').length).toBeGreaterThan(0)
      })
    }
  })

  it('interpola i segnaposto {var}', () => {
    withLocale('it', () => {
      expect(t('home.progress', { pct: 42 })).toBe('Avanzamento 42%')
      expect(t('project.typeNameHint', { name: 'X' })).toContain('X')
      expect(t('errors.imageLoad', { url: 'u' })).toBe('impossibile caricare u')
    })
    withLocale('en', () => {
      expect(t('home.progress', { pct: 42 })).toBe('Progress 42%')
    })
  })

  it('returns the key when it is missing', () => {
    withLocale('it', () => {
      expect(t('xxx.none')).toBe('xxx.none')
    })
  })

  it('uses the one/other plurals correctly', () => {
    for (const l of LOCALES) {
      withLocale(l, () => {
        const one = tn('common.pagesCount', 1)
        const many = tn('common.pagesCount', 3)
        expect(one).not.toBe(many)
        expect(one).toContain('1')
        expect(many).toContain('3')
      })
    }
    // italiano: 0 → plurale; francese: 0 → singolare
    withLocale('it', () => {
      expect(tn('common.pagesCount', 0)).toContain('0 pagine')
    })
    withLocale('fr', () => {
      expect(tn('common.pagesCount', 0)).toContain('0 page')
      expect(tn('common.pagesCount', 1)).toContain('1 page')
    })
  })

  it('resolves the mixed nodes (plural + subkeys) and the subkeys', () => {
    withLocale('it', () => {
      expect(tn('common.pagesCount', 1)).toBe('1 pagina')
      expect(tn('common.pagesCount', 4)).toBe('4 pagine')
      expect(t('common.chooseProject')).toBe('— scegli progetto —')
    })
  })

  it('every key of the Italian dictionary resolves in all the languages', () => {
    // The structure is enforced by the types (Dict); here we check at runtime that no key stays
    // unresolved because of shape or plural errors.
    const walk = (
      node: Record<string, unknown>,
      prefix: string,
      onLeaf: (path: string) => void,
    ) => {
      for (const [k, v] of Object.entries(node)) {
        const path = prefix ? `${prefix}.${k}` : k
        if (typeof v === 'string') onLeaf(path)
        else if (v && typeof v === 'object' && 'one' in v && 'other' in v) onLeaf(path)
        else if (v && typeof v === 'object') walk(v as Record<string, unknown>, path, onLeaf)
      }
    }
    const paths: string[] = []
    walk(itDict, '', (p) => paths.push(p))
    expect(paths.length).toBeGreaterThan(400)
    for (const l of LOCALES) {
      withLocale(l, () => {
        for (const path of paths) {
          const value = t(path)
          expect(value, `chiave non risolta in ${l}: ${path}`).not.toBe(path)
        }
      })
    }
  })

  it('persists the language and updates document.lang', () => {
    // in the node runner without a DOM `document` does not exist: implicit skip.
    withLocale('it', () => {
      setLocale('fr')
      expect(getLocale()).toBe('fr')
      if (typeof document !== 'undefined') {
        expect(document.documentElement.lang).toBe('fr')
      }
      setLocale('it')
      expect(getLocale()).toBe('it')
    })
  })

  it('has translations and matching placeholders for every backend ERROR_CODES entry', () => {
    const errorsPyPath = path.resolve(__dirname, '../../../backend/app/errors.py')
    const source = fs.readFileSync(errorsPyPath, 'utf-8')
    const blockMatch =
      /ERROR_CODES\s*:\s*frozenset\[str\]\s*=\s*frozenset\(\s*\{([\s\S]*?)\}\s*\)/.exec(source)
    expect(blockMatch, 'ERROR_CODES block not found in backend/app/errors.py').not.toBeNull()
    const codes = Array.from(blockMatch![1].matchAll(/"([a-z0-9_]+)"/g), (m) => m[1])
    expect(codes.length).toBeGreaterThan(200)

    const placeholders = (s: string) => Array.from(s.matchAll(/\{(\w+)\}/g), (m) => m[1]).sort()

    for (const code of codes) {
      const itVal = (itDict.errors.codes as Record<string, string>)[code]
      const enVal = (enDict.errors.codes as Record<string, string>)[code]
      const frVal = (frDict.errors.codes as Record<string, string>)[code]
      expect(itVal, `missing it translation for errors.codes.${code}`).toBeTruthy()
      expect(enVal, `missing en translation for errors.codes.${code}`).toBeTruthy()
      expect(frVal, `missing fr translation for errors.codes.${code}`).toBeTruthy()
      expect(placeholders(enVal), `placeholder mismatch in en for ${code}`).toEqual(
        placeholders(itVal),
      )
      expect(placeholders(frVal), `placeholder mismatch in fr for ${code}`).toEqual(
        placeholders(itVal),
      )
    }
  })

  it('has no unreferenced leaf keys across frontend/src and backend/app', () => {
    // Explicit, minimal allowlist of prefixes constructed dynamically via template literals,
    // string concatenation, or Python f-strings. Adding a new dynamic lookup requires
    // documenting its prefix here rather than silently bypassing the unused-key guard.
    const DYNAMIC_KEY_PREFIXES: readonly string[] = [
      'about.', // pages/about/AboutPage.tsx, AboutExample.tsx, AboutModels.tsx, AboutPlan.tsx
      'annotate.transformEngine_', // studio/components/TransformDrawer.tsx
      'annotate.view', // studio/components/StudioHeader.tsx
      'cloud.control.', // app/cloud/InstanceStatus.tsx, app/cloud/vast/ServerStep.tsx
      'consensus.degree.', // studio/components/ConsensusPane.tsx
      'consensus.history.kind.', // studio/components/ConsensusHistory.tsx
      'consensus.kind.', // studio/components/ConsensusPane.tsx, TableWorkspacePanel.tsx
      'consensus.layoutDegree.', // studio/components/ConsensusPane.tsx
      'consensus.rule.', // studio/components/ConsensusPane.tsx, TableWorkspacePanel.tsx
      'consensus.state.', // pages/ConsensusPanel.tsx
      'content.phase.', // studio/components/LiveStream.tsx
      'errors.codes.', // lib/errors.ts (also checked against backend/app/errors.py above)
      'evaluate.headline.', // pages/EvaluationPage.tsx
      'history.trigger.', // studio/components/PageHistoryDrawer.tsx
      'labelNames.', // i18n/labelName.ts
      'localCompute.reason.', // app/models/registry.ts
      'modelsHub.dest.', // app/models/DestinationPicker.tsx
      'modelsHub.hostBlocker.', // app/models/ModelPicker.tsx
      'modelsHub.llamaIndex.', // app/models/LlamaIndexSetup.tsx
      'modelsHub.local.', // app/models/LocalSetup.tsx
      'modelsHub.task.', // app/models/ModelPicker.tsx
      'project.activity.', // app/ActivityFeed.tsx
      'projects.step', // pages/ProjectsPage.tsx
      'recognition.export.', // app/ExportDialog.tsx, app/RunExport.tsx
      'recognition.filter.', // pages/ResultsPage.tsx
      'recognition.provider.', // pages/RecognizePage.tsx, ResultsPage.tsx, ModelsHubPage.tsx, etc.
      'settings.paddleLayoutShape.', // backend/app/models/types.py
      'settings.paddleWorkflow.', // backend/app/models/types.py
      'settings.params.', // pages/settings/ModelSettingsSection.tsx
      'sidebar.filter.', // studio/components/PageSidebar.tsx
      'sidebar.sumsFailed', // studio/components/PageSidebar.tsx
      'sidebar.sumsOk', // studio/components/PageSidebar.tsx
      'table.', // studio/components/SplitColumnDialog.tsx, TableWorkspacePanel.tsx, StructureRepairsMenu.tsx
      'tags.attr.', // studio/components/TaggedTextEditor.tsx
      'tags.type.', // studio/components/TaggedTextEditor.tsx
      'team.filter.', // pages/ProjectsPage.tsx
      'training.comparison.metrics.', // pages/training/TrainingDashboard.tsx
      'training.comparison.phases.', // pages/training/TrainingDashboard.tsx
      'training.comparison.verdicts.', // pages/training/TrainingDashboard.tsx
      'training.dashboard.activity.', // pages/training/TrainingDashboard.tsx
      'training.dashboard.prepare_', // pages/training/TrainingDashboard.tsx
      'training.dashboard.shortPhases.', // pages/training/TrainingDashboard.tsx
      'training.envNote.', // pages/training/TrainingConfigForm.tsx
      'training.gold.reasons.', // pages/training/GoldEvalPanel.tsx
      'training.where.', // pages/training/TrainingConfigForm.tsx
      'users.role', // app/Layout.tsx, pages/UsersPage.tsx, pages/settings/AccountSection.tsx
      'vocab.family.', // lib/vocab.ts
      'vocab.pageType.', // lib/vocab.ts
      'vocab.runState.', // lib/vocab.ts
      'vocab.splitStrategy.', // lib/vocab.ts
      'vocab.status.', // lib/vocab.ts
      'vocab.trainType.', // lib/vocab.ts
      'work.filter.', // studio/components/PageSidebar.tsx
      'work.state.', // studio/components/PageWorkControl.tsx
      'zip.reason.', // app/ZipImportDialog.tsx
    ]

    const collectLeaves = (node: Record<string, unknown>, prefix: string, out: string[]) => {
      for (const [k, v] of Object.entries(node)) {
        const key = prefix ? `${prefix}.${k}` : k
        if (typeof v === 'string') {
          out.push(key)
        } else if (v && typeof v === 'object') {
          const keys = Object.keys(v)
          if (
            keys.length === 2 &&
            'one' in v &&
            'other' in v &&
            typeof (v as Record<string, unknown>).one === 'string' &&
            typeof (v as Record<string, unknown>).other === 'string'
          ) {
            out.push(key)
          } else {
            collectLeaves(v as Record<string, unknown>, key, out)
          }
        }
      }
    }

    const walkFiles = (dir: string, exts: readonly string[], skip: Set<string>, out: string[]) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (skip.has(full)) continue
        if (entry.isDirectory()) {
          walkFiles(full, exts, skip, out)
        } else if (exts.some((ext) => entry.name.endsWith(ext))) {
          out.push(full)
        }
      }
    }

    const frontendSrc = path.resolve(__dirname, '..')
    const backendApp = path.resolve(__dirname, '../../../backend/app')
    const dictFiles = new Set([
      path.resolve(__dirname, 'en.ts'),
      path.resolve(__dirname, 'it.ts'),
      path.resolve(__dirname, 'fr.ts'),
    ])

    const sourceFiles: string[] = []
    walkFiles(frontendSrc, ['.ts', '.tsx'], dictFiles, sourceFiles)
    walkFiles(backendApp, ['.py'], new Set(), sourceFiles)

    // Collect every dotted identifier token across frontend/src and backend/app for O(1) exact lookup.
    const referencedTokens = new Set<string>()
    const tokenRe = /[A-Za-z0-9_]+(?:\.[A-Za-z0-9_-]+)+/g
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, 'utf-8')
      tokenRe.lastIndex = 0
      for (let m = tokenRe.exec(content); m !== null; m = tokenRe.exec(content)) {
        referencedTokens.add(m[0])
      }
    }

    const leaves: string[] = []
    collectLeaves(itDict, '', leaves)

    const unused = leaves.filter(
      (key) =>
        !referencedTokens.has(key) &&
        !DYNAMIC_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)),
    )

    expect(
      unused,
      `Found ${unused.length} unreferenced i18n leaf key(s):\n${unused.join('\n')}`,
    ).toEqual([])
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('lazy locale loading', () => {
  afterEach(async () => {
    __testing.restoreLoaders()
    await preloadLocales()
    await setLocale('it')
  })

  it('loads an uncached locale lazily, caches it, and switches synchronously on repeat calls', async () => {
    const loaders = {
      en: vi.fn(async () => enDict),
      it: vi.fn(async () => itDict),
      fr: vi.fn(async () => frDict),
    }
    __testing.resetCache(loaders)

    await initI18n('en')
    expect(loaders.en).toHaveBeenCalledTimes(1)
    expect(loaders.it).not.toHaveBeenCalled()
    expect(loaders.fr).not.toHaveBeenCalled()
    expect(getLocale()).toBe('en')
    expect(t('home.progress', { pct: 42 })).toBe('Progress 42%')

    // First switch to fr loads the chunk asynchronously.
    await setLocale('fr')
    expect(loaders.fr).toHaveBeenCalledTimes(1)
    expect(getLocale()).toBe('fr')
    expect(localStorage.getItem('tabularium.locale')).toBe('fr')
    expect(document.documentElement.lang).toBe('fr')

    // Repeat switches between cached locales apply synchronously without re-fetching.
    void setLocale('en')
    expect(getLocale()).toBe('en')
    expect(loaders.en).toHaveBeenCalledTimes(1)
    void setLocale('fr')
    expect(getLocale()).toBe('fr')
    expect(loaders.fr).toHaveBeenCalledTimes(1)
  })

  it('ignores stale out-of-order responses during rapid language toggling', async () => {
    const itPending = deferred<Dict>()
    const frPending = deferred<Dict>()
    __testing.resetCache({
      en: vi.fn(async () => enDict),
      it: vi.fn(() => itPending.promise),
      fr: vi.fn(() => frPending.promise),
    })

    await initI18n('en')

    const first = setLocale('it')
    const second = setLocale('fr')

    // Latest requested locale resolves first.
    frPending.resolve(frDict)
    await second
    expect(getLocale()).toBe('fr')
    expect(localStorage.getItem('tabularium.locale')).toBe('fr')
    expect(document.documentElement.lang).toBe('fr')

    // Earlier request resolves afterwards and must not overwrite the latest choice.
    itPending.resolve(itDict)
    await first
    expect(getLocale()).toBe('fr')
    expect(localStorage.getItem('tabularium.locale')).toBe('fr')
    expect(document.documentElement.lang).toBe('fr')
  })

  it('cancels an in-flight uncached switch if the user switches back to a cached locale', async () => {
    const frPending = deferred<Dict>()
    __testing.resetCache({
      en: vi.fn(async () => enDict),
      fr: vi.fn(() => frPending.promise),
    })

    await initI18n('en')

    const pending = setLocale('fr')
    // Switch back to already-cached English before French resolves.
    void setLocale('en')
    expect(getLocale()).toBe('en')

    frPending.resolve(frDict)
    await pending
    expect(getLocale()).toBe('en')
    expect(document.documentElement.lang).toBe('en')
  })

  it('keeps the current working language on transient chunk errors and allows retries', async () => {
    let shouldFail = true
    const frLoader = vi.fn(async () => {
      if (shouldFail) throw new Error('network error')
      return frDict
    })
    __testing.resetCache({
      en: vi.fn(async () => enDict),
      fr: frLoader,
    })

    await initI18n('en')
    localStorage.setItem('tabularium.locale', 'en')

    await setLocale('fr')
    expect(frLoader).toHaveBeenCalledTimes(1)
    expect(getLocale()).toBe('en')
    expect(localStorage.getItem('tabularium.locale')).toBe('en')
    expect(document.documentElement.lang).toBe('en')
    expect(t('home.progress', { pct: 10 })).toBe('Progress 10%')

    // Retry after transient failure recovers cleanly.
    shouldFail = false
    await setLocale('fr')
    expect(frLoader).toHaveBeenCalledTimes(2)
    expect(getLocale()).toBe('fr')
    expect(localStorage.getItem('tabularium.locale')).toBe('fr')
    expect(document.documentElement.lang).toBe('fr')
  })

  it('falls back to DEFAULT_LOCALE in initI18n if the stored locale chunk fails', async () => {
    __testing.resetCache({
      en: vi.fn(async () => enDict),
      fr: vi.fn(async () => {
        throw new Error('chunk missing')
      }),
    })

    await initI18n('fr')
    expect(getLocale()).toBe(DEFAULT_LOCALE)
    expect(document.documentElement.lang).toBe(DEFAULT_LOCALE)
    expect(t('home.progress', { pct: 5 })).toBe('Progress 5%')
  })
})
