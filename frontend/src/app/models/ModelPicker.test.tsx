import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelPicker } from './ModelPicker'
import type { ModelItem } from './registry'

afterEach(cleanup)

const base: ModelItem = {
  adapter_id: 'remote-model',
  display_name: 'Remote Model',
  tasks: ['layout', 'text', 'table'],
  table_format: 'otsl',
  hf_repo: 'org/remote-model',
  approx_size_gb: 1.5,
  license_note: '',
  train_toolchain: 'ms-swift',
  serve_backend: 'vllm-openai',
  maturity: 'supported',
  supports_native: true,
  supports_two_stage: false,
  supports_end2end: true,
  export_ready: true,
  local_serve_ready: true,
  local: { runnable: false, runtime: null, reason: 'no_local_runtime', mlx_repo: null },
  cloud_serve_ready: true,
  vast_serve_ready: true,
  cloud_template: null,
  download_only: false,
  installed: false,
  downloading: false,
  expected_bytes: null,
  path: null,
  size_bytes: 0,
  state: 'absent',
  error: null,
  vram_warning: null,
}

const remote = base
const local: ModelItem = {
  ...base,
  adapter_id: 'local-model',
  display_name: 'Local Model',
  hf_repo: 'org/local-model',
  local: { runnable: true, runtime: 'onnxruntime', reason: null, mlx_repo: null },
}

function renderPicker() {
  render(
    <ModelPicker
      models={[remote, local]}
      loading={false}
      selectedId={null}
      onSelect={vi.fn()}
      onChanged={vi.fn(async () => {})}
    />,
  )
}

const allButton = () => screen.getByRole('button', { name: /^(All|Tutti|Tous) \(2\)$/ })
const hereButton = () => screen.getByRole('button', { name: /\(1\)$/ })

describe('ModelPicker', () => {
  it('lists the whole catalogue by default, even when one model runs on this computer', () => {
    // Reported symptom (23 Nov): after installing the first local model the page
    // opened on "Run on this computer (1)" and the other 19 models looked gone.
    renderPicker()
    expect(screen.getByText('Remote Model')).toBeInTheDocument()
    expect(screen.getByText('Local Model')).toBeInTheDocument()
    expect(allButton()).toHaveAttribute('aria-pressed', 'true')
    expect(hereButton()).toHaveAttribute('aria-pressed', 'false')
  })

  it('narrows to the models that run here only when asked', () => {
    renderPicker()
    fireEvent.click(hereButton())
    expect(screen.queryByText('Remote Model')).not.toBeInTheDocument()
    expect(screen.getByText('Local Model')).toBeInTheDocument()
    fireEvent.click(allButton())
    expect(screen.getByText('Remote Model')).toBeInTheDocument()
  })

  it('renders zero crimson primary buttons when no model is selected and highlights only the selected row', () => {
    const { container, rerender } = render(
      <ModelPicker
        models={[remote, local]}
        loading={false}
        selectedId={null}
        onSelect={vi.fn()}
        onChanged={vi.fn(async () => {})}
      />,
    )
    expect(container.querySelectorAll('li button.btn-primary')).toHaveLength(0)

    rerender(
      <ModelPicker
        models={[remote, local]}
        loading={false}
        selectedId="remote-model"
        onSelect={vi.fn()}
        onChanged={vi.fn(async () => {})}
      />,
    )
    const primaryButtons = container.querySelectorAll('li button.btn-primary')
    expect(primaryButtons).toHaveLength(1)
    expect(primaryButtons[0]).toHaveTextContent(/Continue|Continua|Continuer/)
  })
})

it('removing a custom model asks before deleting its weights', async () => {
  const ask = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const fetch = vi.spyOn(globalThis, 'fetch')
  render(
    <ModelPicker
      models={[{ ...base, adapter_id: 'custom-mine' }]}
      loading={false}
      selectedId={null}
      onSelect={vi.fn()}
      onChanged={vi.fn(async () => {})}
    />,
  )
  fireEvent.click(screen.getByText(/Remove definition|Rimuovi definizione|Supprimer la définition/))
  await Promise.resolve()
  expect(ask).toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
  ask.mockRestore()
  fetch.mockRestore()
})

describe('ModelPicker import and export', () => {
  it('shows an Export download link only for installed models when admin can manage', () => {
    const installedCustom: ModelItem = {
      ...local,
      adapter_id: 'custom-finetuned-01',
      display_name: 'Qwen2.5-VL · fine-tuned run-04',
      installed: true,
      state: 'installed',
    }
    const { rerender } = render(
      <ModelPicker
        models={[remote, installedCustom]}
        loading={false}
        canAdmin={true}
        selectedId={null}
        onSelect={vi.fn()}
        onChanged={vi.fn(async () => {})}
      />,
    )
    const exportLinks = screen.getAllByRole('link', { name: /Export|Esporta|Exporter/ })
    expect(exportLinks).toHaveLength(1)
    expect(exportLinks[0]).toHaveAttribute('href', '/api/models/custom-finetuned-01/export')
    expect(exportLinks[0]).toHaveAttribute('download')

    rerender(
      <ModelPicker
        models={[remote, installedCustom]}
        loading={false}
        readOnly={true}
        canAdmin={false}
        selectedId={null}
        onSelect={vi.fn()}
        onChanged={vi.fn(async () => {})}
      />,
    )
    expect(screen.queryByRole('link', { name: /Export|Esporta|Exporter/ })).toBeNull()
  })

  it('opens the inline import panel in Local archive mode, switches modes, and uploads FormData', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ adapter_id: 'custom-new' }), { status: 200 }),
      )
    const onChanged = vi.fn(async () => {})

    render(
      <ModelPicker
        models={[remote, local]}
        loading={false}
        canAdmin={true}
        openImportTrigger={1}
        selectedId={null}
        onSelect={vi.fn()}
        onChanged={onChanged}
      />,
    )

    expect(screen.getByTestId('import-model-panel')).toBeInTheDocument()
    const localTab = screen.getByRole('tab', {
      name: /Local archive|Archivio locale|Archive locale/,
    })
    const hfTab = screen.getByRole('tab', { name: 'Hugging Face' })
    expect(localTab).toHaveAttribute('aria-selected', 'true')
    expect(hfTab).toHaveAttribute('aria-selected', 'false')

    // Switch to Hugging Face tab and back
    fireEvent.click(hfTab)
    expect(hfTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByPlaceholderText('org/model-name')).toBeInTheDocument()
    fireEvent.click(localTab)
    expect(localTab).toHaveAttribute('aria-selected', 'true')

    // Toggle to server folder path and submit
    fireEvent.click(
      screen.getByRole('button', {
        name: /server folder path|cartella sul server|dossier sur le serveur/i,
      }),
    )
    const folderInput = screen.getByPlaceholderText(/checkpoint/i)
    fireEvent.change(folderInput, { target: { value: '/srv/models/my-ckpt' } })

    const submit = screen.getByRole('button', {
      name: /Import model|Importa modello|Importer le modèle/,
    })
    fireEvent.click(submit)

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/models/import',
      expect.objectContaining({ method: 'POST', body: expect.any(FormData) }),
    )
    const sentForm = fetchSpy.mock.calls[0][1]?.body as FormData
    expect(sentForm.get('source_path')).toBe('/srv/models/my-ckpt')
    expect(sentForm.get('trust_remote_code')).toBeNull()
    fetchSpy.mockRestore()
  })
})
