// @vitest-environment jsdom
/** Tests for the collapsible EntityLayerPanel: column mapping, entity CRUD, explicit confirmation, reject/clear, and series race guard. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLocale, setLocale } from '../i18n'
import type { ProjectEntity, SeriesEntities } from '../lib/types'
import EntityLayerPanel from './EntityLayerPanel'

const calls = vi.hoisted(() => ({
  gets: [] as string[],
  posts: [] as { url: string; body: unknown }[],
  puts: [] as { url: string; body: unknown }[],
  deletes: [] as string[],
  onGet: (_url: string): unknown => ({}),
  onPost: (_url: string, _body: unknown): unknown => ({}),
  onPut: (_url: string, _body: unknown): unknown => ({}),
  onDelete: (_url: string): unknown => ({ deleted: true }),
}))

vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(async (url: string) => {
    calls.gets.push(url)
    return calls.onGet(url)
  }),
  apiPost: vi.fn(async (url: string, body: unknown) => {
    calls.posts.push({ url, body })
    return calls.onPost(url, body)
  }),
  apiPut: vi.fn(async (url: string, body: unknown) => {
    calls.puts.push({ url, body })
    return calls.onPut(url, body)
  }),
  apiDelete: vi.fn(async (url: string) => {
    calls.deletes.push(url)
    return calls.onDelete(url)
  }),
}))

const GENOVA: ProjectEntity = {
  id: 1,
  project_id: 3,
  kind: 'place',
  canonical_name: 'Genova',
  external_id: 'Q1449',
  authority: 'wikidata',
  notes: null,
  entity_ref: 'wikidata:Q1449',
  created_by: 1,
  created_at: '2026-12-28T00:00:00Z',
}

const EMPTY_RESPONSE: SeriesEntities = {
  series_id: 's1',
  columns: ['Port', 'Tons'],
  entity_columns: {},
  entities: [],
  mentions: [],
  confirmed_count: 0,
  pending_count: 0,
}

const SUGGESTED_RESPONSE: SeriesEntities = {
  series_id: 's1',
  columns: ['Port', 'Tons'],
  entity_columns: { Port: 'place' },
  entities: [GENOVA],
  mentions: [
    {
      column_name: 'Port',
      kind: 'place',
      mention_norm: 'genoa',
      mention_raw: 'Genoa',
      count: 3,
      status: 'suggested',
      entity_id: null,
      canonical_name: null,
      entity_ref: null,
      candidates: [
        {
          entity_id: 1,
          canonical_name: 'Genova',
          kind: 'place',
          entity_ref: 'wikidata:Q1449',
          score: 0.91,
          exact: false,
        },
      ],
    },
  ],
  confirmed_count: 0,
  pending_count: 1,
}

const CONFIRMED_RESPONSE: SeriesEntities = {
  ...SUGGESTED_RESPONSE,
  mentions: [
    {
      ...SUGGESTED_RESPONSE.mentions[0],
      status: 'confirmed',
      entity_id: 1,
      canonical_name: 'Genova',
      entity_ref: 'wikidata:Q1449',
    },
  ],
  confirmed_count: 1,
  pending_count: 0,
}

const REJECTED_RESPONSE: SeriesEntities = {
  ...SUGGESTED_RESPONSE,
  mentions: [
    {
      ...SUGGESTED_RESPONSE.mentions[0],
      status: 'rejected',
      entity_id: null,
      canonical_name: null,
      entity_ref: null,
    },
  ],
  confirmed_count: 0,
  pending_count: 0,
}

describe('EntityLayerPanel', () => {
  let prevLocale = 'en'

  beforeEach(() => {
    prevLocale = getLocale()
    setLocale('en')
    calls.gets = []
    calls.posts = []
    calls.puts = []
    calls.deletes = []
    calls.onGet = () => EMPTY_RESPONSE
    calls.onPost = () => GENOVA
    calls.onPut = () => SUGGESTED_RESPONSE
    calls.onDelete = () => ({ deleted: true })
  })

  afterEach(() => {
    cleanup()
    setLocale(prevLocale as 'it' | 'en' | 'fr')
  })

  it('lazy loads, configures columns, creates entity, confirms suggestion, rejects, and clears', async () => {
    const onChanged = vi.fn()
    render(
      <EntityLayerPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        canEditOverride={true}
        onChanged={onChanged}
      />,
    )

    // Collapsed by default: zero network requests.
    expect(calls.gets).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: /Entity linking and canonical names/ }))
    expect(await screen.findByRole('cell', { name: 'Port' })).toBeInTheDocument()

    // Configure Port as place and save.
    fireEvent.click(screen.getByRole('combobox', { name: 'Port: Entity kind' }))
    const portListbox = await screen.findByRole('listbox', { name: 'Port: Entity kind' })
    fireEvent.click(within(portListbox).getByRole('option', { name: 'Place' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save columns' }))
    await waitFor(() => expect(calls.puts).toHaveLength(1))
    expect(calls.puts[0]).toEqual({
      url: '/projects/3/table-series/s1/entities/columns?verified_only=false&continuations=true',
      body: { columns: { Port: 'place' } },
    })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // Create entity via form.
    calls.onGet = () => SUGGESTED_RESPONSE
    fireEvent.change(screen.getByLabelText('Canonical name'), { target: { value: 'Genova' } })
    fireEvent.change(screen.getByLabelText('External ID (e.g. Q1449)'), {
      target: { value: 'Q1449' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add entity' }))
    await waitFor(() => expect(calls.posts).toHaveLength(1))
    expect(calls.posts[0]).toEqual({
      url: '/projects/3/entities',
      body: {
        kind: 'place',
        canonical_name: 'Genova',
        authority: null,
        external_id: 'Q1449',
        notes: null,
      },
    })
    expect(await screen.findByRole('button', { name: 'Confirm Genova (91%)' })).toBeInTheDocument()

    // Confirm top suggestion with one click.
    calls.onPut = () => CONFIRMED_RESPONSE
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Genova (91%)' }))
    await waitFor(() => expect(calls.puts).toHaveLength(2))
    expect(calls.puts[1]).toEqual({
      url: '/projects/3/table-series/s1/entities/confirm?verified_only=false&continuations=true',
      body: {
        column_name: 'Port',
        mention_raw: 'Genoa',
        action: 'confirm',
        entity_id: 1,
      },
    })
    expect(await screen.findByText('confirmed')).toBeInTheDocument()

    // Reject mention.
    calls.onPut = () => REJECTED_RESPONSE
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(calls.puts).toHaveLength(3))
    expect(calls.puts[2]).toEqual({
      url: '/projects/3/table-series/s1/entities/confirm?verified_only=false&continuations=true',
      body: {
        column_name: 'Port',
        mention_raw: 'Genoa',
        action: 'reject',
        entity_id: null,
      },
    })
    expect(await screen.findByText('rejected')).toBeInTheDocument()

    // Clear decision.
    calls.onPut = () => SUGGESTED_RESPONSE
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(calls.puts).toHaveLength(4))
    expect(calls.puts[3]).toEqual({
      url: '/projects/3/table-series/s1/entities/confirm?verified_only=false&continuations=true',
      body: {
        column_name: 'Port',
        mention_raw: 'Genoa',
        action: 'clear',
        entity_id: null,
      },
    })
    expect(await screen.findByText('suggested')).toBeInTheDocument()
  })

  it('ignores out-of-order responses when seriesId changes', async () => {
    let resolveS1!: (val: SeriesEntities) => void
    calls.onGet = (url) => {
      if (url.includes('/table-series/s1/')) {
        return new Promise<SeriesEntities>((resolve) => {
          resolveS1 = resolve
        })
      }
      return {
        series_id: 's2',
        columns: ['Vessel'],
        entity_columns: {},
        entities: [],
        mentions: [],
        confirmed_count: 0,
        pending_count: 0,
      }
    }

    const { rerender } = render(
      <EntityLayerPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
        onChanged={() => {}}
      />,
    )

    rerender(
      <EntityLayerPanel
        projectId={3}
        seriesId="s2"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
        onChanged={() => {}}
      />,
    )

    expect(await screen.findByRole('cell', { name: 'Vessel' })).toBeInTheDocument()
    resolveS1(SUGGESTED_RESPONSE)
    await waitFor(() => expect(screen.queryByText('Genoa')).not.toBeInTheDocument())
    expect(screen.getByRole('cell', { name: 'Vessel' })).toBeInTheDocument()
  })
})
