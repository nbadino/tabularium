// @vitest-environment jsdom
/** The deposit form: verified tables unless asked otherwise, and the description is saved first. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import DepositDialog from './DepositDialog'

const h = vi.hoisted(() => ({
  calls: [] as Array<[string, string, unknown?]>,
  canEdit: true,
  saved: [] as string[],
}))
const series = (id: string, columns: string[]) => ({
  id,
  columns,
  titled: true,
  tables: 1,
  pages: 1,
  rows: 2,
  verified_tables: 1,
  continuations: 0,
  continuation_rows: 0,
})
vi.mock('./projectAccess', () => ({ projectAccess: () => ({ can_edit: h.canEdit }) }))
vi.mock('./auth', () => ({ useAuth: () => ({}) }))
vi.mock('../lib/saveBlob', () => ({ saveBlob: (_: Blob, name: string) => h.saved.push(name) }))
vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(async (path: string) => {
    h.calls.push(['GET', path])
    if (path.endsWith('/deposit'))
      return {
        title: 'Ships',
        description: '',
        version: '1.0',
        license: null,
        creators: [],
        keywords: ['a', 'b'],
        columns: {},
      }
    if (path.includes('/table-series'))
      return { items: [series('s1', ['Port', 'Tons']), series('s2', ['Name'])] }
    return {}
  }),
  apiPut: vi.fn(async (path: string, body: unknown) => {
    h.calls.push(['PUT', path, body])
  }),
  apiDownloadFile: vi.fn(async (path: string) => {
    h.calls.push(['DOWNLOAD', path])
    return { blob: new Blob(), filename: 'ships.zip' }
  }),
}))
beforeEach(() => {
  h.calls = []
  h.saved = []
  h.canEdit = true
})
beforeAll(() => setLocale('en'))
afterEach(cleanup)

const button = () =>
  screen.getByRole('button', { name: 'Download the package' }) as HTMLButtonElement

it('needs an author, saves the description, then downloads the chosen verified tables', async () => {
  render(<DepositDialog projectId={5} onClose={() => {}} />)
  await screen.findByText('Port, Tons')
  expect(button().disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('Author 1'), { target: { value: 'Rossi, Ada' } })
  fireEvent.click(screen.getByRole('checkbox', { name: /^Name/ }))
  fireEvent.change(screen.getByLabelText('Description of Tons'), {
    target: { value: 'Net tonnage' },
  })
  fireEvent.click(button())
  await waitFor(() => expect(h.saved).toEqual(['ships.zip']))
  const [put, download] = h.calls.slice(-2)
  expect(put[2]).toMatchObject({
    title: 'Ships',
    keywords: ['a', 'b'],
    creators: [{ name: 'Rossi, Ada', affiliation: '', orcid: '' }],
    columns: { Tons: { description: 'Net tonnage', unit: '' } },
  })
  expect(download).toEqual(['DOWNLOAD', '/projects/5/deposit/package?verified_only=true&series=s1'])
})

it('asks for the unverified tables only when told to', async () => {
  render(<DepositDialog projectId={5} onClose={() => {}} />)
  await screen.findByText('Port, Tons')
  fireEvent.click(screen.getByLabelText(/Include unverified tables too/))
  await waitFor(() => expect(h.calls[h.calls.length - 1][1]).toContain('verified_only=false'))
})

it('a reader cannot edit the description', async () => {
  h.canEdit = false
  render(<DepositDialog projectId={5} onClose={() => {}} />)
  await screen.findByText(/read-only access/)
  expect((screen.getByLabelText('Title') as HTMLInputElement).matches(':disabled')).toBe(true)
})
