// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TAG_TYPES } from '../lib/standoff'
import {
  EXPORT_REGION_LABELS,
  type ExportPageOption,
  formatExportSize,
  useExportFilters,
} from './ExportFilters'

const samplePages: ExportPageOption[] = [
  { id: 10, rel_path: 'p1.png' },
  { id: 20, rel_path: 'p2.png', pdf_page: 1 },
  { id: 30, rel_path: 'p3.png' },
]

describe('formatExportSize', () => {
  it('enforces a 1 KB minimum for zero and sub-kilobyte values', () => {
    expect(formatExportSize(0, 'en-US')).toBe('1 KB')
    expect(formatExportSize(512, 'en-US')).toBe('1 KB')
    expect(formatExportSize(1024, 'en-US')).toBe('1 KB')
  })

  it('formats values below 1 MB in KB with zero decimal places', () => {
    expect(formatExportSize(2500, 'en-US')).toBe('2 KB')
    expect(formatExportSize(512 * 1024, 'en-US')).toBe('512 KB')
    expect(formatExportSize(1024 * 1024 - 1, 'en-US')).toBe('1,024 KB')
    expect(formatExportSize(1024 * 1024 - 1, 'it-IT')).toBe('1024 KB')
  })

  it('formats values at or above 1 MB with up to one decimal place and locale formatting', () => {
    expect(formatExportSize(1024 * 1024, 'en-US')).toBe('1 MB')
    expect(formatExportSize(1.5 * 1024 * 1024, 'en-US')).toBe('1.5 MB')
    expect(formatExportSize(1.5 * 1024 * 1024, 'it-IT')).toBe('1,5 MB')
    expect(formatExportSize(3 * 1024 * 1024, 'it-IT')).toBe('3 MB')
  })
})

describe('useExportFilters', () => {
  it('initializes default filter state and emits no query parameters by default', () => {
    const { result } = renderHook(() => useExportFilters(samplePages))

    expect(result.current.pageSelectionMode).toBe('all')
    expect(result.current.selectedPageIds.size).toBe(0)
    expect(result.current.matchingSelectedIds).toEqual([])
    expect(result.current.pickerOpen).toBe(false)
    expect(result.current.selectedLabels).toEqual(new Set(EXPORT_REGION_LABELS))
    expect(result.current.tagMode).toBe('all')
    expect(result.current.selectedTagTypes).toEqual(new Set(TAG_TYPES))
    expect(result.current.activeTagCount).toBe(TAG_TYPES.length)
    expect(result.current.pageBreaks).toBe(true)
    expect(result.current.lineBreaks).toBe(false)
    expect(result.current.includePageHeaders).toBe(true)

    const nonDocx = new URLSearchParams()
    result.current.appendFilterParams(nonDocx, false)
    expect(nonDocx.toString()).toBe('')

    const docx = new URLSearchParams()
    result.current.appendFilterParams(docx, true)
    expect(docx.toString()).toBe('')
  })

  it('initializes selectedPageIds on switching to custom with zero selected matches and closes picker on all', () => {
    const { result } = renderHook(() => useExportFilters(samplePages))

    act(() => result.current.handlePageModeChange('custom'))
    expect(result.current.pageSelectionMode).toBe('custom')
    expect(result.current.matchingSelectedIds).toEqual([10, 20, 30])

    act(() => result.current.togglePicker())
    expect(result.current.pickerOpen).toBe(true)

    act(() => result.current.togglePage(20))
    expect(result.current.matchingSelectedIds).toEqual([10, 30])

    // Switching back to all closes the picker
    act(() => result.current.handlePageModeChange('all'))
    expect(result.current.pageSelectionMode).toBe('all')
    expect(result.current.pickerOpen).toBe(false)

    // Switching back to custom preserves existing non-empty matching selection
    act(() => result.current.handlePageModeChange('custom'))
    expect(result.current.matchingSelectedIds).toEqual([10, 30])

    // Clearing all pages and toggling mode re-initializes to all matching pages
    act(() => result.current.clearPages())
    expect(result.current.matchingSelectedIds).toEqual([])
    act(() => result.current.handlePageModeChange('custom'))
    expect(result.current.matchingSelectedIds).toEqual([10, 20, 30])
  })

  it('supports selectAllPages, clearPages, and updates matchingSelectedIds when matchingPages changes', () => {
    const { result, rerender } = renderHook(
      ({ pages }: { pages: ExportPageOption[] }) => useExportFilters(pages),
      { initialProps: { pages: samplePages } },
    )

    act(() => result.current.selectAllPages())
    expect(result.current.matchingSelectedIds).toEqual([10, 20, 30])

    rerender({ pages: [samplePages[1], samplePages[2]] })
    expect(result.current.matchingSelectedIds).toEqual([20, 30])

    act(() => result.current.clearPages())
    expect(result.current.matchingSelectedIds).toEqual([])
  })

  it('keeps at least one region label active in toggleLabel', () => {
    const { result } = renderHook(() => useExportFilters(samplePages))

    // Deselect every label except the first one
    for (const label of EXPORT_REGION_LABELS.slice(1)) {
      act(() => result.current.toggleLabel(label))
    }
    expect(result.current.selectedLabels).toEqual(new Set([EXPORT_REGION_LABELS[0]]))

    // Attempting to deselect the last remaining label is ignored
    act(() => result.current.toggleLabel(EXPORT_REGION_LABELS[0]))
    expect(result.current.selectedLabels).toEqual(new Set([EXPORT_REGION_LABELS[0]]))

    // Re-enabling a deselected label works
    act(() => result.current.toggleLabel('Formula'))
    expect(result.current.selectedLabels).toEqual(new Set([EXPORT_REGION_LABELS[0], 'Formula']))
  })

  it('tracks activeTagCount across tag modes and serializes canonical filter params', () => {
    const { result } = renderHook(() => useExportFilters(samplePages))

    act(() => {
      result.current.handlePageModeChange('custom')
      result.current.togglePage(30)
      result.current.toggleLabel('Formula')
      result.current.toggleLabel('Title')
      result.current.setTagMode('selected')
      result.current.toggleTagType('strikethrough')
      result.current.toggleTagType('superscript')
      result.current.setPageBreaks(false)
      result.current.setLineBreaks(true)
      result.current.setIncludePageHeaders(false)
    })

    expect(result.current.activeTagCount).toBe(TAG_TYPES.length - 2)

    const nonDocx = new URLSearchParams()
    result.current.appendFilterParams(nonDocx, false)
    expect(nonDocx.get('page_ids')).toBe('10,20')
    expect(nonDocx.get('exclude_labels')).toBe('Title,Formula')
    expect(nonDocx.get('tag_mode')).toBe('selected')
    expect(nonDocx.get('tag_types')).toBe(
      TAG_TYPES.filter((t) => t !== 'strikethrough' && t !== 'superscript').join(','),
    )
    expect(nonDocx.has('page_breaks')).toBe(false)
    expect(nonDocx.has('line_breaks')).toBe(false)
    expect(nonDocx.has('include_page_headers')).toBe(false)

    const docx = new URLSearchParams()
    result.current.appendFilterParams(docx, true)
    expect(docx.get('page_breaks')).toBe('false')
    expect(docx.get('line_breaks')).toBe('true')
    expect(docx.get('include_page_headers')).toBe('false')

    act(() => result.current.setTagMode('none'))
    expect(result.current.activeTagCount).toBe(0)
    const noTags = new URLSearchParams()
    result.current.appendFilterParams(noTags, false)
    expect(noTags.get('tag_mode')).toBe('none')
    expect(noTags.has('tag_types')).toBe(false)
  })

  it('offers the project classes, keeps what was left out, and never drops the last one', () => {
    const { result } = renderHook(() => useExportFilters(samplePages))
    act(() => result.current.toggleLabel('Table'))
    act(() => result.current.setAvailableLabels(['Table', 'Ship', 'Port']))
    expect(result.current.selectedLabels).toEqual(new Set(['Ship', 'Port']))

    const query = new URLSearchParams()
    act(() => result.current.setTagMode('none'))
    result.current.appendFilterParams(query, false, false)
    expect(query.toString()).toBe('exclude_labels=Table')

    act(() => result.current.toggleLabel('Ship'))
    act(() => result.current.toggleLabel('Port'))
    expect(result.current.selectedLabels).toEqual(new Set(['Port']))
  })
})
