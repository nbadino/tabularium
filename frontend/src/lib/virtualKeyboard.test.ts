import { describe, expect, it } from 'vitest'
import {
  areKeyboardLayoutsEqual,
  BUILTIN_KEYBOARD_PRESETS,
  cloneKeyboardLayout,
  countKeyboardKeys,
  DEFAULT_PROJECT_KEYBOARD,
  expandUnicodeRange,
  matchesAltShortcut,
  normalizeAltShortcut,
  parseVirtualKeyboardJson,
  serializeVirtualKeyboardJson,
  VIRTUAL_KEYBOARD_MAX_KEYS,
} from './virtualKeyboard'

describe('virtualKeyboard utilities', () => {
  it('provides built-in historical and RTL script presets', () => {
    const ids = BUILTIN_KEYBOARD_PRESETS.map((p) => p.id)
    expect(ids).toEqual([
      'diacritics',
      'paleography',
      'currencies',
      'fractions',
      'arabic',
      'hebrew',
      'syriac',
    ])
    for (const preset of BUILTIN_KEYBOARD_PRESETS) {
      expect(preset.keys.length).toBeGreaterThanOrEqual(15)
    }
  })

  it('normalizes valid Alt shortcuts and rejects non-Alt or conflicting bindings', () => {
    expect(normalizeAltShortcut('alt+s')).toBe('Alt+S')
    expect(normalizeAltShortcut('  Alt+1  ')).toBe('Alt+1')
    expect(normalizeAltShortcut('')).toBeNull()
    expect(normalizeAltShortcut(null)).toBeNull()
    expect(normalizeAltShortcut('J')).toBeNull()
    expect(normalizeAltShortcut('K')).toBeNull()
    expect(normalizeAltShortcut('?')).toBeNull()
    expect(normalizeAltShortcut('Ctrl+Enter')).toBeNull()
    expect(normalizeAltShortcut('Alt+ArrowUp')).toBeNull()
  })

  it('matches Alt keyboard events using event.code (macOS Option-safe) without matching Ctrl/Meta', () => {
    const altS = {
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      code: 'KeyS',
      key: 'ß',
    } as KeyboardEvent
    expect(matchesAltShortcut(altS, 'Alt+S')).toBe(true)
    expect(matchesAltShortcut(altS, 'Alt+A')).toBe(false)

    const ctrlAltS = {
      altKey: true,
      ctrlKey: true,
      metaKey: false,
      code: 'KeyS',
      key: 's',
    } as KeyboardEvent
    expect(matchesAltShortcut(ctrlAltS, 'Alt+S')).toBe(false)

    const plainJ = {
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      code: 'KeyJ',
      key: 'j',
    } as KeyboardEvent
    expect(matchesAltShortcut(plainJ, 'Alt+J')).toBe(false)
  })

  it('expands hexadecimal Unicode ranges and respects remaining capacity', () => {
    const res = expandUnicodeRange('00C0', '00C3', 20)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.keys.map((k) => k.value)).toEqual(['À', 'Á', 'Â', 'Ã'])
      expect(res.keys[0].description).toBe('U+00C0')
    }

    const tooMany = expandUnicodeRange('00C0', '00DF', 5)
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) expect(tooMany.code).toBe('too_many')

    const reversed = expandUnicodeRange('00FF', '00C0', 50)
    expect(reversed.ok).toBe(false)
    if (!reversed.ok) expect(reversed.code).toBe('reversed')

    const badHex = expandUnicodeRange('ZZZZ', '00FF', 50)
    expect(badHex.ok).toBe(false)
    if (!badHex.ok) expect(badHex.code).toBe('invalid_hex')
  })

  it('round-trips JSON export and import including macros, groups, and Alt shortcuts', () => {
    const exported = serializeVirtualKeyboardJson({
      version: 1,
      groups: [
        ...DEFAULT_PROJECT_KEYBOARD.groups,
        {
          id: 'macros',
          name: 'Shipping macros',
          keys: [
            {
              id: 'm1',
              value: 'F.lli ',
              label: 'F.lli',
              description: 'Fratelli',
              shortcut: 'Alt+F',
            },
          ],
        },
      ],
    })
    const parsed = parseVirtualKeyboardJson(exported)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.layout.groups).toHaveLength(2)
      expect(parsed.layout.groups[1].name).toBe('Shipping macros')
      expect(parsed.layout.groups[1].keys[0]).toMatchObject({
        value: 'F.lli ',
        label: 'F.lli',
        description: 'Fratelli',
        shortcut: 'Alt+F',
      })
      expect(countKeyboardKeys(parsed.layout)).toBe(21)
    }
  })

  it('rejects malformed JSON, missing groups, invalid shortcuts, and >200 keys cleanly', () => {
    const syntax = parseVirtualKeyboardJson('{ not valid json')
    expect(syntax.ok).toBe(false)
    if (!syntax.ok) expect(syntax.code).toBe('syntax')

    const badStruct = parseVirtualKeyboardJson('{"foo": 123}')
    expect(badStruct.ok).toBe(false)
    if (!badStruct.ok) expect(badStruct.code).toBe('structure')

    const badShortcut = parseVirtualKeyboardJson(
      JSON.stringify({
        version: 1,
        groups: [
          { id: 'g1', name: 'Bad', keys: [{ id: 'k1', value: 'ſ', shortcut: 'Ctrl+Enter' }] },
        ],
      }),
    )
    expect(badShortcut.ok).toBe(false)
    if (!badShortcut.ok) expect(badShortcut.code).toBe('invalid_shortcut')

    const overLimit = parseVirtualKeyboardJson(
      JSON.stringify({
        version: 1,
        groups: [
          {
            id: 'g1',
            name: 'Huge',
            keys: Array.from({ length: VIRTUAL_KEYBOARD_MAX_KEYS + 1 }, (_, i) => ({
              id: `k${i}`,
              value: 'a',
            })),
          },
        ],
      }),
    )
    expect(overLimit.ok).toBe(false)
    if (!overLimit.ok) expect(overLimit.code).toBe('too_many_keys')
  })

  it('preserves group dir across clone, JSON export, and JSON import, and rejects invalid dir', () => {
    const layout = {
      version: 1,
      groups: [
        {
          id: 'g-ar',
          name: 'Arabic Paleography',
          dir: 'rtl' as const,
          keys: [{ id: 'k1', value: 'ا', description: 'Alef' }],
        },
        {
          id: 'g-lat',
          name: 'Latin',
          dir: 'ltr' as const,
          keys: [{ id: 'k2', value: 'ſ' }],
        },
      ],
    }

    const cloned = cloneKeyboardLayout(layout)
    expect(cloned.groups[0].dir).toBe('rtl')
    expect(cloned.groups[1].dir).toBe('ltr')

    const exported = serializeVirtualKeyboardJson(layout)
    const parsed = parseVirtualKeyboardJson(exported)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.layout.groups[0].dir).toBe('rtl')
      expect(parsed.layout.groups[1].dir).toBe('ltr')
      expect(areKeyboardLayoutsEqual(layout, parsed.layout)).toBe(true)
    }

    // Unset dir and explicit 'ltr' are equivalent for dirty comparison, while 'rtl' differs
    expect(
      areKeyboardLayoutsEqual(
        { version: 1, groups: [{ id: 'g1', name: 'Set', keys: [] }] },
        { version: 1, groups: [{ id: 'g1', name: 'Set', dir: 'ltr', keys: [] }] },
      ),
    ).toBe(true)
    expect(
      areKeyboardLayoutsEqual(
        { version: 1, groups: [{ id: 'g1', name: 'Set', keys: [] }] },
        { version: 1, groups: [{ id: 'g1', name: 'Set', dir: 'rtl', keys: [] }] },
      ),
    ).toBe(false)

    const badDir = parseVirtualKeyboardJson(
      JSON.stringify({
        version: 1,
        groups: [{ id: 'g1', name: 'Bad', dir: 'vertical', keys: [] }],
      }),
    )
    expect(badDir.ok).toBe(false)
    if (!badDir.ok) expect(badDir.code).toBe('structure')
  })
})
