// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../i18n'
import type { BlockTagType } from '../lib/types'
import {
  ExportContentFilters,
  ExportDocxOptions,
  type ExportPageOption,
  ExportPagePicker,
} from './ExportFilters'

const SAMPLE_PAGES: ExportPageOption[] = [
  { id: 1, rel_path: 'doc/p1.png', pdf_page: 0 },
  { id: 2, rel_path: 'doc/p2.png', pdf_page: 1 },
]

beforeEach(() => {
  setLocale('en')
})

afterEach(cleanup)

describe('ExportPagePicker', () => {
  it('labels the page mode group and exposes disclosure semantics on the picker toggle', () => {
    const onModeChange = vi.fn()
    const onTogglePicker = vi.fn()
    const onTogglePage = vi.fn()
    const onSelectAll = vi.fn()
    const onClear = vi.fn()

    const { rerender } = render(
      <ExportPagePicker
        pages={SAMPLE_PAGES}
        mode="custom"
        selectedIds={new Set([1])}
        pickerOpen={false}
        disabled={false}
        onModeChange={onModeChange}
        onTogglePicker={onTogglePicker}
        onTogglePage={onTogglePage}
        onSelectAll={onSelectAll}
        onClear={onClear}
      />,
    )

    const modeGroup = screen.getByRole('group', { name: 'Select pages' })
    expect(modeGroup).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'All matching' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    expect(screen.getByRole('button', { name: 'Select pages' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    const toggleButton = screen.getByRole('button', { name: 'Choose pages…' })
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false')
    expect(toggleButton).not.toHaveAttribute('aria-controls')

    fireEvent.click(toggleButton)
    expect(onTogglePicker).toHaveBeenCalledTimes(1)

    rerender(
      <ExportPagePicker
        pages={SAMPLE_PAGES}
        mode="custom"
        selectedIds={new Set([1])}
        pickerOpen={true}
        disabled={false}
        onModeChange={onModeChange}
        onTogglePicker={onTogglePicker}
        onTogglePage={onTogglePage}
        onSelectAll={onSelectAll}
        onClear={onClear}
      />,
    )

    const openToggleButton = screen.getByRole('button', { name: 'Done' })
    expect(openToggleButton).toHaveAttribute('aria-expanded', 'true')
    const controlsId = openToggleButton.getAttribute('aria-controls')
    expect(controlsId).toBeTruthy()
    const controlledList = controlsId ? document.getElementById(controlsId) : null
    expect(controlledList).not.toBeNull()
    expect(controlledList).toContainElement(screen.getByLabelText('p. 1 · doc/p1.png'))

    fireEvent.click(screen.getByLabelText('p. 2 · doc/p2.png'))
    expect(onTogglePage).toHaveBeenCalledWith(2)
  })
})

describe('ExportContentFilters', () => {
  it('labels region types, inline tag mode bar, and tag type checklist as semantic groups', () => {
    const onToggleLabel = vi.fn()
    const onTagModeChange = vi.fn()
    const onToggleTagType = vi.fn()

    render(
      <ExportContentFilters
        selectedLabels={new Set(['Text', 'Table'])}
        tagMode="selected"
        selectedTagTypes={new Set<BlockTagType>(['unclear'])}
        disabled={false}
        onToggleLabel={onToggleLabel}
        onTagModeChange={onTagModeChange}
        onToggleTagType={onToggleTagType}
      />,
    )

    const regionGroup = screen.getByRole('group', { name: 'Region types' })
    expect(regionGroup).toHaveAttribute('aria-labelledby')
    const regionLabelId = regionGroup.getAttribute('aria-labelledby')
    expect(regionLabelId && document.getElementById(regionLabelId)?.textContent).toBe(
      'Region types',
    )

    const inlineTagGroups = screen.getAllByRole('group', { name: 'Inline tags' })
    expect(inlineTagGroups).toHaveLength(2)
    for (const group of inlineTagGroups) {
      const labelId = group.getAttribute('aria-labelledby')
      expect(labelId).toBeTruthy()
      expect(labelId && document.getElementById(labelId)?.textContent).toBe('Inline tags')
    }

    expect(inlineTagGroups[0]).toContainElement(screen.getByRole('button', { name: 'Selected' }))
    expect(inlineTagGroups[1]).toContainElement(screen.getByRole('checkbox', { name: 'Unclear' }))
  })
})

describe('ExportDocxOptions', () => {
  it('renders Word layout options inside a semantic fieldset with a legend', () => {
    const onPageBreaksChange = vi.fn()
    const onLineBreaksChange = vi.fn()
    const onIncludePageHeadersChange = vi.fn()

    render(
      <ExportDocxOptions
        pageBreaks={true}
        lineBreaks={false}
        includePageHeaders={true}
        disabled={false}
        onPageBreaksChange={onPageBreaksChange}
        onLineBreaksChange={onLineBreaksChange}
        onIncludePageHeadersChange={onIncludePageHeadersChange}
      />,
    )

    const group = screen.getByRole('group', { name: 'Word layout' })
    expect(group.tagName).toBe('FIELDSET')
    const legend = group.querySelector('legend')
    expect(legend).not.toBeNull()
    expect(legend).toHaveTextContent('Word layout')

    const lineBreaksCheckbox = screen.getByRole('checkbox', { name: /Preserve line breaks/i })
    fireEvent.click(lineBreaksCheckbox)
    expect(onLineBreaksChange).toHaveBeenCalledWith(true)
  })
})
