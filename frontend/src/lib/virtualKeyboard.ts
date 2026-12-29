/**
 * Project-shared virtual keyboard: presets, validation, Unicode range expansion,
 * JSON import/export, Alt shortcut matching, and shared React hook.
 */
import { useCallback, useEffect, useState } from 'react'
import { apiGet, apiPut } from './api'
import type {
  VirtualKeyboardDirection,
  VirtualKeyboardGroup,
  VirtualKeyboardKey,
  VirtualKeyboardLayout,
  VirtualKeyboardOut,
} from './types'

export const VIRTUAL_KEYBOARD_MAX_KEYS = 200

export type BuiltinPresetId =
  'diacritics' | 'paleography' | 'currencies' | 'fractions' | 'arabic' | 'hebrew' | 'syriac'

export interface BuiltinKeyboardPreset {
  id: BuiltinPresetId
  i18nKey: string
  dir?: 'rtl'
  keys: VirtualKeyboardKey[]
}

const k = (
  id: string,
  value: string,
  description?: string,
  shortcut?: string,
  label?: string,
): VirtualKeyboardKey => ({
  id,
  value,
  ...(label ? { label } : {}),
  ...(description ? { description } : {}),
  ...(shortcut ? { shortcut } : {}),
})

export const DEFAULT_PROJECT_KEYBOARD: VirtualKeyboardLayout = {
  version: 1,
  groups: [
    {
      id: 'project_set',
      name: 'Project set',
      keys: [
        k('k-long-s', 'ſ', 'Latin small letter long s', 'Alt+S'),
        k('k-ae', 'æ', 'Latin small letter ae', 'Alt+A'),
        k('k-oe', 'œ', 'Latin small ligature oe'),
        k('k-sharp-s', 'ß', 'Latin small letter sharp s'),
        k('k-pound', '£', 'Pound sign', 'Alt+L'),
        k('k-lira', '₤', 'Lira sign'),
        k('k-section', '§', 'Section sign'),
        k('k-pilcrow', '¶', 'Pilcrow sign'),
        k('k-dagger', '†', 'Dagger'),
        k('k-ddagger', '‡', 'Double dagger'),
        k('k-degree', '°', 'Degree sign'),
        k('k-numero', '№', 'Numero sign'),
        k('k-half', '½', 'Vulgar fraction one half', 'Alt+1'),
        k('k-quarter', '¼', 'Vulgar fraction one quarter'),
        k('k-three-quarters', '¾', 'Vulgar fraction three quarters'),
        k('k-a-grave', 'à', 'Latin small letter a with grave'),
        k('k-e-grave', 'è', 'Latin small letter e with grave'),
        k('k-e-acute', 'é', 'Latin small letter e with acute'),
        k('k-o-grave', 'ò', 'Latin small letter o with grave'),
        k('k-u-grave', 'ù', 'Latin small letter u with grave'),
      ],
    },
  ],
}

export const BUILTIN_KEYBOARD_PRESETS: BuiltinKeyboardPreset[] = [
  {
    id: 'diacritics',
    i18nKey: 'virtualKeyboard.presets.diacritics',
    keys: [
      k('d-a-grave', 'à', 'a grave'),
      k('d-e-grave', 'è', 'e grave'),
      k('d-e-acute', 'é', 'e acute'),
      k('d-i-grave', 'ì', 'i grave'),
      k('d-o-grave', 'ò', 'o grave'),
      k('d-u-grave', 'ù', 'u grave'),
      k('d-a-circ', 'â', 'a circumflex'),
      k('d-e-circ', 'ê', 'e circumflex'),
      k('d-i-circ', 'î', 'i circumflex'),
      k('d-o-circ', 'ô', 'o circumflex'),
      k('d-u-circ', 'û', 'u circumflex'),
      k('d-a-uml', 'ä', 'a diaeresis'),
      k('d-e-uml', 'ë', 'e diaeresis'),
      k('d-i-uml', 'ï', 'i diaeresis'),
      k('d-o-uml', 'ö', 'o diaeresis'),
      k('d-u-uml', 'ü', 'u diaeresis'),
      k('d-c-ced', 'ç', 'c cedilla'),
      k('d-n-tilde', 'ñ', 'n tilde'),
      k('d-a-macron', 'ā', 'a macron'),
      k('d-e-macron', 'ē', 'e macron'),
    ],
  },
  {
    id: 'paleography',
    i18nKey: 'virtualKeyboard.presets.paleography',
    keys: [
      k('p-long-s', 'ſ', 'Long s'),
      k('p-ae', 'æ', 'Ligature ae'),
      k('p-AE', 'Æ', 'Capital ligature AE'),
      k('p-oe', 'œ', 'Ligature oe'),
      k('p-OE', 'Œ', 'Capital ligature OE'),
      k('p-sharp-s', 'ß', 'Sharp s'),
      k('p-thorn', 'þ', 'Thorn'),
      k('p-eth', 'ð', 'Eth'),
      k('p-yogh', 'ȝ', 'Yogh'),
      k('p-r-rotunda', 'ꝛ', 'R rotunda'),
      k('p-tironian-et', '⁊', 'Tironian et'),
      k('p-per', 'ꝑ', 'Abbreviation per'),
      k('p-pro', 'ꝓ', 'Abbreviation pro'),
      k('p-quod', 'ꝗ', 'Abbreviation quod'),
      k('p-ff', 'ﬀ', 'Ligature ff'),
      k('p-fi', 'ﬁ', 'Ligature fi'),
      k('p-fl', 'ﬂ', 'Ligature fl'),
      k('p-st', 'ﬅ', 'Ligature long s t'),
      k('p-guillemet-l', '«', 'Left guillemet'),
      k('p-guillemet-r', '»', 'Right guillemet'),
    ],
  },
  {
    id: 'currencies',
    i18nKey: 'virtualKeyboard.presets.currencies',
    keys: [
      k('c-pound', '£', 'Pound sign'),
      k('c-lira', '₤', 'Lira sign'),
      k('c-florin', 'ƒ', 'Florin sign'),
      k('c-livre', '₶', 'Livre tournois sign'),
      k('c-pfennig', '₰', 'German penny sign'),
      k('c-spesmilo', '₷', 'Spesmilo sign'),
      k('c-currency', '¤', 'Generic currency sign'),
      k('c-section', '§', 'Section sign'),
      k('c-pilcrow', '¶', 'Pilcrow sign'),
      k('c-dagger', '†', 'Dagger'),
      k('c-ddagger', '‡', 'Double dagger'),
      k('c-degree', '°', 'Degree sign'),
      k('c-numero', '№', 'Numero sign'),
      k('c-prime', '′', 'Prime (feet / minutes)'),
      k('c-dprime', '″', 'Double prime (inches / seconds)'),
      k('c-emdash', '—', 'Em dash'),
      k('c-endash', '–', 'En dash'),
      k('c-ellipsis', '…', 'Horizontal ellipsis'),
      k('c-permille', '‰', 'Per mille sign'),
      k('c-ditto', '〃', 'Ditto mark'),
    ],
  },
  {
    id: 'fractions',
    i18nKey: 'virtualKeyboard.presets.fractions',
    keys: [
      k('f-1-2', '½', 'One half'),
      k('f-1-4', '¼', 'One quarter'),
      k('f-3-4', '¾', 'Three quarters'),
      k('f-1-3', '⅓', 'One third'),
      k('f-2-3', '⅔', 'Two thirds'),
      k('f-1-5', '⅕', 'One fifth'),
      k('f-2-5', '⅖', 'Two fifths'),
      k('f-3-5', '⅗', 'Three fifths'),
      k('f-4-5', '⅘', 'Four fifths'),
      k('f-1-6', '⅙', 'One sixth'),
      k('f-5-6', '⅚', 'Five sixths'),
      k('f-1-8', '⅛', 'One eighth'),
      k('f-3-8', '⅜', 'Three eighths'),
      k('f-5-8', '⅝', 'Five eighths'),
      k('f-7-8', '⅞', 'Seven eighths'),
      k('f-1-7', '⅐', 'One seventh'),
      k('f-1-9', '⅑', 'One ninth'),
      k('f-1-10', '⅒', 'One tenth'),
      k('f-0-3', '↉', 'Zero thirds'),
      k('f-slash', '⁄', 'Fraction slash'),
    ],
  },
  {
    id: 'arabic',
    i18nKey: 'virtualKeyboard.presets.arabic',
    dir: 'rtl',
    keys: [
      // Core Arabic alphabet
      k('ar-alef', 'ا', 'Arabic letter alef'),
      k('ar-beh', 'ب', 'Arabic letter beh'),
      k('ar-teh', 'ت', 'Arabic letter teh'),
      k('ar-theh', 'ث', 'Arabic letter theh'),
      k('ar-jeem', 'ج', 'Arabic letter jeem'),
      k('ar-hah', 'ح', 'Arabic letter hah'),
      k('ar-khah', 'خ', 'Arabic letter khah'),
      k('ar-dal', 'د', 'Arabic letter dal'),
      k('ar-thal', 'ذ', 'Arabic letter thal'),
      k('ar-reh', 'ر', 'Arabic letter reh'),
      k('ar-zain', 'ز', 'Arabic letter zain'),
      k('ar-seen', 'س', 'Arabic letter seen'),
      k('ar-sheen', 'ش', 'Arabic letter sheen'),
      k('ar-sad', 'ص', 'Arabic letter sad'),
      k('ar-dad', 'ض', 'Arabic letter dad'),
      k('ar-tah', 'ط', 'Arabic letter tah'),
      k('ar-zah', 'ظ', 'Arabic letter zah'),
      k('ar-ain', 'ع', 'Arabic letter ain'),
      k('ar-ghain', 'غ', 'Arabic letter ghain'),
      k('ar-feh', 'ف', 'Arabic letter feh'),
      k('ar-qaf', 'ق', 'Arabic letter qaf'),
      k('ar-kaf', 'ك', 'Arabic letter kaf'),
      k('ar-lam', 'ل', 'Arabic letter lam'),
      k('ar-meem', 'م', 'Arabic letter meem'),
      k('ar-noon', 'ن', 'Arabic letter noon'),
      k('ar-heh', 'ه', 'Arabic letter heh'),
      k('ar-waw', 'و', 'Arabic letter waw'),
      k('ar-yeh', 'ي', 'Arabic letter yeh'),
      // Hamza forms & ta marbuta / alef maksura
      k('ar-teh-marbuta', 'ة', 'Arabic letter teh marbuta'),
      k('ar-alef-maksura', 'ى', 'Arabic letter alef maksura'),
      k('ar-hamza', 'ء', 'Arabic letter hamza'),
      k('ar-alef-hamza-above', 'أ', 'Arabic letter alef with hamza above'),
      k('ar-alef-hamza-below', 'إ', 'Arabic letter alef with hamza below'),
      k('ar-alef-madda', 'آ', 'Arabic letter alef with madda above'),
      k('ar-waw-hamza', 'ؤ', 'Arabic letter waw with hamza above'),
      k('ar-yeh-hamza', 'ئ', 'Arabic letter yeh with hamza above'),
      // Ottoman & Persian letters
      k('ar-peh', 'پ', 'Arabic letter peh (Ottoman / Persian)'),
      k('ar-tcheh', 'چ', 'Arabic letter tcheh (Ottoman / Persian)'),
      k('ar-jeh', 'ژ', 'Arabic letter jeh (Ottoman / Persian)'),
      k('ar-gaf', 'گ', 'Arabic letter gaf (Ottoman / Persian)'),
      k('ar-keheh', 'ک', 'Arabic letter keheh (Ottoman / Persian)'),
      k('ar-farsi-yeh', 'ی', 'Arabic letter farsi yeh (Ottoman / Persian)'),
      // Harakat vowel & consonant marks
      k('ar-fatha', '\u064e', 'Arabic fatha', undefined, '◌\u064e'),
      k('ar-damma', '\u064f', 'Arabic damma', undefined, '◌\u064f'),
      k('ar-kasra', '\u0650', 'Arabic kasra', undefined, '◌\u0650'),
      k('ar-shadda', '\u0651', 'Arabic shadda', undefined, '◌\u0651'),
      k('ar-sukun', '\u0652', 'Arabic sukun', undefined, '◌\u0652'),
      k('ar-fathatan', '\u064b', 'Arabic fathatan', undefined, '◌\u064b'),
      k('ar-dammatan', '\u064c', 'Arabic dammatan', undefined, '◌\u064c'),
      k('ar-kasratan', '\u064d', 'Arabic kasratan', undefined, '◌\u064d'),
      k('ar-dagger-alef', '\u0670', 'Arabic superscript alef', undefined, '◌\u0670'),
      // Arabic punctuation
      k('ar-comma', '،', 'Arabic comma'),
      k('ar-semicolon', '؛', 'Arabic semicolon'),
      k('ar-question', '؟', 'Arabic question mark'),
    ],
  },
  {
    id: 'hebrew',
    i18nKey: 'virtualKeyboard.presets.hebrew',
    dir: 'rtl',
    keys: [
      // Hebrew consonants & final (sofit) forms
      k('he-alef', 'א', 'Hebrew letter alef'),
      k('he-bet', 'ב', 'Hebrew letter bet'),
      k('he-gimel', 'ג', 'Hebrew letter gimel'),
      k('he-dalet', 'ד', 'Hebrew letter dalet'),
      k('he-he', 'ה', 'Hebrew letter he'),
      k('he-vav', 'ו', 'Hebrew letter vav'),
      k('he-zayin', 'ז', 'Hebrew letter zayin'),
      k('he-het', 'ח', 'Hebrew letter het'),
      k('he-tet', 'ט', 'Hebrew letter tet'),
      k('he-yod', 'י', 'Hebrew letter yod'),
      k('he-kaf', 'כ', 'Hebrew letter kaf'),
      k('he-final-kaf', 'ך', 'Hebrew letter final kaf'),
      k('he-lamed', 'ל', 'Hebrew letter lamed'),
      k('he-mem', 'מ', 'Hebrew letter mem'),
      k('he-final-mem', 'ם', 'Hebrew letter final mem'),
      k('he-nun', 'נ', 'Hebrew letter nun'),
      k('he-final-nun', 'ן', 'Hebrew letter final nun'),
      k('he-samekh', 'ס', 'Hebrew letter samekh'),
      k('he-ayin', 'ע', 'Hebrew letter ayin'),
      k('he-pe', 'פ', 'Hebrew letter pe'),
      k('he-final-pe', 'ף', 'Hebrew letter final pe'),
      k('he-tsadi', 'צ', 'Hebrew letter tsadi'),
      k('he-final-tsadi', 'ץ', 'Hebrew letter final tsadi'),
      k('he-qof', 'ק', 'Hebrew letter qof'),
      k('he-resh', 'ר', 'Hebrew letter resh'),
      k('he-shin', 'ש', 'Hebrew letter shin'),
      k('he-tav', 'ת', 'Hebrew letter tav'),
      // Niqqud vowel & diacritic marks
      k('he-sheva', '\u05b0', 'Hebrew point sheva', undefined, '◌\u05b0'),
      k('he-hiriq', '\u05b4', 'Hebrew point hiriq', undefined, '◌\u05b4'),
      k('he-tsere', '\u05b5', 'Hebrew point tsere', undefined, '◌\u05b5'),
      k('he-segol', '\u05b6', 'Hebrew point segol', undefined, '◌\u05b6'),
      k('he-patah', '\u05b7', 'Hebrew point patah', undefined, '◌\u05b7'),
      k('he-qamats', '\u05b8', 'Hebrew point qamats', undefined, '◌\u05b8'),
      k('he-holam', '\u05b9', 'Hebrew point holam', undefined, '◌\u05b9'),
      k('he-qubuts', '\u05bb', 'Hebrew point qubuts', undefined, '◌\u05bb'),
      k('he-dagesh', '\u05bc', 'Hebrew point dagesh or mapiq', undefined, '◌\u05bc'),
      k('he-shin-dot', '\u05c1', 'Hebrew point shin dot', undefined, '◌\u05c1'),
      k('he-sin-dot', '\u05c2', 'Hebrew point sin dot', undefined, '◌\u05c2'),
      // Hebrew punctuation
      k('he-geresh', '׳', 'Hebrew punctuation geresh'),
      k('he-gershayim', '״', 'Hebrew punctuation gershayim'),
    ],
  },
  {
    id: 'syriac',
    i18nKey: 'virtualKeyboard.presets.syriac',
    dir: 'rtl',
    keys: [
      // Syriac alphabet
      k('syr-alaph', 'ܐ', 'Syriac letter alaph'),
      k('syr-beth', 'ܒ', 'Syriac letter beth'),
      k('syr-gamal', 'ܓ', 'Syriac letter gamal'),
      k('syr-dalath', 'ܕ', 'Syriac letter dalath'),
      k('syr-he', 'ܗ', 'Syriac letter he'),
      k('syr-waw', 'ܘ', 'Syriac letter waw'),
      k('syr-zain', 'ܙ', 'Syriac letter zain'),
      k('syr-heth', 'ܚ', 'Syriac letter heth'),
      k('syr-teth', 'ܛ', 'Syriac letter teth'),
      k('syr-yudh', 'ܝ', 'Syriac letter yudh'),
      k('syr-kaph', 'ܟ', 'Syriac letter kaph'),
      k('syr-lamadh', 'ܠ', 'Syriac letter lamadh'),
      k('syr-mim', 'ܡ', 'Syriac letter mim'),
      k('syr-nun', 'ܢ', 'Syriac letter nun'),
      k('syr-semkath', 'ܣ', 'Syriac letter semkath'),
      k('syr-e', 'ܥ', 'Syriac letter e'),
      k('syr-pe', 'ܦ', 'Syriac letter pe'),
      k('syr-sadhe', 'ܨ', 'Syriac letter sadhe'),
      k('syr-qaph', 'ܩ', 'Syriac letter qaph'),
      k('syr-rish', 'ܪ', 'Syriac letter rish'),
      k('syr-shin', 'ܫ', 'Syriac letter shin'),
      k('syr-taw', 'ܬ', 'Syriac letter taw'),
      // Syriac vowel marks & punctuation
      k('syr-pthaha', '\u0732', 'Syriac pthaha dotted', undefined, '◌\u0732'),
      k('syr-zqapha', '\u0735', 'Syriac zqapha dotted', undefined, '◌\u0735'),
      k('syr-rbasa', '\u0738', 'Syriac dotted zlama horizontal', undefined, '◌\u0738'),
      k('syr-hbasa', '\u073c', 'Syriac hbasa-esasa dotted', undefined, '◌\u073c'),
      k('syr-end-para', '܀', 'Syriac end of paragraph'),
      k('syr-full-stop', '܁', 'Syriac supralinear full stop'),
      k('syr-colon', '܃', 'Syriac supralinear colon'),
      k('syr-colon-left', '܆', 'Syriac colon skewed left'),
    ],
  },
]

const ALT_SHORTCUT_RE = /^alt\+([a-z0-9])$/i

export function normalizeAltShortcut(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const cleaned = raw.trim()
  if (!cleaned) return null
  const match = ALT_SHORTCUT_RE.exec(cleaned)
  if (!match) return null
  return `Alt+${match[1].toUpperCase()}`
}

export function isValidAltShortcutInput(raw: string): boolean {
  const cleaned = raw.trim()
  if (!cleaned) return true
  return ALT_SHORTCUT_RE.test(cleaned)
}

/**
 * Matches a KeyboardEvent against a normalized `Alt+<A-Z|0-9>` shortcut.
 * Uses `event.code` first so macOS Option+<key> (which alters `event.key`) works reliably.
 */
export function matchesAltShortcut(
  event: KeyboardEvent,
  shortcut: string | null | undefined,
): boolean {
  if (!shortcut || !event.altKey || event.ctrlKey || event.metaKey) return false
  const norm = normalizeAltShortcut(shortcut)
  if (!norm) return false
  const ch = norm.slice(4) // single uppercase A-Z or 0-9
  const expectedCode = /^[0-9]$/.test(ch) ? `Digit${ch}` : `Key${ch}`
  if (event.code === expectedCode) return true
  return event.key.toUpperCase() === ch
}

export function countKeyboardKeys(layout: Pick<VirtualKeyboardLayout, 'groups'>): number {
  return layout.groups.reduce((sum, g) => sum + g.keys.length, 0)
}

export function createKeyId(prefix = 'k'): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`
}

export function normalizeGroupDirection(
  raw: string | null | undefined,
): VirtualKeyboardDirection | undefined {
  if (raw === 'ltr' || raw === 'rtl') return raw
  return undefined
}

export function cloneKeyboardLayout(layout: VirtualKeyboardLayout): VirtualKeyboardLayout {
  return {
    version: layout.version ?? 1,
    groups: layout.groups.map((g) => {
      const dir = normalizeGroupDirection(g.dir)
      return {
        id: g.id,
        name: g.name,
        ...(dir ? { dir } : {}),
        keys: g.keys.map((item) => ({ ...item })),
      }
    }),
  }
}

export function areKeyboardLayoutsEqual(
  a: VirtualKeyboardLayout,
  b: VirtualKeyboardLayout,
): boolean {
  if ((a.version ?? 1) !== (b.version ?? 1)) return false
  if (a.groups.length !== b.groups.length) return false
  for (let i = 0; i < a.groups.length; i += 1) {
    const ga = a.groups[i]
    const gb = b.groups[i]
    if (ga.id !== gb.id || ga.name !== gb.name) return false
    if ((normalizeGroupDirection(ga.dir) ?? 'ltr') !== (normalizeGroupDirection(gb.dir) ?? 'ltr')) {
      return false
    }
    if (ga.keys.length !== gb.keys.length) return false
    for (let j = 0; j < ga.keys.length; j += 1) {
      const ka = ga.keys[j]
      const kb = gb.keys[j]
      if (
        ka.id !== kb.id ||
        ka.value !== kb.value ||
        (ka.label ?? '') !== (kb.label ?? '') ||
        (ka.description ?? '') !== (kb.description ?? '') ||
        (ka.shortcut ?? '') !== (kb.shortcut ?? '')
      ) {
        return false
      }
    }
  }
  return true
}

export type UnicodeRangeResult =
  | { ok: true; keys: VirtualKeyboardKey[] }
  | {
      ok: false
      code: 'invalid_hex' | 'reversed' | 'out_of_range' | 'too_many' | 'empty'
      count?: number
      max?: number
    }

/**
 * Expand an inclusive hexadecimal Unicode codepoint range (e.g. `00C0`..`00FF`)
 * into VirtualKeyboardKey entries, skipping control characters and UTF-16 surrogates.
 */
export function expandUnicodeRange(
  startHex: string,
  endHex: string,
  remainingCapacity: number,
): UnicodeRangeResult {
  const cleanStart = startHex.trim().replace(/^U\+/i, '').replace(/^0x/i, '')
  const cleanEnd = endHex.trim().replace(/^U\+/i, '').replace(/^0x/i, '')
  if (!/^[0-9a-fA-F]{1,6}$/.test(cleanStart) || !/^[0-9a-fA-F]{1,6}$/.test(cleanEnd)) {
    return { ok: false, code: 'invalid_hex' }
  }
  const start = parseInt(cleanStart, 16)
  const end = parseInt(cleanEnd, 16)
  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || end > 0x10ffff) {
    return { ok: false, code: 'out_of_range' }
  }
  if (start > end) {
    return { ok: false, code: 'reversed' }
  }

  const keys: VirtualKeyboardKey[] = []
  for (let cp = start; cp <= end; cp += 1) {
    // Skip C0/C1 control codes and UTF-16 surrogates
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff)) continue
    if (keys.length >= remainingCapacity) {
      return { ok: false, code: 'too_many', count: keys.length + 1, max: remainingCapacity }
    }
    const hex = cp.toString(16).toUpperCase().padStart(4, '0')
    keys.push({
      id: `u-${hex}-${Math.random().toString(36).slice(2, 6)}`,
      value: String.fromCodePoint(cp),
      description: `U+${hex}`,
    })
  }
  if (keys.length === 0) {
    return { ok: false, code: 'empty' }
  }
  return { ok: true, keys }
}

export type ParseKeyboardJsonResult =
  | { ok: true; layout: VirtualKeyboardLayout }
  | {
      ok: false
      code: 'syntax' | 'structure' | 'too_many_keys' | 'invalid_shortcut'
      detail: string
      count?: number
    }

export function parseVirtualKeyboardJson(raw: string): ParseKeyboardJsonResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return {
      ok: false,
      code: 'syntax',
      detail: err instanceof Error ? err.message : String(err),
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      code: 'structure',
      detail: 'Root JSON value must be an object with a "groups" array.',
    }
  }
  const obj = parsed as Record<string, unknown>
  if (!Array.isArray(obj.groups)) {
    return { ok: false, code: 'structure', detail: 'Missing or invalid "groups" array.' }
  }

  const version =
    typeof obj.version === 'number' && Number.isInteger(obj.version) && obj.version >= 1
      ? obj.version
      : 1
  const groups: VirtualKeyboardGroup[] = []
  let totalKeys = 0

  for (let gi = 0; gi < obj.groups.length; gi += 1) {
    const g = obj.groups[gi]
    if (!g || typeof g !== 'object' || Array.isArray(g)) {
      return { ok: false, code: 'structure', detail: `Group at index ${gi} must be an object.` }
    }
    const gObj = g as Record<string, unknown>
    const name = typeof gObj.name === 'string' ? gObj.name.trim() : ''
    if (!name) {
      return {
        ok: false,
        code: 'structure',
        detail: `Group at index ${gi} is missing a non-empty "name".`,
      }
    }
    if (!Array.isArray(gObj.keys)) {
      return { ok: false, code: 'structure', detail: `Group "${name}" is missing a "keys" array.` }
    }
    const id =
      typeof gObj.id === 'string' && gObj.id.trim() ? gObj.id.trim().slice(0, 64) : createKeyId('g')
    let dir: VirtualKeyboardDirection | undefined
    if (gObj.dir != null && gObj.dir !== '') {
      if (typeof gObj.dir !== 'string') {
        return {
          ok: false,
          code: 'structure',
          detail: `Group "${name}" has a non-string "dir" value.`,
        }
      }
      const cleanedDir = gObj.dir.trim().toLowerCase()
      if (cleanedDir !== 'ltr' && cleanedDir !== 'rtl') {
        return {
          ok: false,
          code: 'structure',
          detail: `Group "${name}" has invalid "dir" value "${gObj.dir}". Expected "ltr" or "rtl".`,
        }
      }
      dir = cleanedDir
    }
    const keys: VirtualKeyboardKey[] = []

    for (let ki = 0; ki < gObj.keys.length; ki += 1) {
      const item = gObj.keys[ki]
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return {
          ok: false,
          code: 'structure',
          detail: `Key ${ki} in group "${name}" must be an object.`,
        }
      }
      const kObj = item as Record<string, unknown>
      const value = typeof kObj.value === 'string' ? kObj.value : ''
      if (!value || value.length > 64) {
        return {
          ok: false,
          code: 'structure',
          detail: `Key ${ki} in group "${name}" must have a non-empty "value" (max 64 chars).`,
        }
      }
      let shortcut: string | null = null
      if (kObj.shortcut != null && kObj.shortcut !== '') {
        if (typeof kObj.shortcut !== 'string') {
          return {
            ok: false,
            code: 'invalid_shortcut',
            detail: `Key "${value}" has a non-string shortcut.`,
          }
        }
        const norm = normalizeAltShortcut(kObj.shortcut)
        if (!norm) {
          return {
            ok: false,
            code: 'invalid_shortcut',
            detail: `Key "${value}" has invalid shortcut "${kObj.shortcut}". Expected Alt+<letter or digit>.`,
          }
        }
        shortcut = norm
      }
      const label =
        typeof kObj.label === 'string' && kObj.label.trim()
          ? kObj.label.trim().slice(0, 32)
          : undefined
      const description =
        typeof kObj.description === 'string' && kObj.description.trim()
          ? kObj.description.trim().slice(0, 120)
          : undefined
      const keyId =
        typeof kObj.id === 'string' && kObj.id.trim()
          ? kObj.id.trim().slice(0, 64)
          : createKeyId('k')
      keys.push({
        id: keyId,
        value,
        ...(label ? { label } : {}),
        ...(description ? { description } : {}),
        ...(shortcut ? { shortcut } : {}),
      })
      totalKeys += 1
      if (totalKeys > VIRTUAL_KEYBOARD_MAX_KEYS) {
        return {
          ok: false,
          code: 'too_many_keys',
          count: totalKeys,
          detail: `Layout exceeds maximum of ${VIRTUAL_KEYBOARD_MAX_KEYS} keys.`,
        }
      }
    }
    groups.push({ id, name: name.slice(0, 80), ...(dir ? { dir } : {}), keys })
  }

  return { ok: true, layout: { version, groups } }
}

export function serializeVirtualKeyboardJson(layout: VirtualKeyboardLayout): string {
  const clean: VirtualKeyboardLayout = {
    version: layout.version ?? 1,
    groups: layout.groups.map((g) => {
      const dir = normalizeGroupDirection(g.dir)
      return {
        id: g.id,
        name: g.name,
        ...(dir ? { dir } : {}),
        keys: g.keys.map((item) => ({
          id: item.id,
          value: item.value,
          ...(item.label ? { label: item.label } : {}),
          ...(item.description ? { description: item.description } : {}),
          ...(item.shortcut ? { shortcut: item.shortcut } : {}),
        })),
      }
    }),
  }
  return `${JSON.stringify(clean, null, 2)}\n`
}

export function downloadVirtualKeyboardJson(
  layout: VirtualKeyboardLayout,
  projectId?: number | null,
): void {
  const json = serializeVirtualKeyboardJson(layout)
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download =
    projectId != null ? `tabularium-keyboard-project-${projectId}.json` : 'tabularium-keyboard.json'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

/**
 * Insert text at the current selection/caret of a textarea and return the new value + caret index.
 */
export function insertAtTextareaCaret(
  textarea: HTMLTextAreaElement,
  text: string,
): { nextValue: string; caret: number } {
  const value = textarea.value
  const start = textarea.selectionStart ?? value.length
  const end = textarea.selectionEnd ?? start
  const nextValue = value.slice(0, start) + text + value.slice(end)
  return { nextValue, caret: start + text.length }
}

// --- Shared project keyboard cache (syncs Studio and Table Workspace live) ---
const projectCache = new Map<number, VirtualKeyboardOut>()
const listeners = new Map<number, Set<(kb: VirtualKeyboardOut) => void>>()

function notifyProject(projectId: number, kb: VirtualKeyboardOut) {
  projectCache.set(projectId, kb)
  listeners.get(projectId)?.forEach((fn) => {
    fn(kb)
  })
}

export function clearVirtualKeyboardCache() {
  projectCache.clear()
}

export function useVirtualKeyboard(projectId: number | null | undefined) {
  const [keyboard, setKeyboard] = useState<VirtualKeyboardOut>(() => {
    if (projectId != null && projectCache.has(projectId)) {
      return projectCache.get(projectId)!
    }
    return { ...cloneKeyboardLayout(DEFAULT_PROJECT_KEYBOARD), is_default: true, updated_at: null }
  })
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (projectId == null) return
    const cached = projectCache.get(projectId)
    if (cached) setKeyboard(cached)

    let set = listeners.get(projectId)
    if (!set) {
      set = new Set()
      listeners.set(projectId, set)
    }
    set.add(setKeyboard)

    let cancelled = false
    setLoading(true)
    apiGet<VirtualKeyboardOut>(`/projects/${projectId}/virtual-keyboard`)
      .then((out) => {
        if (!cancelled) notifyProject(projectId, out)
      })
      .catch(() => {
        // Keep default layout on transient load failure
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
      listeners.get(projectId)?.delete(setKeyboard)
    }
  }, [projectId])

  const saveKeyboard = useCallback(
    async (layout: VirtualKeyboardLayout): Promise<VirtualKeyboardOut> => {
      if (projectId == null) {
        const local: VirtualKeyboardOut = {
          ...cloneKeyboardLayout(layout),
          is_default: false,
          updated_at: new Date().toISOString(),
        }
        setKeyboard(local)
        return local
      }
      const saved = await apiPut<VirtualKeyboardOut>(`/projects/${projectId}/virtual-keyboard`, {
        version: layout.version ?? 1,
        groups: layout.groups,
      })
      notifyProject(projectId, saved)
      return saved
    },
    [projectId],
  )

  return { keyboard, loading, saveKeyboard }
}
