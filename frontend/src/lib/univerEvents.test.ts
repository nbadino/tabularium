import { expect, it } from 'vitest'
import { commandAffectsGrid } from './univerEvents'

it('selection, scroll and formatting do not rebuild the annotation model', () => {
  for (const id of [
    'sheet.operation.set-selections',
    'sheet.operation.scroll',
    'sheet.command.set-scroll-relative',
    'sheet.mutation.set-row-height',
    'sheet.command.undo',
  ])
    expect(commandAffectsGrid(id)).toBe(false)
})
it('the mutations emitted by undo, paste and merge too keep persisting', () => {
  for (const id of [
    'sheet.mutation.set-range-values',
    'sheet.mutation.move-range',
    'sheet.mutation.add-worksheet-merge',
    'sheet.mutation.remove-worksheet-merge',
    'sheet.mutation.insert-row',
    'sheet.mutation.remove-rows',
  ])
    expect(commandAffectsGrid(id)).toBe(true)
})
