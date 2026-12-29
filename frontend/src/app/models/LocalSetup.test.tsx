// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { apiDelete } from '../../lib/api'
import { TestQueryProvider } from '../../test/queryWrapper'
import { ConfirmProvider } from '../confirm'
import { LocalSetup } from './LocalSetup'
import type { ModelItem } from './registry'

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return {
    ...actual,
    apiGet: vi.fn(async () => ({
      running: false,
      adapter_id: null,
      port: null,
      pid: null,
      error: null,
    })),
    apiDelete: vi.fn(async () => ({})),
  }
})

afterEach(() => {
  cleanup()
  vi.mocked(apiDelete).mockClear()
})

// The Lloyd's line reader as `/api/models` returns it before its package is
// installed (pinned on the backend by `tests/test_indra_lloyds.py`): no repository.
const reader: ModelItem = {
  adapter_id: 'indra-lloyds',
  display_name: "Indra — Lloyd's registers",
  tasks: ['table'],
  table_format: 'otsl',
  hf_repo: '',
  approx_size_gb: 0.02,
  license_note: '',
  train_toolchain: 'none',
  serve_backend: 'indra-native',
  maturity: 'experimental',
  supports_native: true,
  supports_two_stage: false,
  supports_end2end: false,
  export_ready: false,
  local_serve_ready: true,
  local: { runnable: true, runtime: 'onnxruntime', reason: null, mlx_repo: null },
  cloud_serve_ready: false,
  vast_serve_ready: false,
  cloud_template: null,
  download_only: false,
  downloadable: false,
  installed: false,
  downloading: false,
  expected_bytes: null,
  path: null,
  size_bytes: 0,
  state: 'absent',
  error: null,
  vram_warning: null,
}

describe('LocalSetup', () => {
  it('tells how to install a model that has no repository to download', async () => {
    render(
      <TestQueryProvider>
        <LocalSetup model={reader} onChanged={vi.fn(async () => {})} />
      </TestQueryProvider>,
    )
    expect(
      await screen.findByText(/tabularium models import .* --adapter indra-lloyds/),
    ).toBeInTheDocument()
    // No download button: there is nothing to download.
    expect(
      screen.queryByRole('button', { name: /^(Download|Scarica|Télécharger)/ }),
    ).not.toBeInTheDocument()
  })

  it('does not talk about vLLM for an ONNX Runtime model', async () => {
    render(
      <TestQueryProvider>
        <LocalSetup model={reader} onChanged={vi.fn(async () => {})} />
      </TestQueryProvider>,
    )
    expect(await screen.findByText(/server ONNX Runtime/)).toBeInTheDocument()
    expect(screen.queryByText(/vLLM/)).not.toBeInTheDocument()
  })

  it('does not announce a download for a checkpoint on this machine', async () => {
    const path = '/data/runs/run_1/checkpoints/checkpoint-3-merged'
    render(
      <TestQueryProvider>
        <LocalSetup
          model={{ ...reader, local: { ...reader.local, runtime: 'mlx-vlm', mlx_repo: path } }}
          onChanged={vi.fn(async () => {})}
        />
      </TestQueryProvider>,
    )
    expect(
      await screen.findByText(new RegExp(`già su questo computer, in ${path}`)),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Hugging Face/)).not.toBeInTheDocument()
  })

  it('requires useConfirm() before deleting installed model weights', async () => {
    const onChanged = vi.fn(async () => {})
    const installedModel: ModelItem = {
      ...reader,
      installed: true,
      state: 'installed',
      size_bytes: 2 * 1024 ** 3,
      path: '/models/indra-lloyds',
    }
    render(
      <TestQueryProvider>
        <ConfirmProvider>
          <LocalSetup model={installedModel} onChanged={onChanged} />
        </ConfirmProvider>
      </TestQueryProvider>,
    )

    const deleteBtn = await screen.findByRole('button', { name: 'Elimina i pesi' })
    fireEvent.click(deleteBtn)
    expect(await screen.findByText('Eliminare i pesi del modello?')).toBeInTheDocument()

    // Cancel path does not delete weights.
    fireEvent.click(screen.getByRole('button', { name: 'Annulla' }))
    await waitFor(() =>
      expect(screen.queryByText('Eliminare i pesi del modello?')).not.toBeInTheDocument(),
    )
    expect(apiDelete).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()

    // Confirm path deletes weights and refreshes the registry.
    fireEvent.click(deleteBtn)
    expect(await screen.findByText('Eliminare i pesi del modello?')).toBeInTheDocument()
    const confirmBtns = screen.getAllByRole('button', { name: 'Elimina i pesi' })
    fireEvent.click(confirmBtns[confirmBtns.length - 1])
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith('/models/indra-lloyds'))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  })
})
