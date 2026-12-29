// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../i18n'
import type { TextDiffBlock } from '../lib/textDiff'
import { TextDiffPanel } from './TextDiffPanel'

const sampleBlocks: TextDiffBlock[] = [
  {
    label: 'Title',
    cer: 0.0,
    wer: 0.0,
    gt: 'Exact match heading',
    hyp: 'Exact match heading',
  },
  {
    label: 'Text',
    cer: 0.084,
    wer: 0.19,
    gt: 'Incipit epistola sancti Hieronymi',
    hyp: 'Incipit epistola beati Hieronymi',
  },
  {
    label: 'Footnote',
    cer: 0.25,
    wer: 0.5,
    gt: 'conferre fol. xii',
    hyp: 'confer fol. xij',
  },
  {
    label: 'Header',
    cer: 0.0,
    wer: 0.0,
    gt: '',
    hyp: '',
  },
]

beforeEach(() => {
  setLocale('en')
})

afterEach(() => {
  cleanup()
})

describe('TextDiffPanel', () => {
  it('renders empty, exact-match, and high-error blocks with del/ins highlights and CER/WER badges', () => {
    render(<TextDiffPanel blocks={sampleBlocks} title="Text recognition" />)

    expect(screen.getByText('4 blocks')).toBeInTheDocument()
    expect(screen.getByText('Exact match heading')).toBeInTheDocument()
    expect(screen.getByText('(empty)')).toBeInTheDocument()
    expect(screen.getByText('CER 0.084')).toBeInTheDocument()
    expect(screen.getByText('WER 0.19')).toBeInTheDocument()
    expect(screen.getByText('CER 0.250')).toBeInTheDocument()

    // Inline diff renders semantic <del> for model errors and <ins> for ground truth.
    const dels = document.querySelectorAll('li del')
    const ins = document.querySelectorAll('li ins')
    expect(dels.length).toBeGreaterThan(0)
    expect(ins.length).toBeGreaterThan(0)
  })

  it('switches between Inline diff and Side-by-side views and between Characters and Words', () => {
    render(<TextDiffPanel blocks={[sampleBlocks[1]]} />)

    fireEvent.click(screen.getByRole('button', { name: 'Words' }))
    expect(screen.getByRole('button', { name: 'Words' })).toHaveAttribute('aria-pressed', 'true')
    const delWord = document.querySelector('li del')
    const insWord = document.querySelector('li ins')
    expect(delWord?.textContent).toBe('beati')
    expect(insWord?.textContent).toBe('sancti')

    fireEvent.click(screen.getByRole('button', { name: 'Side-by-side' }))
    expect(screen.getByText('Ground truth', { selector: 'div' })).toBeInTheDocument()
    expect(screen.getByText('Predicted', { selector: 'div' })).toBeInTheDocument()
  })

  it('filters by Errors only + CER threshold and sorts by worst CER', async () => {
    render(<TextDiffPanel blocks={sampleBlocks} />)

    const errorsCheckbox = screen.getByRole('checkbox', { name: 'Errors only' })
    fireEvent.click(errorsCheckbox)
    expect(screen.getByText('2 of 4 blocks')).toBeInTheDocument()

    const thresholdSelect = screen.getByRole('combobox', { name: 'CER threshold' })
    expect(thresholdSelect).toHaveAttribute('data-size', 'compact')
    fireEvent.click(thresholdSelect)
    const thresholdListbox = await screen.findByRole('listbox', { name: 'CER threshold' })
    fireEvent.click(
      thresholdListbox.querySelector<HTMLButtonElement>('[role="option"][data-value="0.2"]')!,
    )
    expect(screen.getByText('1 of 4 blocks')).toBeInTheDocument()
    expect(screen.getByText('CER 0.250')).toBeInTheDocument()
    expect(screen.queryByText('CER 0.084')).not.toBeInTheDocument()

    // Reset filter and sort by worst CER
    fireEvent.click(errorsCheckbox)
    const sortSelect = screen.getByRole('combobox', { name: 'Sort blocks' })
    expect(sortSelect).toHaveAttribute('data-size', 'compact')
    fireEvent.click(sortSelect)
    const sortListbox = await screen.findByRole('listbox', { name: 'Sort blocks' })
    fireEvent.click(
      sortListbox.querySelector<HTMLButtonElement>('[role="option"][data-value="worst-cer"]')!,
    )
    const listItems = screen.getAllByRole('listitem')
    expect(listItems[0]).toHaveTextContent('CER 0.250')
    expect(listItems[1]).toHaveTextContent('CER 0.084')
  })

  it('paginates long block lists and expands all blocks on Show all', () => {
    const manyBlocks: TextDiffBlock[] = Array.from({ length: 65 }, (_, i) => ({
      label: 'Text',
      cer: 0.01,
      wer: 0.05,
      gt: `Block number ${i + 1} full text`,
      hyp: `Block number ${i + 1} full txet`,
    }))
    render(<TextDiffPanel blocks={manyBlocks} pageSize={50} />)

    expect(screen.getAllByRole('listitem')).toHaveLength(50)
    fireEvent.click(screen.getByRole('button', { name: 'Show all (65)' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(65)
    expect(screen.getByText(/Block number 65/)).toBeInTheDocument()
  })

  it('applies shared .diff-ins and .diff-del classes without no-underline in inline, side-by-side, and legend views', () => {
    render(<TextDiffPanel blocks={[sampleBlocks[1]]} />)

    // Legend spans reuse shared diff classes
    const legendDels = document.querySelectorAll('del.diff-del')
    const legendIns = document.querySelectorAll('ins.diff-ins')
    expect(legendDels.length).toBeGreaterThan(1)
    expect(legendIns.length).toBeGreaterThan(1)

    for (const el of document.querySelectorAll('ins')) {
      expect(el).toHaveClass('diff-ins')
      expect(el).not.toHaveClass('no-underline')
    }
    for (const el of document.querySelectorAll('del')) {
      expect(el).toHaveClass('diff-del')
    }

    // Switch to side-by-side and verify the same classes apply
    fireEvent.click(screen.getByRole('button', { name: 'Side-by-side' }))
    expect(document.querySelectorAll('li ins.diff-ins').length).toBeGreaterThan(0)
    expect(document.querySelectorAll('li del.diff-del').length).toBeGreaterThan(0)
    for (const el of document.querySelectorAll('ins')) {
      expect(el).toHaveClass('diff-ins')
      expect(el).not.toHaveClass('no-underline')
    }
  })

  it('exposes role="status" on the persistent count label and empty-match notice during filter updates', () => {
    const exactOnly: TextDiffBlock[] = [sampleBlocks[0]]
    render(<TextDiffPanel blocks={exactOnly} />)

    const statusCount = screen.getByRole('status')
    expect(statusCount).toHaveTextContent('1 block')
    expect(statusCount).toHaveAttribute('aria-atomic', 'true')

    fireEvent.click(screen.getByRole('checkbox', { name: 'Errors only' }))

    // Count status node remains mounted in the DOM and updates text in place
    expect(statusCount).toBeInTheDocument()
    expect(statusCount).toHaveTextContent('0 of 1 blocks')

    const statuses = screen.getAllByRole('status')
    expect(statuses).toHaveLength(2)
    expect(statuses[1]).toHaveTextContent('No blocks match the current filter.')
  })
})
