/**
 * i18n — the app's localisation infrastructure.
 *
 * The interface is multilingual (Italian/English/French); the backend speaks English in its
 * identifiers. This module is a light library without dependencies: three typed dictionaries
 * (it/en/fr), `{var}` interpolation, plurals per language and persistence of the choice in
 * localStorage.
 *
 * The state is a small modular store: `useI18n()` subscribes the components through
 * `useSyncExternalStore`, so when the language changes everything that uses `t`/`tn` — even
 * inside helpers such as `vocab.ts` or `errors.ts` — is updated.
 */
import { useSyncExternalStore } from 'react'
import { it, type Dict } from './it'
import { en } from './en'
import { fr } from './fr'

export type Locale = 'it' | 'en' | 'fr'
export type { Dict }

export const LOCALES: Locale[] = ['it', 'en', 'fr']

export const LOCALE_LABELS: Record<Locale, string> = {
  it: 'Italiano',
  en: 'English',
  fr: 'Français',
}

export const dicts: Record<Locale, Dict> = { it, en, fr }

const KEY = 'tabularium.locale'

/** What a browser that never chose a language gets. */
export const DEFAULT_LOCALE: Locale = 'en'

/** The language chosen in the menu, kept in this browser; English without a choice. */
export function load(): Locale {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'it' || v === 'en' || v === 'fr') return v
  } catch {
    /* storage unavailable: no stored choice */
  }
  return DEFAULT_LOCALE
}

let current: Locale = load()
if (typeof document !== 'undefined') document.documentElement.lang = current
const listeners = new Set<() => void>()

function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function getSnapshot(): Locale {
  return current
}

export function getLocale(): Locale {
  return current
}

export function setLocale(locale: Locale): void {
  if (locale === current) return
  current = locale
  try {
    localStorage.setItem(KEY, locale)
  } catch {
    /* storage not available */
  }
  // The module can also be imported in Node tests or during prerendering.
  if (typeof document !== 'undefined') document.documentElement.lang = locale
  listeners.forEach((fn) => fn())
}

/** Fallback order: the current language first, then English, then the Italian base. */
function fallbackOrder(): Locale[] {
  return [current, ...(['en', 'it', 'fr'] as Locale[]).filter((l) => l !== current)]
}

export type PluralLeaf = { one: string; other: string }
type Leaf = string | PluralLeaf
interface DictNode {
  [k: string]: Leaf | DictNode
}

function isLeaf(v: unknown): v is Leaf {
  if (typeof v === 'string') return true
  if (typeof v !== 'object' || v === null) return false
  const keys = Object.keys(v)
  // plural leaf: ONLY the keys one/other are allowed. A node with other keys (e.g. {one, other,
  // why}) is a nested object, not a leaf.
  return (
    keys.length === 2 &&
    'one' in v &&
    'other' in v &&
    typeof (v as PluralLeaf).one === 'string' &&
    typeof (v as PluralLeaf).other === 'string'
  )
}

function getLeaf(dict: Dict, path: string[]): Leaf | undefined {
  let node: DictNode = dict as unknown as DictNode
  for (let i = 0; i < path.length; i++) {
    const k = path[i]
    const next = node[k]
    if (next == null) return undefined
    if (isLeaf(next)) {
      return i === path.length - 1 ? (next as Leaf) : undefined
    }
    node = next
  }
  return undefined
}

function interp(s: string, vars?: Record<string, string | number>): string {
  if (!vars) return s
  return s.replace(/\{(\w+)\}/g, (_, k: string) =>
    k in vars ? String(vars[k]) : `{${k}}`,
  )
}

function pluralForm(locale: Locale, n: number): 'one' | 'other' {
  // French uses the singular for zero too; it/en do not.
  if (locale === 'fr') return n <= 1 ? 'one' : 'other'
  return n === 1 ? 'one' : 'other'
}

/** Translate a key (e.g. `home.nextStep`), with optional interpolation. */
export function t(key: string, vars?: Record<string, string | number>): string {
  const path = key.split('.')
  for (const l of fallbackOrder()) {
    const leaf = getLeaf(dicts[l], path)
    if (typeof leaf === 'string') return interp(leaf, vars)
    if (leaf) return interp(leaf.other, vars)
  }
  return key
}

/** Translate a plural key: `n=1` uses the "one" form, otherwise "other". */
export function tn(
  key: string,
  n: number,
  vars?: Record<string, string | number>,
): string {
  const path = key.split('.')
  const v = { ...vars, count: n }
  for (const l of fallbackOrder()) {
    const leaf = getLeaf(dicts[l], path)
    if (typeof leaf === 'string') return interp(leaf, v)
    if (leaf) return interp(leaf[pluralForm(l, n)], v)
  }
  return key
}

export interface I18n {
  locale: Locale
  setLocale: (locale: Locale) => void
  t: (key: string, vars?: Record<string, string | number>) => string
  tn: (key: string, n: number, vars?: Record<string, string | number>) => string
}

/** Subscribes the component to the language change and returns the helpers. */
export function useI18n(): I18n {
  const locale = useSyncExternalStore(subscribe, getSnapshot)
  return {
    locale,
    setLocale,
    t,
    tn,
  }
}
