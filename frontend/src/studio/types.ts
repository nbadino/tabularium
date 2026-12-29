/** Types for the annotation studio (display/preview space). */
import type { Pt } from '../lib/coords'
import type { BlockComment, BlockTag, TableGrid } from '../lib/types'

export type Tool = 'select' | 'rect' | 'polygon' | 'split' | 'pan'

export type SplitAxis = 'horizontal' | 'vertical'

export interface UpdateBlockOptions {
  /** History coalescing key for merging rapid geometry bursts into a single undo step. */
  coalesceKey?: string
}

export interface DisplayBlock {
  /** id client (uuid) */
  id: string
  serverId: number | null
  label: string
  kind: 'rect' | 'polygon'
  /** punti in coordinate display (spazio preview) */
  points: Pt[]
  content: string
  orderIdx: number | null
  confirmed: boolean
  /** origine prefill (es. 'rapidocr') se blocco generato automaticamente */
  prefill?: string | null
  tags?: BlockTag[]
  comments?: BlockComment[]
}

export interface ViewState {
  x: number
  y: number
  k: number // scala zoom
}

/**
 * Result of the native prefill while it is reviewed in the panel: it lives in the database but
 * NOT on the canvas — nothing appears on the image until the user verifies it.
 */
export interface PrefillDraft {
  serverId: number
  label: string
  content: string
  confirmed: boolean
  /**
   * For Tables: the grid the backend recognised — it is shown as a formatted table in the panel,
   * not as a box on the image.
   */
  grid?: TableGrid | null
  /** Points in page pixels: the model comparison uses them to understand which area it reads. */
  points?: number[][]
  /** Origin of the draft (`model:<model>:<mode>`, `ocr:…`): the badge names the model. */
  source?: string | null
  tags?: BlockTag[]
  comments?: BlockComment[]
}

export interface LivePrefillOutput {
  phase: string
  text: string
}

export interface SaveStatus {
  state: 'idle' | 'saving' | 'saved' | 'error' | 'conflict'
  message?: string
}
