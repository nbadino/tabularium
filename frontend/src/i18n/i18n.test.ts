import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_LOCALE, dicts, getLocale, LOCALES, load, setLocale, t, tn } from './index'
import { it as itDict } from './it'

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
      const itVal = (dicts.it.errors.codes as Record<string, string>)[code]
      const enVal = (dicts.en.errors.codes as Record<string, string>)[code]
      const frVal = (dicts.fr.errors.codes as Record<string, string>)[code]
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
})
