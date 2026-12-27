import path from 'node:path'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'
import { en } from './en'
import { fr } from './fr'
import { it as itDict } from './it'

type OutputChunk = {
  type: 'chunk'
  fileName: string
  isEntry: boolean
  code: string
  moduleIds: string[]
}

describe('i18n locale bundle splitting', () => {
  it('excludes locale dictionaries from the initial entry chunk and emits separate hashed chunks', async () => {
    const root = path.resolve(__dirname, '../..')
    const result = await build({
      root,
      configFile: path.resolve(root, 'vite.config.ts'),
      logLevel: 'silent',
      build: {
        write: false,
      },
    })

    const outputs = Array.isArray(result) ? result : [result]
    const chunks: OutputChunk[] = []
    for (const out of outputs) {
      if ('output' in out) {
        for (const item of out.output) {
          if (item.type === 'chunk') chunks.push(item as OutputChunk)
        }
      }
    }

    const entry = chunks.find((c) => c.isEntry)
    expect(entry, 'Vite production build must emit an entry chunk').toBeDefined()

    const localeFiles = {
      en: path.resolve(__dirname, 'en.ts'),
      it: path.resolve(__dirname, 'it.ts'),
      fr: path.resolve(__dirname, 'fr.ts'),
    } as const

    const sentinels = {
      en: en.work.unassignedHint,
      it: itDict.work.unassignedHint,
      fr: fr.work.unassignedHint,
    } as const

    // The entry chunk must not statically bundle any of the three locale dictionaries.
    for (const [locale, filePath] of Object.entries(localeFiles)) {
      const normalized = filePath.replace(/\\/g, '/')
      const inEntry = entry!.moduleIds.some((id) => id.replace(/\\/g, '/') === normalized)
      expect(inEntry, `entry chunk must not include src/i18n/${locale}.ts`).toBe(false)
      expect(
        entry!.code,
        `entry chunk must not contain ${locale} dictionary strings`,
      ).not.toContain(sentinels[locale as keyof typeof sentinels])
    }

    // Each locale dictionary must live in its own separate hashed asset chunk.
    const localeChunks = new Map<string, OutputChunk>()
    for (const [locale, filePath] of Object.entries(localeFiles)) {
      const normalized = filePath.replace(/\\/g, '/')
      const chunk = chunks.find(
        (c) => !c.isEntry && c.moduleIds.some((id) => id.replace(/\\/g, '/') === normalized),
      )
      expect(chunk, `expected a dedicated lazy chunk for ${locale}`).toBeDefined()
      expect(chunk!.fileName).toMatch(/^assets\/.+-[A-Za-z0-9_-]+\.js$/)
      expect(chunk!.code).toContain(sentinels[locale as keyof typeof sentinels])
      localeChunks.set(locale, chunk!)
    }

    // All three locale chunks must be distinct files.
    expect(new Set(Array.from(localeChunks.values(), (c) => c.fileName)).size).toBe(3)
  }, 30_000)
})
