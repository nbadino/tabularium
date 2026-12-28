// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, useLocation } from 'react-router'
import { apiGet } from '../lib/api'
import { TestQueryProvider } from '../test/queryWrapper'
import ResultsPage from './ResultsPage'

vi.mock('../app/inference', () => ({
  useInference: () => ({ enabled: false }),
  syncInferenceFromBackend: vi.fn(),
  toggleInferenceEnabled: vi.fn(),
}))
vi.mock('../app/auth', () => ({ useCanAdminister: () => false }))
vi.mock('../app/models/names', () => ({ useModelNames: () => () => 'OCR', runTitle: () => 'OCR' }))
vi.mock('../lib/api', () => ({
  apiGet: vi.fn(),
  apiDownloadFile: vi.fn(),
  apiPost: vi.fn(),
}))

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const makeRun = (id: number, projectId: number, relPath: string, detected = 10) => ({
  id,
  project_id: projectId,
  state: 'finished',
  engine: 'ocr',
  provider: 'local',
  adapter_id: 'local-ocr',
  total_pages: 1,
  completed_pages: 1,
  failed_pages: 0,
  created_at: '2026-10-16T10:58:00',
  items: [
    {
      id: id * 10,
      page_id: id * 100,
      rel_path: relPath,
      page_status: 'approved',
      state: 'finished',
      detected,
      inserted: detected,
      blocks: 0,
      drafts: 0,
    },
  ],
})

function LocationDisplay() {
  const { pathname, search } = useLocation()
  return <output data-testid="loc">{pathname + search}</output>
}

afterEach(() => {
  cleanup()
  vi.mocked(apiGet).mockReset()
})

it('keeps original detections visible after the run’s saved blocks have been replaced during review', async () => {
  vi.mocked(apiGet).mockImplementation(async (path: string) => {
    if (path === '/projects') return { items: [{ id: 1, name: 'Archive', pages_count: 1 }] }
    if (path === '/pages/6/annotations') {
      return { items: [{ id: 11, label: 'Text', content: 'Corrected by a person' }] }
    }
    const run = {
      id: 24,
      project_id: 1,
      state: 'finished',
      engine: 'ocr',
      provider: 'local',
      adapter_id: 'local-ocr',
      total_pages: 1,
      completed_pages: 1,
      failed_pages: 0,
      created_at: '2026-10-16T10:58:00',
      items: [
        {
          id: 1,
          page_id: 6,
          rel_path: '000001_page.png',
          page_status: 'approved',
          state: 'finished',
          detected: 317,
          inserted: 317,
          blocks: 0,
          drafts: 0,
          result: path.endsWith('?result_page=6')
            ? { blocks: [{ id: 11, label: 'Text', content: 'SS Pamir arrived' }] }
            : null,
        },
      ],
    }
    if (path.startsWith('/recognition-runs?')) return { items: [run] }
    return run
  })

  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/risultati?project=1&run=24']}>
        <ResultsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )
  expect(
    await screen.findByText('317 blocchi trovati in questo riconoscimento'),
  ).toBeInTheDocument()
  expect(screen.getByText('page.png')).toBeInTheDocument()
  expect(screen.getByText('Pagina attuale: Approvata')).toBeInTheDocument()
  expect(screen.queryByText('Senza blocchi')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Scarica .pdf' })).toBeInTheDocument()
  await screen.findByRole('button', { name: 'Anteprima' })
  screen.getByRole('button', { name: 'Anteprima' }).click()
  expect(await screen.findByText('SS Pamir arrived')).toBeInTheDocument()
  expect(screen.queryByText('Corrected by a person')).not.toBeInTheDocument()
})

it('drops out-of-order openRun responses and keeps URL and active run on the latest selection', async () => {
  const run10 = makeRun(10, 1, '000001_old.png', 10)
  const run20 = makeRun(20, 1, '000002_new.png', 20)
  const run30 = makeRun(30, 1, '000003_latest.png', 30)
  const slow20 = deferred<typeof run20>()
  const fast30 = deferred<typeof run30>()

  vi.mocked(apiGet).mockImplementation((path: string) => {
    if (path === '/projects')
      return Promise.resolve({ items: [{ id: 1, name: 'Archive', pages_count: 3 }] })
    if (path === '/recognition-runs?project_id=1')
      return Promise.resolve({ items: [run10, run20, run30] })
    if (path === '/projects/1/recognition-runs/10') return Promise.resolve(run10)
    if (path === '/projects/1/recognition-runs/20') return slow20.promise
    if (path === '/projects/1/recognition-runs/30') return fast30.promise
    return Promise.resolve(run10)
  })

  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/risultati?project=1&run=10']}>
        <LocationDisplay />
        <ResultsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )

  expect(await screen.findByText('old.png')).toBeInTheDocument()
  const selects = screen.getAllByRole('combobox')
  const runSelect = selects[1]

  // Trigger run 20, then immediately trigger run 30 before run 20 settles.
  fireEvent.click(runSelect)
  fireEvent.click(screen.getByRole('option', { name: /^#20\b/ }))
  fireEvent.click(runSelect)
  fireEvent.click(screen.getByRole('option', { name: /^#30\b/ }))

  // Newer run 30 resolves first.
  fast30.resolve(run30)
  expect(await screen.findByText('latest.png')).toBeInTheDocument()
  await waitFor(() =>
    expect(screen.getByTestId('loc')).toHaveTextContent('/risultati?project=1&run=30'),
  )

  // Older run 20 resolves late and must be ignored.
  slow20.resolve(run20)
  await Promise.resolve()

  expect(screen.getByText('latest.png')).toBeInTheDocument()
  expect(screen.queryByText('new.png')).not.toBeInTheDocument()
  expect(screen.getByTestId('loc')).toHaveTextContent('/risultati?project=1&run=30')
})

it('drops out-of-order onProject responses so stale project runs do not overwrite the active project', async () => {
  const runP1 = makeRun(11, 1, '000001_p1.png', 11)
  const runP2 = makeRun(22, 2, '000002_p2.png', 22)
  const p1Runs = deferred<{ items: Array<typeof runP1> }>()
  const p2Runs = deferred<{ items: Array<typeof runP2> }>()

  vi.mocked(apiGet).mockImplementation((path: string) => {
    if (path === '/projects') {
      return Promise.resolve({
        items: [
          { id: 1, name: 'Project One', pages_count: 1 },
          { id: 2, name: 'Project Two', pages_count: 1 },
        ],
      })
    }
    if (path === '/recognition-runs?project_id=1') return p1Runs.promise
    if (path === '/recognition-runs?project_id=2') return p2Runs.promise
    if (path === '/projects/1/recognition-runs/11') return Promise.resolve(runP1)
    if (path === '/projects/2/recognition-runs/22') return Promise.resolve(runP2)
    return Promise.resolve({ items: [] })
  })

  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/risultati?project=1']}>
        <LocationDisplay />
        <ResultsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )

  const projectSelect = await screen.findByRole('combobox', { name: 'Progetto' })
  await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/recognition-runs?project_id=1'))

  // Switch to Project 2 while Project 1 is still loading.
  fireEvent.click(projectSelect)
  fireEvent.click(screen.getByRole('option', { name: 'Project Two' }))
  await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/recognition-runs?project_id=2'))

  // Stale Project 1 resolves first; it must not clear loading or show Project 1's run.
  p1Runs.resolve({ items: [runP1] })
  await Promise.resolve()
  expect(screen.queryByText('p1.png')).not.toBeInTheDocument()
  expect(screen.getByRole('status', { name: 'Caricamento…' })).toBeInTheDocument()

  // Active Project 2 resolves.
  p2Runs.resolve({ items: [runP2] })
  expect(await screen.findByText('p2.png')).toBeInTheDocument()
  await waitFor(() =>
    expect(screen.getByTestId('loc')).toHaveTextContent('/risultati?project=2&run=22'),
  )
})

it('compares a recognition run against verified annotations or another run on demand', async () => {
  const points = [
    [0, 0],
    [500, 80],
  ]
  // The other run has not read the page yet.
  let readingB: object[] = []
  const runA = {
    ...makeRun(10, 1, '000001_folio.png', 2),
    items: [
      {
        id: 100,
        page_id: 50,
        rel_path: '000001_folio.png',
        page_status: 'approved',
        state: 'finished',
        detected: 2,
        inserted: 2,
        blocks: 2,
        drafts: 0,
      },
    ],
  }
  const runB = {
    ...makeRun(20, 1, '000001_folio.png', 2),
    items: [
      {
        id: 200,
        page_id: 50,
        rel_path: '000001_folio.png',
        page_status: 'approved',
        state: 'finished',
        detected: 2,
        inserted: 2,
        blocks: 2,
        drafts: 0,
      },
    ],
  }

  vi.mocked(apiGet).mockImplementation(async (path: string) => {
    if (path === '/projects') return { items: [{ id: 1, name: 'Archive', pages_count: 1 }] }
    if (path === '/recognition-runs?project_id=1') return { items: [runA, runB] }
    if (path === '/projects/1/recognition-runs/10') return runA
    if (path === '/projects/1/recognition-runs/10?result_page=50') {
      return {
        ...runA,
        items: [
          {
            ...runA.items[0],
            result: {
              blocks: [{ id: 1, label: 'Text', content: 'Incipit epistola beati', points }],
            },
          },
        ],
      }
    }
    if (path === '/projects/1/recognition-runs/20?result_page=50') {
      return {
        ...runB,
        items: [
          {
            ...runB.items[0],
            result: {
              blocks: readingB,
            },
          },
        ],
      }
    }
    if (path === '/pages/50/annotations') {
      return {
        items: [
          { id: 9, label: 'Text', content: 'Incipit epistola sancti', confirmed: true, points },
        ],
      }
    }
    return runA
  })

  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/risultati?project=1&run=10']}>
        <ResultsPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )

  expect(await screen.findByText('folio.png')).toBeInTheDocument()
  const compareSelect = screen.getByRole('combobox', { name: 'Confronta con' })

  // Select Verified annotations and expand the page row
  fireEvent.click(compareSelect)
  fireEvent.click(screen.getByRole('option', { name: 'Annotazioni verificate' }))
  fireEvent.click(screen.getByRole('button', { name: 'Anteprima' }))

  expect(await screen.findByText(/CER medio/)).toBeInTheDocument()
  expect(document.querySelectorAll('li del').length).toBeGreaterThan(0)
  expect(document.querySelectorAll('li ins').length).toBeGreaterThan(0)

  // Switch comparison to Run #20 while row is already expanded
  fireEvent.click(compareSelect)
  fireEvent.click(screen.getByRole('option', { name: /Esecuzione #20/ }))
  await waitFor(() =>
    expect(apiGet).toHaveBeenCalledWith('/projects/1/recognition-runs/20?result_page=50'),
  )
  expect(await screen.findByText(/Nessun blocco di testo da confrontare/)).toBeInTheDocument()
  expect(screen.queryByText(/CER medio/)).not.toBeInTheDocument()

  // Opened again once that run has read the page, the row shows the comparison.
  readingB = [{ id: 2, label: 'Text', content: 'Incipit epistola sancti', points }]
  fireEvent.click(screen.getByRole('button', { name: 'Nascondi anteprima' }))
  fireEvent.click(screen.getByRole('button', { name: 'Anteprima' }))
  expect(await screen.findByText(/CER medio/)).toBeInTheDocument()
  expect(await screen.findByText(/Esecuzione #20 vs Esecuzione #10/)).toBeInTheDocument()
})
