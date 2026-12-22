import { describe, expect, it } from 'vitest'
import {
  defaultPrefillMode,
  prefillNeedsConfirm,
  prefillSeverity,
  replacementPlan,
  summarizeForPrefill,
  summarizePage,
  type PrefillBlockLike,
} from './prefill'

function block(partial: Partial<PrefillBlockLike>): PrefillBlockLike {
  return { prefill: null, confirmed: false, label: 'Text', ...partial }
}

describe('summarizeForPrefill', () => {
  it('conta bozze, blocchi e tabelle', () => {
    const summary = summarizeForPrefill([
      block({ prefill: 'rapidocr:0.9' }),
      block({ prefill: 'rapidocr:0.8' }),
      block({ prefill: 'model:x', confirmed: true }),
      block({}),
      block({ label: 'Table' }),
    ])
    expect(summary).toEqual({ blocks: 5, drafts: 2, tables: 1 })
  })

  it('a confirmed draft is no longer a draft', () => {
    const summary = summarizeForPrefill([block({ prefill: 'rapidocr:0.9', confirmed: true })])
    expect(summary.drafts).toBe(0)
  })
})

describe('defaultPrefillMode', () => {
  it('empty page: merge', () => {
    expect(defaultPrefillMode({ blocks: 0, drafts: 0, tables: 0 })).toBe('merge')
  })

  it('with unconfirmed drafts: replace the drafts', () => {
    expect(defaultPrefillMode({ blocks: 3, drafts: 2, tables: 0 })).toBe('replace_drafts')
  })

  it('with human work only: add, do not delete', () => {
    expect(defaultPrefillMode({ blocks: 4, drafts: 0, tables: 1 })).toBe('merge')
  })
})

describe('replacementPlan', () => {
  const summary = { blocks: 5, drafts: 2, tables: 1 }

  it('merge deletes nothing', () => {
    expect(replacementPlan('merge', summary)).toEqual({ blocks: 0, drafts: 0, tables: 0 })
  })

  it('replace_drafts deletes only the drafts, never the human tables', () => {
    expect(replacementPlan('replace_drafts', summary)).toEqual({
      blocks: 2,
      drafts: 2,
      tables: 0,
    })
  })

  it('replace_all deletes everything', () => {
    expect(replacementPlan('replace_all', summary)).toEqual(summary)
  })
})

describe('prefillNeedsConfirm', () => {
  it('empty page: no confirmation', () => {
    expect(
      prefillNeedsConfirm('replace_all', { blocks: 0, drafts: 0, tables: 0 }),
    ).toBe(false)
  })

  it('merge on a full page: no confirmation needed', () => {
    expect(prefillNeedsConfirm('merge', { blocks: 5, drafts: 0, tables: 1 })).toBe(false)
  })

  it('any replacing mode on a full page: confirmation', () => {
    expect(prefillNeedsConfirm('replace_drafts', { blocks: 5, drafts: 2, tables: 1 })).toBe(true)
    expect(prefillNeedsConfirm('replace_all', { blocks: 5, drafts: 2, tables: 1 })).toBe(true)
  })
})

describe('prefillSeverity', () => {
  it('replace_all on drafts only stays a light deletion', () => {
    expect(prefillSeverity('replace_all', { blocks: 2, drafts: 2, tables: 0 })).toBe('drafts')
  })

  it('replace_all with human work is serious', () => {
    expect(prefillSeverity('replace_all', { blocks: 5, drafts: 2, tables: 1 })).toBe('human')
  })

  it('the other modes are never serious', () => {
    expect(prefillSeverity('merge', { blocks: 5, drafts: 2, tables: 1 })).toBe('none')
    expect(prefillSeverity('replace_drafts', { blocks: 5, drafts: 2, tables: 1 })).toBe('none')
  })
})

describe('summarizePage', () => {
  it('also counts the drafts that live in the panel, not only those on the canvas', () => {
    // The canvas carries the human work and the table drafts; the other drafts are in the content
    // panel. The confirmation dialog must see them all, otherwise it underestimates what the
    // chosen mode removes.
    const onCanvas = [
      { label: 'Title', prefill: null, confirmed: true },
      { label: 'Table', prefill: 'model:official', confirmed: false },
    ]
    const inPane = [
      { label: 'Text', confirmed: false },
      { label: 'Text', confirmed: false },
      { label: 'Issue-date', confirmed: false },
    ]
    const summary = summarizePage(onCanvas, inPane)
    expect(summary.blocks).toBe(5)
    expect(summary.drafts).toBe(4)
    expect(summary.tables).toBe(1)
  })

  it('without drafts in the panel it coincides with the canvas alone', () => {
    const blocks = [{ label: 'Title', prefill: null, confirmed: true }]
    expect(summarizePage(blocks, [])).toEqual(summarizeForPrefill(blocks))
  })
})
