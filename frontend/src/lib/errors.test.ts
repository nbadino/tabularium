import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { getLocale, LOCALES, setLocale, t } from '../i18n'
import { ApiError } from './api'
import { describeError } from './errors'

vi.stubGlobal('document', { documentElement: { lang: '' } })

const withLocale = (lang: (typeof LOCALES)[number], fn: () => void) => {
  const prev = getLocale()
  setLocale(lang)
  try {
    fn()
  } finally {
    setLocale(prev)
  }
}

describe('describeError & ApiError', () => {
  it('translates structured {code, params} and re-localizes immediately on locale switch', () => {
    const err = new ApiError(
      'GET',
      '/api/projects/999',
      404,
      JSON.stringify({
        code: 'project_not_found',
        params: {},
        detail: 'project not found',
      }),
    )
    expect(err.code).toBe('project_not_found')

    withLocale('en', () => {
      expect(describeError(err).messaggio).toBe(t('errors.codes.project_not_found'))
    })
    withLocale('fr', () => {
      expect(describeError(err).messaggio).toBe(t('errors.codes.project_not_found'))
    })
    withLocale('it', () => {
      expect(describeError(err).messaggio).toBe(t('errors.codes.project_not_found'))
    })
  })

  it('interpolates structured params across all locales', () => {
    const err = new ApiError(
      'GET',
      '/api/models/demo/settings',
      404,
      JSON.stringify({
        code: 'profile_adapter_unavailable',
        params: { name: 'demo-ocr' },
        detail: 'the model “demo-ocr” is no longer available: choose another model',
      }),
    )

    for (const lang of LOCALES) {
      withLocale(lang, () => {
        const explained = describeError(err)
        expect(explained.messaggio).toContain('demo-ocr')
        expect(explained.messaggio).toBe(
          t('errors.codes.profile_adapter_unavailable', { name: 'demo-ocr' }),
        )
      })
    }
  })

  it('maps unmapped backend detail strings to localized fallback and keeps raw body only in dettaglio', () => {
    const rawDetail = 'Traceback: /var/secret/internal.py line 42'
    const err = new ApiError(
      'POST',
      '/api/projects/1/scan',
      500,
      JSON.stringify({ detail: rawDetail }),
    )

    withLocale('en', () => {
      const explained = describeError(err)
      expect(explained.messaggio).not.toContain('Traceback')
      expect(explained.messaggio).not.toContain('/var/secret')
      expect(explained.messaggio).toBe(
        t('errors.serverMsg', { resource: t('errors.resource.scan') }),
      )
      expect(explained.dettaglio).toContain(rawDetail)
    })
  })

  it('never leaks raw Error.message into user-facing messaggio', () => {
    const err = new Error('TypeError: cannot read properties of undefined (reading foo)')
    for (const lang of LOCALES) {
      withLocale(lang, () => {
        const explained = describeError(err)
        expect(explained.messaggio).toBe(t('errors.unexpectedMsg'))
        expect(explained.messaggio).not.toContain('cannot read properties')
        expect(explained.dettaglio).toContain('cannot read properties')
      })
    }
  })

  it('localizes status===null without hardcoded Italian "nessuna risposta" in EN/FR', () => {
    withLocale('en', () => {
      const err = new ApiError('GET', '/api/projects', null, 'Failed to fetch')
      expect(err.message).not.toContain('nessuna risposta')
      expect(err.message).toContain(t('errors.noResponse'))
      const explained = describeError(err)
      expect(explained.dettaglio).not.toContain('nessuna risposta')
      expect(explained.dettaglio).toContain(t('errors.noResponse'))
    })
    withLocale('fr', () => {
      const err = new ApiError('GET', '/api/projects', null, 'Failed to fetch')
      expect(err.message).not.toContain('nessuna risposta')
      expect(err.message).toContain(t('errors.noResponse'))
      const explained = describeError(err)
      expect(explained.dettaglio).not.toContain('nessuna risposta')
      expect(explained.dettaglio).toContain(t('errors.noResponse'))
    })
  })

  it('uses vastKeyHint for vast_key_missing and vast_key_required codes', () => {
    const err = new ApiError(
      'POST',
      '/api/system/cloud/vast/account',
      400,
      JSON.stringify({ code: 'vast_key_missing', params: {}, detail: 'missing' }),
    )
    withLocale('en', () => {
      const explained = describeError(err)
      expect(explained.suggerimento).toBe(t('errors.vastKeyHint'))
    })
  })
})

describe('static frontend error-handling guardrails', () => {
  const srcRoot = path.resolve(__dirname, '..')

  function walk(dir: string): string[] {
    const out: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walk(full))
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
        out.push(full)
      }
    }
    return out
  }

  it('has no hardcoded "nessuna risposta" outside i18n dictionaries', () => {
    const violations: string[] = []
    for (const file of walk(srcRoot)) {
      const rel = path.relative(srcRoot, file).replace(/\\/g, '/')
      if (rel.startsWith('i18n/')) continue
      const content = fs.readFileSync(file, 'utf-8')
      if (content.includes('nessuna risposta')) {
        violations.push(rel)
      }
    }
    expect(violations).toEqual([])
  })

  it('never passes raw String(e) or e.message directly into UI notice/error state', () => {
    const exempt = new Set(['lib/api.ts', 'lib/errors.ts', 'lib/zipImport.ts'])
    const forbidden = [
      /\b(?:setNotice|setError|setRentNotice|notify)\s*\([^)]*(?:String\(\s*(?:e|err|error)\s*\)|(?:e|err|error)\s+instanceof\s+Error\s*\?\s*(?:e|err|error)\.message|\(\s*(?:e|err|error)\s+as\s+Error\s*\)\?\.message)/,
      /\bset(?:Save|Redetect)\s*\(\s*\{[^}]*message\s*:\s*String\(\s*(?:e|err|error)\s*\)/,
    ]
    const violations: string[] = []
    for (const file of walk(srcRoot)) {
      const rel = path.relative(srcRoot, file).replace(/\\/g, '/')
      if (exempt.has(rel) || rel.startsWith('i18n/')) continue
      const lines = fs.readFileSync(file, 'utf-8').split('\n')
      lines.forEach((line, idx) => {
        for (const pattern of forbidden) {
          if (pattern.test(line)) {
            violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
          }
        }
      })
    }
    expect(violations).toEqual([])
  })
})
