// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { DataTable, Th } from './DataTable'

afterEach(cleanup)

describe('DataTable & Th', () => {
  it('renders an sr-only caption by default and defaults Th scope to col', () => {
    const { container } = render(
      <DataTable caption="Elenco utenti">
        <thead>
          <tr>
            <Th>Utente</Th>
            <Th>Ruolo</Th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <Th scope="row">alice</Th>
            <td>admin</td>
          </tr>
        </tbody>
      </DataTable>,
    )

    const table = screen.getByRole('table', { name: 'Elenco utenti' })
    const caption = table.querySelector('caption')
    expect(caption).toHaveTextContent('Elenco utenti')
    expect(caption).toHaveClass('sr-only')
    expect(container.firstElementChild).toHaveClass('overflow-x-auto')

    const colHeaders = screen.getAllByRole('columnheader')
    expect(colHeaders).toHaveLength(2)
    for (const th of colHeaders) {
      expect(th).toHaveAttribute('scope', 'col')
    }
    expect(screen.getByRole('rowheader', { name: 'alice' })).toHaveAttribute('scope', 'row')
  })

  it('supports visible captions and custom or omitted wrappers', () => {
    const { container } = render(
      <DataTable caption="Metriche" captionVisible wrapperClassName={null}>
        <thead>
          <tr>
            <Th>Metrica</Th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>F1</td>
          </tr>
        </tbody>
      </DataTable>,
    )
    expect(container.firstElementChild?.tagName).toBe('TABLE')
    const caption = container.querySelector('caption')
    expect(caption).not.toHaveClass('sr-only')
  })

  it('adds scroll-pad-sticky-thead to the wrapper when stickyHeader is enabled', () => {
    const { container, rerender } = render(
      <DataTable caption="Serie" stickyHeader wrapperClassName="max-h-[60vh] overflow-auto border">
        <thead>
          <tr>
            <Th>Colonna</Th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Valore</td>
          </tr>
        </tbody>
      </DataTable>,
    )
    expect(container.firstElementChild).toHaveClass('overflow-auto', 'scroll-pad-sticky-thead')

    rerender(
      <DataTable caption="Serie" wrapperClassName="max-h-[60vh] overflow-auto border">
        <thead>
          <tr>
            <Th>Colonna</Th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Valore</td>
          </tr>
        </tbody>
      </DataTable>,
    )
    expect(container.firstElementChild).not.toHaveClass('scroll-pad-sticky-thead')
  })

  it('migrates all ten page data tables to DataTable and Th with caption and scope', () => {
    const pagesDir = resolve(__dirname, '../pages')
    const migratedFiles = [
      'UsersPage.tsx',
      'project/ProjectPagesTable.tsx',
      'ReviewQueuePage.tsx',
      'TableSeriesPage.tsx',
      'DatasetPage.tsx',
      'BenchmarkPage.tsx',
      'EvaluationPage.tsx',
      'training/TrainingDashboard.tsx',
      'training/TrainingStatusPanel.tsx',
      'training/GoldEvalPanel.tsx',
    ]
    for (const rel of migratedFiles) {
      const source = readFileSync(resolve(pagesDir, rel), 'utf8')
      expect(source, `${rel} should use <DataTable>`).toMatch(/<DataTable\b/)
      expect(source, `${rel} should use <Th>`).toMatch(/<Th[\s>]/)
      expect(source, `${rel} should not leave raw <table>`).not.toMatch(/<table[\s>]/)
      expect(source, `${rel} should not leave raw <th>`).not.toMatch(/<th[\s>]/)
    }
  })
})
