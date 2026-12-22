import { DEFAULT_MODEL_ID } from '../../lib/constants'

/** Served model + adapter to activate when a template's endpoint is used. */
export const MODAL_TEMPLATE_TARGET: Record<string, { model: string; adapterId: string }> = {
  monkeyocrv2: { model: 'MonkeyOCRv2', adapterId: DEFAULT_MODEL_ID },
  'paddleocr-vl': { model: 'PaddleOCR-VL-1.8', adapterId: 'paddleocr-vl' },
  mineru: { model: 'mineru2.5', adapterId: 'mineru2.5' },
  'unlimited-ocr': { model: 'Unlimited-OCR', adapterId: 'unlimited-ocr' },
  'dots-ocr': { model: 'dots-mocr', adapterId: 'dots-ocr' },
  'glm-ocr': { model: 'glm-ocr', adapterId: 'glm-ocr' },
  'deepseek-ocr': { model: 'deepseek-ocr-2', adapterId: 'deepseek-ocr' },
  'qwen3-vl': { model: 'qwen3-vl-8b', adapterId: 'qwen3-vl-8b' },
  teleocr: { model: 'StarDoc-AI/TeleOCR', adapterId: 'teleocr' },
}

/**
 * Inverse of `MODAL_TEMPLATE_TARGET`: from the choice made in the model library (adapter) to the
 * Modal template that serves it.
 */
export const TEMPLATE_BY_ADAPTER: Record<string, string> = Object.fromEntries(
  Object.entries(MODAL_TEMPLATE_TARGET).map(([template, target]) => [target.adapterId, template]),
)

/**
 * Static list: it mirrors `modal_manager.TEMPLATES` on the backend, it does not depend on the
 * first status round trip to appear in the UI.
 */
export const MODAL_TEMPLATES = [
  { id: 'monkeyocrv2', label: 'MonkeyOCRv2-Parsing' },
  { id: 'paddleocr-vl', label: 'PaddleOCR-VL-1.8' },
  { id: 'mineru', label: 'MinerU2.5' },
  { id: 'unlimited-ocr', label: 'Unlimited-OCR' },
  { id: 'dots-ocr', label: 'dots.mocr' },
  { id: 'glm-ocr', label: 'GLM-OCR' },
  { id: 'deepseek-ocr', label: 'DeepSeek-OCR-2' },
  { id: 'qwen3-vl', label: 'Qwen3-VL-8B' },
  { id: 'teleocr', label: 'TeleOCR' },
]
