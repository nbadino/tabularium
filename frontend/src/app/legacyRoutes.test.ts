import { describe, expect, it } from 'vitest'
import { legacyTarget } from './legacyRoutes'

describe('legacyTarget', () => {
  it('sends the old sections into the project they were about', () => {
    expect(legacyTarget('/archivio', '', 4)).toBe('/projects/4')
    expect(legacyTarget('/riconosci', '?pages=1,2', 4)).toBe('/projects/4/recognitions?pages=1%2C2')
    expect(legacyTarget('/annotazione', '?project=2&page=9', 4)).toBe('/projects/2/studio?page=9')
    expect(legacyTarget('/annotazione', '?page=9', 4)).toBe('/projects/4/studio?page=9')
    expect(legacyTarget('/risultati', '?project=2&run=24', 4)).toBe('/projects/2/recognitions/24')
    expect(legacyTarget('/risultati', '', 4)).toBe('/projects/4/recognitions')
  })

  it('maps the fine-tuning steps and keeps their own parameters', () => {
    expect(legacyTarget('/fine-tuning', '', 3)).toBe('/projects/3/fine-tuning')
    expect(legacyTarget('/dataset', '?project=5', 3)).toBe('/projects/5/fine-tuning/data')
    expect(legacyTarget('/training', '?view=new', 3)).toBe('/projects/3/fine-tuning/train?view=new')
    expect(legacyTarget('/valutazione', '', 3)).toBe('/projects/3/fine-tuning/evaluate')
    expect(legacyTarget('/benchmark', '', 3)).toBe('/projects/3/fine-tuning/compare')
  })

  it('opens the reading sections in the current project', () => {
    expect(legacyTarget('/revisione', '', 3)).toBe('/projects/3/review')
    expect(legacyTarget('/cerca', '?q=havre', 3)).toBe('/projects/3/search?q=havre')
    expect(legacyTarget('/tabelle', '', 3)).toBe('/projects/3/tables')
  })

  it('redirects Italian top-level and project sub-routes to canonical English while preserving query params', () => {
    expect(legacyTarget('/progetti', '?nuovo=1', null)).toBe('/projects?nuovo=1')
    expect(legacyTarget('/modelli', '?modello=foo', null)).toBe('/models?modello=foo')
    expect(legacyTarget('/impostazioni', '?s=ambiente', null)).toBe('/settings?s=ambiente')
    expect(legacyTarget('/utenti', '', null)).toBe('/users')
    expect(legacyTarget('/tabella/42', '?page=7', null)).toBe('/table/42?page=7')
    expect(legacyTarget('/progetti/2', '?vista=tabella&collezione=3', null)).toBe(
      '/projects/2?vista=tabella&collezione=3',
    )
    expect(legacyTarget('/progetti/2/riconoscimenti', '', null)).toBe('/projects/2/recognitions')
    expect(legacyTarget('/progetti/2/riconoscimenti/24', '?foo=bar', null)).toBe(
      '/projects/2/recognitions/24?foo=bar',
    )
    expect(legacyTarget('/progetti/2/avanzate', '', null)).toBe('/projects/2/advanced')
    expect(legacyTarget('/progetti/2/revisione', '', null)).toBe('/projects/2/review')
    expect(legacyTarget('/progetti/2/cerca', '?q=porto', null)).toBe('/projects/2/search?q=porto')
    expect(legacyTarget('/progetti/2/tabelle', '', null)).toBe('/projects/2/tables')
    expect(legacyTarget('/progetti/2/fine-tuning/dati', '', null)).toBe(
      '/projects/2/fine-tuning/data',
    )
    expect(legacyTarget('/progetti/2/fine-tuning/addestra', '?view=new', null)).toBe(
      '/projects/2/fine-tuning/train?view=new',
    )
    expect(legacyTarget('/progetti/2/fine-tuning/valuta', '', null)).toBe(
      '/projects/2/fine-tuning/evaluate',
    )
    expect(legacyTarget('/progetti/2/fine-tuning/confronta', '', null)).toBe(
      '/projects/2/fine-tuning/compare',
    )
  })

  it('falls back to the project list when no project is known', () => {
    expect(legacyTarget('/annotazione', '', null)).toBe('/projects')
    expect(legacyTarget('/training', '', null)).toBe('/projects')
  })
})
