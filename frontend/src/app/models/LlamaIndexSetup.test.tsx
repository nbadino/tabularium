import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiGet, apiPut } from '../../lib/api'
import {
  saveInferenceToBackend,
  syncInferenceFromBackend,
  testInferenceConnection,
} from '../inference'
import { LlamaIndexSetup, ocriaBlockers } from './LlamaIndexSetup'
import type { ModelItem } from './registry'

vi.mock('../../lib/api', () => ({ apiGet: vi.fn(), apiPut: vi.fn() }))
vi.mock('../inference', () => ({
  useInference: () => ({
    enabled: false,
    url: '',
    model: '',
    adapterId: '',
    provider: null,
    hasApiKey: false,
    available: false,
  }),
  saveInferenceToBackend: vi.fn(),
  syncInferenceFromBackend: vi.fn(),
  testInferenceConnection: vi.fn(),
}))

const settings = {
  adapter_id: 'llamaindex-ocria-1',
  display_name: 'OCRia-1 (LlamaIndex)',
  recommended: { workflow: {} },
  overrides: {},
  effective: {
    workflow: {
      tier: 'agentic',
      version: 'latest',
      confidence_score_effort: 'standard',
      languages: ['en'],
      aggressive_table_extraction: true,
      disable_heuristics: false,
      specialized_chart_parsing: 'off',
      cost_optimizer: false,
      ignore_diagonal_text: false,
      ignore_hidden_text: false,
      ignore_text_in_image: false,
      camera_photo_correction: false,
      crop_enabled: false,
      crop_box: { top: 0, bottom: 0, left: 0, right: 0 },
      watermark_handling: 'move_to_end',
      extract_printed_page_number: false,
      markdown_annotate_links: true,
      markdown_annotate_revisions: false,
      markdown_annotate_line_numbers: false,
      markdown_compact_tables: true,
      custom_prompt: '',
      job_timeout_in_seconds: 300,
      job_timeout_extra_time_per_page_in_seconds: 30,
      allowed_page_failure_ratio: 0,
      disable_cache: false,
    },
  },
  restart_required: false,
}

const model = {
  adapter_id: 'llamaindex-ocria-1',
  display_name: 'OCRia-1 (LlamaIndex)',
  tasks: ['layout', 'text', 'table'],
  table_format: 'html',
  hf_repo: '',
  approx_size_gb: null,
  license_note: '',
  train_toolchain: 'none',
  serve_backend: 'llamaindex-api',
  maturity: 'experimental',
  supports_native: true,
  supports_two_stage: false,
  supports_end2end: false,
  export_ready: false,
  local_serve_ready: false,
  local: { runnable: false, runtime: null, reason: 'no_local_runtime', mlx_repo: null },
  cloud_serve_ready: false,
  vast_serve_ready: false,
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
} satisfies ModelItem

describe('LlamaIndexSetup', () => {
  beforeEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.mocked(apiGet).mockResolvedValue(settings)
    vi.mocked(apiPut).mockResolvedValue(settings)
    vi.mocked(testInferenceConnection).mockResolvedValue({
      ok: true,
      url: 'https://api.cloud.llamaindex.ai',
      model: 'ocria-1',
      models_available: ['latest', '2026-09-01'],
    })
    vi.mocked(saveInferenceToBackend).mockResolvedValue({
      enabled: true,
      configured: true,
      url: 'https://api.cloud.llamaindex.ai',
      model: 'ocria-1',
      adapterId: 'llamaindex-ocria-1',
      provider: 'llamaindex',
      apiKey: '',
      hasApiKey: true,
      extraHeaders: {},
      timeout: 120,
      maxPixels: null,
      isCloud: true,
      available: true,
      latencyMs: 10,
      modelsAvailable: [],
      error: null,
    })
    vi.mocked(syncInferenceFromBackend).mockResolvedValue({} as never)
  })

  it('saves the workflow and activates the LlamaIndex provider with the key entered', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<LlamaIndexSetup model={model} onClose={onClose} />)

    await screen.findByRole('heading', { name: 'Configurazione OCRia-1' })
    await user.type(screen.getByLabelText('API key personale'), 'llx-user-key')
    await user.click(screen.getAllByRole('button', { name: 'Salva e usa OCRia-1' })[0])

    await waitFor(() =>
      expect(saveInferenceToBackend).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://api.cloud.llamaindex.ai',
          model: 'ocria-1',
          adapterId: 'llamaindex-ocria-1',
          provider: 'llamaindex',
          apiKey: 'llx-user-key',
        }),
      ),
    )
    expect(apiPut).toHaveBeenCalledWith(
      '/system/model-settings/llamaindex-ocria-1',
      expect.objectContaining({
        workflow: expect.objectContaining({ tier: 'agentic', languages: ['en'] }),
      }),
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('offers Agentic Plus and only the watermark values LlamaCloud accepts', async () => {
    const user = userEvent.setup()
    render(<LlamaIndexSetup model={model} onClose={vi.fn()} />)

    await screen.findByRole('heading', { name: 'Configurazione OCRia-1' })
    await user.click(screen.getByRole('radio', { name: /Agentic Plus/ }))
    expect(screen.getByRole('radio', { name: /Agentic Plus/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    const watermarkCombo = screen
      .getAllByRole('combobox')
      .find((el) => el.textContent?.includes('Sposta in fondo'))!
    expect(watermarkCombo).toBeDefined()
    const watermarkOpts = Array.from(
      watermarkCombo.closest('details')!.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      (option) => option.dataset.value,
    )
    expect(watermarkOpts).toEqual(['move_to_end', 'move_to_start', 'remove'])

    await user.type(screen.getByLabelText('API key personale'), 'llx-user-key')
    await user.click(screen.getAllByRole('button', { name: 'Salva e usa OCRia-1' })[0])
    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith(
        '/system/model-settings/llamaindex-ocria-1',
        expect.objectContaining({ workflow: expect.objectContaining({ tier: 'agentic_plus' }) }),
      ),
    )
  })

  it('shows inline validation on blank API key instead of an unexpected-error notice', async () => {
    const user = userEvent.setup()
    render(<LlamaIndexSetup model={model} onClose={vi.fn()} />)
    await screen.findByRole('heading', { name: 'Configurazione OCRia-1' })
    await user.click(screen.getAllByRole('button', { name: 'Salva e usa OCRia-1' })[0])
    expect(screen.getByRole('alert')).toHaveTextContent(/Inserisci una API key LlamaIndex/)
    expect(screen.queryByText(/Errore imprevisto/i)).toBeNull()
    expect(saveInferenceToBackend).not.toHaveBeenCalled()
  })

  it('uses the shared 24px .btn-icon-sm primitive for language reorder and remove buttons', async () => {
    render(<LlamaIndexSetup model={model} onClose={vi.fn()} />)
    await screen.findByRole('heading', { name: 'Configurazione OCRia-1' })

    const moveUp = screen.getByRole('button', { name: /Sposta en in alto|Move en up/i })
    const moveDown = screen.getByRole('button', { name: /Sposta en in basso|Move en down/i })
    const remove = screen.getByRole('button', { name: /Rimuovi en|Remove en/i })

    expect(moveUp).toHaveClass('btn-icon-sm')
    expect(moveDown).toHaveClass('btn-icon-sm')
    expect(remove).toHaveClass('btn-icon-sm')
  })

  it('exposes roving tabIndex and arrow-key selection on both tier and effort radiogroups', async () => {
    const user = userEvent.setup()
    render(<LlamaIndexSetup model={model} onClose={vi.fn()} />)
    await screen.findByRole('heading', { name: 'Configurazione OCRia-1' })

    const groups = screen.getAllByRole('radiogroup')
    expect(groups).toHaveLength(2)

    // Tier group: starts on Agentic (index 1).
    const [costEffective, agentic, agenticPlus] = within(groups[0]).getAllByRole('radio')
    expect(costEffective).toHaveAttribute('tabindex', '-1')
    expect(agentic).toHaveAttribute('tabindex', '0')
    expect(agenticPlus).toHaveAttribute('tabindex', '-1')

    agentic.focus()
    await user.keyboard('{ArrowRight}')
    expect(agenticPlus).toHaveFocus()
    expect(agenticPlus).toHaveAttribute('aria-checked', 'true')
    expect(agenticPlus).toHaveAttribute('tabindex', '0')
    expect(agentic).toHaveAttribute('tabindex', '-1')

    await user.keyboard('{Home}')
    expect(costEffective).toHaveFocus()
    expect(costEffective).toHaveAttribute('aria-checked', 'true')
    expect(costEffective).toHaveAttribute('tabindex', '0')

    // Effort group: starts on Standard (index 0).
    const [standard, high] = within(groups[1]).getAllByRole('radio')
    expect(standard).toHaveAttribute('tabindex', '0')
    expect(high).toHaveAttribute('tabindex', '-1')

    standard.focus()
    await user.keyboard('{ArrowRight}')
    expect(high).toHaveFocus()
    expect(high).toHaveAttribute('aria-checked', 'true')
    expect(high).toHaveAttribute('tabindex', '0')
    expect(standard).toHaveAttribute('tabindex', '-1')
  })

  it('exposes accessible labels on the language select and crop-edge inputs', async () => {
    const user = userEvent.setup()
    render(<LlamaIndexSetup model={model} onClose={vi.fn()} />)
    await screen.findByRole('heading', { name: 'Configurazione OCRia-1' })

    expect(screen.getByRole('combobox', { name: 'Lingua OCR da aggiungere' })).toBeTruthy()
    await user.click(screen.getByRole('checkbox', { name: /Ritaglia un’area della pagina/i }))
    for (const label of ['Alto', 'Basso', 'Sinistra', 'Destra']) {
      const input = screen.getByLabelText(label)
      expect(input.tagName).toBe('INPUT')
    }
  })
})

describe('ocriaBlockers', () => {
  it('names what makes a job leave OCRia-1', () => {
    expect(ocriaBlockers({ tier: 'agentic', version: 'latest', custom_prompt: '' })).toEqual([])
    expect(
      ocriaBlockers({ tier: 'agentic_plus', version: '2026-09-01', custom_prompt: 'Dates as ISO' }),
    ).toEqual(['tier', 'version', 'prompt'])
  })
})
