// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { apiGet, apiPost, apiPut } from '../../lib/api'
import { TestQueryProvider } from '../../test/queryWrapper'
import { ConfirmProvider } from '../confirm'
import { type CloudProvider, CloudSetup } from './CloudSetup'

vi.mock('../../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    // A Vast.ai tunnel left open by an earlier session.
    if (path === '/system/cloud/tunnel')
      return { running: true, host: 'h.example', port: 2222, local_port: 9999 }
    if (path.startsWith('/system/cloud/modal'))
      return { cli: true, token: true, endpoint: null, task: null }
    if (path === '/system/cloud/vast/models') return { items: [] }
    if (path.startsWith('/system/secrets/')) return { configured: false }
    return {}
  }),
  apiPost: vi.fn(async () => ({ ok: true })),
  apiPut: vi.fn(async (_path: string, body: object) => body),
  apiDelete: vi.fn(async () => ({})),
  ApiError: class ApiError extends Error {},
}))

const show = (provider: CloudProvider, onSaved = () => {}, adapterId = 'monkeyocrv2-parsing') =>
  render(
    <TestQueryProvider>
      <MemoryRouter>
        <ConfirmProvider>
          <CloudSetup
            provider={provider}
            adapterId={adapterId}
            modelLabel="MonkeyOCRv2"
            onSaved={onSaved}
          />
        </ConfirmProvider>
      </MemoryRouter>
    </TestQueryProvider>,
  )

describe('CloudSetup', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })
  afterEach(cleanup)

  it('configuring Modal leaves an open Vast.ai tunnel alone', async () => {
    show('modal')
    await screen.findByRole('button', { name: 'Esegui deploy serverless' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Neither probed nor saved as the active configuration.
    expect(apiPost).not.toHaveBeenCalled()
    expect(apiPut).not.toHaveBeenCalled()
    expect(
      vi.mocked(apiGet).mock.calls.every(([path]) => path.startsWith('/system/cloud/modal')),
    ).toBe(true)
  })

  it('says before the deploy which models cannot read pages on Modal', async () => {
    for (const adapterId of ['mineru2.5', 'glm-ocr', 'teleocr']) {
      show('modal', () => {}, adapterId)
      expect(await screen.findByText(/non può ancora leggere le pagine/)).toBeInTheDocument()
      cleanup()
    }
    show('modal')
    await screen.findByRole('button', { name: 'Esegui deploy serverless' })
    expect(screen.queryByText(/non può ancora leggere le pagine/)).not.toBeInTheDocument()
  })

  it('remembers the "keep warm" choice for Modal', async () => {
    show('modal')
    fireEvent.click(await screen.findByRole('checkbox'))
    cleanup()
    show('modal')
    expect(await screen.findByRole('checkbox')).toBeChecked()
  })

  it('says why a manual endpoint was not saved', async () => {
    const onSaved = vi.fn()
    vi.mocked(apiPost).mockRejectedValueOnce(new Error('connection refused'))
    show('manual', onSaved)
    fireEvent.click(screen.getByRole('button', { name: 'Salva e applica' }))
    expect(await screen.findByText(/connection refused/)).toBeInTheDocument()
    expect(apiPut).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('reports a saved manual endpoint', async () => {
    const onSaved = vi.fn()
    show('manual', onSaved)
    fireEvent.click(screen.getByRole('button', { name: 'Salva e applica' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(apiPut).toHaveBeenCalledWith(
      '/system/inference',
      expect.objectContaining({ adapter_id: 'monkeyocrv2-parsing' }),
    )
  })

  it('renders Modal model label as a non-interactive badge and keeps at most one btn-primary button', async () => {
    const { container } = show('modal')
    const deployBtn = await screen.findByRole('button', { name: 'Esegui deploy serverless' })
    expect(deployBtn).toHaveClass('btn-primary')
    // Model name is rendered as a badge, never as a clickable button.
    expect(screen.queryByRole('button', { name: /MonkeyOCR/i })).not.toBeInTheDocument()
    expect(container.querySelectorAll('.badge').length).toBeGreaterThanOrEqual(2)
    expect(container.querySelectorAll('button.btn-primary')).toHaveLength(1)

    cleanup()
    vi.mocked(apiGet).mockImplementationOnce(async () => ({
      cli: true,
      token: true,
      endpoint: 'https://demo.modal.run',
      task: null,
    }))
    const withEndpoint = show('modal')
    const useEndpointBtn = await screen.findByRole('button', {
      name: 'Usa questo URL e testa la connessione',
    })
    expect(useEndpointBtn).toHaveClass('btn-primary')
    const redeployBtn = screen.getByRole('button', { name: 'Aggiorna deploy' })
    expect(redeployBtn).not.toHaveClass('btn-primary')
    expect(withEndpoint.container.querySelectorAll('button.btn-primary')).toHaveLength(1)
  })
})
