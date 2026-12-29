// @vitest-environment jsdom
/**
 * Table schema hint: loads, saves, and warns when the active model does not accept a textual hint
 * (engines with a protocol prompt or a native pipeline).
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'

vi.mock('../../lib/api', () => ({ apiGet: vi.fn(), apiPut: vi.fn() }))

import { apiGet, apiPut } from '../../lib/api'
import TableHintEditor from './TableHintEditor'

const mockGet = vi.mocked(apiGet) as unknown as ReturnType<typeof vi.fn>
const mockPut = vi.mocked(apiPut) as unknown as ReturnType<typeof vi.fn>

afterEach(() => {
  cleanup()
  mockGet.mockReset()
  mockPut.mockReset()
})

describe('TableHintEditor', () => {
  it('loads the hint, shows it and saves it', async () => {
    mockGet.mockResolvedValue({
      hint: 'Year e Tons unite',
      active_model: 'Qwen3-VL-8B',
      accepts_hint: true,
    })
    mockPut.mockResolvedValue({
      hint: 'Year e Tens unite',
      active_model: 'Qwen3-VL-8B',
      accepts_hint: true,
    })

    render(<TableHintEditor projectId={3} />)
    const area = await screen.findByRole('textbox', { name: 'Schema tabella' })
    await waitFor(() => expect(area).toHaveValue('Year e Tons unite'))
    expect(screen.getByText(/Il modello attivo/)).toBeTruthy()

    await userEvent.clear(area)
    await userEvent.type(area, 'Year e Tens unite')

    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)

    await userEvent.click(screen.getByRole('button', { name: 'Salva' }))

    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/projects/3/table-hint', {
        hint: 'Year e Tens unite',
      }),
    )
    await waitFor(() => {
      const savedEvent = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(savedEvent)
      expect(savedEvent.defaultPrevented).toBe(false)
    })
  })

  it('warns when the active model ignores the text hint', async () => {
    mockGet.mockResolvedValue({
      hint: '',
      active_model: 'MinerU2.5',
      accepts_hint: false,
    })

    render(<TableHintEditor projectId={3} />)
    expect(await screen.findByText(/ignora/)).toBeTruthy()
  })
})
