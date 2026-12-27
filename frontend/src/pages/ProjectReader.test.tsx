import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { Project } from '../lib/types'
import ProjectReader from './ProjectReader'

const h = vi.hoisted(() => ({ urls: [] as string[] }))
vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (url: string) => {
    h.urls.push(url)
    if (url.endsWith('/pages')) return { items: [{ id: 8, project_id: 3, rel_path: 'pagina.png' }] }
    if (url.endsWith('/annotations'))
      return { items: [{ id: 7, label: 'Table', confirmed: true, order_idx: 0 }] }
    return {
      grid: {
        rows: 2,
        cols: 2,
        cells: [
          { r: 0, c: 0, rowspan: 1, colspan: 2, text: '<script>merged header</script>' },
          { r: 1, c: 0, rowspan: 1, colspan: 1, text: 'Aurora' },
          { r: 1, c: 1, rowspan: 1, colspan: 1, text: 'Genoa' },
        ],
      },
    }
  }),
  ApiError: class extends Error {},
}))
vi.mock('../app/live', () => ({
  connectPage: vi.fn(),
  disconnectPage: vi.fn(),
  onAnnotationsChanged: () => () => {},
}))
afterEach(() => {
  cleanup()
  h.urls = []
})
const project = { id: 3, name: 'Registro' } as Project
it('shows the saved text and merged cells without mounting editing controls', async () => {
  render(
    <MemoryRouter initialEntries={['/annotazione?project=3&page=8']}>
      <ProjectReader project={project} projects={[project]} />
    </MemoryRouter>,
  )
  const header = await screen.findByRole('columnheader', { name: '<script>merged header</script>' })
  expect(header).toHaveAttribute('colspan', '2')
  expect(header).toHaveAttribute('scope', 'col')
  expect(header.closest('thead')).not.toBeNull()
  expect(
    screen.getByRole('table', { name: 'Tabella salvata' }).querySelector('caption'),
  ).toHaveClass('sr-only')
  expect(screen.getByRole('cell', { name: 'Aurora' })).toBeInTheDocument()
  expect(document.querySelector('script')).toBeNull()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(h.urls).toEqual(['/projects/3/pages', '/pages/8/annotations', '/blocks/7/table'])
})
it('an unrelated page is neither opened nor silently replaced', async () => {
  render(
    <MemoryRouter initialEntries={['/annotazione?project=3&page=999']}>
      <ProjectReader project={project} projects={[project]} />
    </MemoryRouter>,
  )
  await screen.findByText(
    'La pagina richiesta non è disponibile in questo progetto. Scegli una pagina dall’elenco.',
  )
  expect(h.urls).toEqual(['/projects/3/pages'])
})
