/** Tipi condivisi tra frontend e API backend. */

// --- Autenticazione & utenti (self-hosted) -----------------------------------

export interface User {
  id: number
  username: string
  email: string | null
  role: 'admin' | 'editor' | 'viewer'
  active: boolean
  must_change_password: boolean
  created_at: string
  last_login_at: string | null
}

/** Esito della creazione di un utente: con invito contiene il link (una volta sola). */
export interface UserCreated extends User {
  invite_url: string | null
}

export interface InviteStatus {
  valid: boolean
  username: string | null
  email: string | null
  expires_at: string | null
}

export interface AuthStatus {
  auth_enabled: boolean
  needs_setup: boolean
  allow_registration: boolean
  instance_name: string
  user: User | null
  /** True only when an administrator configured and enabled a provider. */
  oidc_enabled: boolean
  oidc_button_label: string
}

export interface InstanceSettings {
  instance_name: string
  allow_registration: boolean
  default_new_user_role: 'editor' | 'viewer'
  oidc_enabled: boolean
  oidc_issuer: string
  oidc_client_id: string
  oidc_scopes: string
  oidc_allowed_domains: string[]
  oidc_button_label: string
  /** The secret itself never arrives: only whether one is stored. */
  oidc_client_secret_set: boolean
}

export interface ComputeProfile {
  id: number
  name: string
  provider: 'local' | 'ssh' | 'vast' | 'runpod' | 'modal' | 'custom' | 'llamaindex'
  purpose: 'inference' | 'training' | 'both'
  model_adapter_id: string
  model_revision: string | null
  served_model_name: string
  endpoint: string
  credential_ref: string | null
  runtime_recipe_id: string | null
  generation_profile_id: string | null
  image_profile_id: string | null
  hardware_profile: Record<string, unknown>
  active: boolean
  has_credential: boolean
  last_health_check: string | null
  last_health_ok: boolean | null
  last_health_error: string | null
  created_at: string
  updated_at: string
}

export interface HealthResponse {
  status: string
  app: string
  version: string
}

/** GET /api/system/update — administrators only. `null` = not known. */
export interface UpdateStatus {
  enabled: boolean
  current: string
  latest: string | null
  update_available: boolean | null
  url: string | null
  published_at: string | null
  guide_url: string
  checked_at: string | null
  error: string | null
}

export interface SystemInfo {
  app: string
  version: string
  data_dir: string | null
  db_path: string | null
  schema_version: string | null
  python: string
  platform: string
  capabilities?: {
    dashboard?: boolean
    cpu_ocr?: boolean
    local_cuda?: boolean
    remote_gpu?: boolean
    cuda_note?: string | null
    /** Cosa può fare questa macchina in locale: piattaforma, memoria e quali
     *  runtime di serving sono ospitabili. È la fonte della verità per il
     *  verdetto locale di ogni modello. */
    local_compute?: LocalCompute
  }
}

export interface LocalRuntimeSupport {
  supported: boolean
  reason: string | null
  /** Solo per vLLM su Windows: il percorso supportato è WSL2. */
  wsl?: boolean
}

export interface LocalCompute {
  platform: string
  os_version: string
  arch: string
  apple_silicon: boolean
  memory_gb: number | null
  cuda: { available: boolean; devices: GpuInfo[] }
  runtimes: Record<string, LocalRuntimeSupport>
  usable_runtimes: string[]
}

// --- Progetti & pagine (M1) --------------------------------------------------

export interface ProjectAccess {
  role: 'owner' | 'editor' | 'viewer'
  source: 'local' | 'admin' | 'owner' | 'member'
  can_edit: boolean
  can_manage: boolean
}

export interface Project {
  id: number
  name: string
  owner_id: number | null
  root_dir: string
  archive_dir: string | null
  settings_json: Record<string, unknown>
  pages_count: number
  created_at: string
  owner_name?: string | null
  members_count?: number
  access?: ProjectAccess | null
}

export interface ProjectMember {
  user_id: number
  username: string
  email: string | null
  role: 'owner' | 'editor' | 'viewer'
  active: boolean
}

export interface WorkflowStatus {
  project_id: number
  counts: Record<string, number>
  total_pages: number
  approved_pages: number
  progress: number
  has_finished_training: boolean
  next_page: {
    id: number
    rel_path: string
    status: string
    issue_date: string | null
    issue_no: string | null
    page_no: string | null
    blocks: number
  } | null
}

export interface PageItem {
  id: number
  project_id: number
  rel_path: string
  /** Not in the project list (`GET /projects/{id}/pages`), which leaves it out. */
  abs_path?: string
  source_kind: 'image' | 'pdf'
  pdf_page: number | null
  width: number
  height: number
  issue_date: string | null
  issue_no: string | null
  page_no: string | null
  page_type: string | null
  status: string
  annotation_revision?: number
  created_at: string
  /** Blocchi sulla pagina e, fra questi, bozze generate e non ancora
   *  confermate. `status` dice solo cosa ne ha fatto una persona: una pagina
   *  riconosciuta e mai rivista resta `new`, ma ha bozze da verificare. */
  blocks?: number
  drafts?: number
  work?: PageWork | null
  /** `null` is the declared state "no collection" (docs/COLLECTIONS.md). */
  collection_id?: number | null
}

export interface CollectionCounts {
  pages: number
  with_drafts: number
  by_status: Record<string, number>
}

export interface CollectionItem extends CollectionCounts {
  id: number
  name: string
  /** The page shown for the collection; `null` is the declared state "no cover". */
  cover_page_id: number | null
  created_at: string
  updated_at: string
}

/** Which pages a dataset, a training run or an evaluation used (docs/COLLECTIONS.md). */
export interface CollectionScope {
  kind: 'project' | 'collections'
  /** Names as they were when the dataset was built. */
  collections: { id: number; name: string }[]
  include_unassigned: boolean
  pages?: number
}

/** `GET /projects/:id/collections`: the collections, the pages without one, the total. */
export interface CollectionsOverview {
  collections: CollectionItem[]
  unassigned: CollectionCounts & { key: 'none' }
  total: CollectionCounts
}

export type TransformEngine = 'deskew' | 'monkeyocr' | 'perspective' | 'mesh'

export interface TransformMetadata {
  version: number
  level: string
  engine: string
  requested_engine?: string
  actual_engine?: string
  size: [number, number]
  angle?: number
  warnings?: string[]
  error?: string | null
  diagnostics?: Record<string, unknown>
  created_at?: string
  accepted?: boolean
}

export interface TransformState {
  page_id: number
  active: TransformMetadata | null
  candidate: TransformMetadata | null
  original_preview_url: string
  active_preview_url: string | null
  candidate_preview_url: string | null
  engines?: Partial<Record<TransformEngine, { available: boolean; reason?: string }>>
  generated?: TransformMetadata
  accepted?: boolean
  rejected?: boolean
}

export interface ScanReport {
  found_files: number
  registered: number
  duplicates: number
  unsupported: number
  missing?: number
  errors: string[]
  /** Files skipped because their content is already a page of the project. */
  already_present?: string[]
  /** Browser only: files of batches that still failed after every retry. */
  failed?: string[]
}

/** `POST /projects/{id}/import-upload/check`: which files of a folder the project already has. */
export interface UploadCheck {
  present: string[]
  missing: string[]
  present_indexes: number[]
}

export const PAGE_TYPES = [
  'front',
  'editorial',
  'shipping',
  'casualties',
  'adverts',
  'misc',
] as const

export const PAGE_STATUSES = [
  'new',
  'annotated',
  'qa',
  'exported',
  'review',
  'approved',
] as const

// --- Annotazioni (M2) --------------------------------------------------------

export interface BlockOut {
  project_id?: number | null
  id: number
  page_id: number
  label: string
  kind: 'rect' | 'polygon'
  points: number[][]
  content: string
  order_idx: number | null
  confirmed: boolean
  prefill_source: string | null
  updated_at: string
  /** Presente solo nella risposta a una PATCH: la revisione della pagina dopo
   *  la modifica, da riallineare nello stato di annotazione. */
  annotation_revision?: number
}

/** Risposta del salvataggio bulk: tutti i blocchi della pagina, la revisione
 *  raggiunta e — allineati al payload — gli id assegnati ai suoi item. */
export interface BlockListOut {
  items: BlockOut[]
  annotation_revision?: number
  assigned_ids?: number[]
}

export interface BlockBulkWrite {
  expected_revision?: number
  /** Blocchi cancellati davvero: il server non lo deduce dall'assenza, perché
   *  il canvas non porta tutte le bozze del prefill. */
  deleted_ids?: number[]
  items: Array<{
    id?: number
    label: string
    kind: 'rect' | 'polygon'
    points: number[][]
    content: string
    order_idx: number | null
    confirmed?: boolean
  }>
}

export interface LabelDef {
  name: string
  color: string
  short: string
  prompt_kind: 'text' | 'table' | 'formula' | 'picture' | 'structure'
  prompt: string
  /** `public` = il modello base la conosce già; `custom` = token da insegnare. */
  origin: 'public' | 'custom'
  /** Classe dello schema di default: presente sempre, non rimovibile. */
  builtin: boolean
  /** Sinonimi nativi accettati (il bridge fra i vocabolari dei modelli). */
  aliases: string[]
  /** Adapter che la emettono nativamente. Vuoto = nessun modello base. */
  known_models: string[]
}

/** Payload di scrittura: solo le custom del progetto (i default non si toccano). */
export interface LabelInput {
  name: string
  color: string
  short: string
  prompt_kind: LabelDef['prompt_kind']
  prompt: string
  aliases: string[]
}

export interface LabelSchema {
  labels: LabelDef[]
}

// --- Tabelle (M3) ------------------------------------------------------------

export interface TableCell {
  r: number
  c: number
  rowspan: number
  colspan: number
  text: string
  /** Chi ha scritto il testo: `manual` dopo una modifica umana, altrimenti il prefill. */
  source?: 'manual' | 'ocr' | 'model'
  /** Falso finché un annotatore non conferma il testo proposto dal prefill. */
  verified?: boolean
  verification_source?: 'page_approval' | null
}

export interface TableGrid {
  rows: number
  cols: number
  cells: TableCell[]
  phantom_cols: number[]
  /** Righe header dichiarate manualmente; zero significa nessuna. */
  header_rows?: number
  vlines?: number[]
  hlines?: number[]
  /** Confini verticali piegati, persistiti riga per riga quando rilevati. */
  row_columns?: number[][]
  row_columns_proven?: boolean[][]
  /** Somme confrontate con la scansione e dichiarate refusi della stampa
   *  (chiave `TableCheck.key`): non contano più come errori. */
  misprints?: string[]
  /** What the structure guard (backend `domain/table_guard.py`) changed in the
   *  model's draft. Provenance: kept on save, never edited here. */
  structure_repairs?: TableStructureRepair[]
}

export interface TableStructureRepair {
  rule: 'column_merged' | 'empty_cell_moved' | 'glued_value_split'
  row?: number | null
  col?: number | null
  reason?: string | null
  header?: string[]
  rows?: number[]
  before?: string[]
  after?: string[]
}

export interface TableGridOut {
  grid: TableGrid | null
}

/** Intestazione logica riutilizzabile: coordinate relative alla selezione. */
export interface KnownHeaderCell {
  r: number
  c: number
  rowspan: number
  colspan: number
  text: string
}

export interface HeaderTemplate {
  rows: number
  cols: number
  cells: KnownHeaderCell[]
}

export interface KnownTableHeader extends HeaderTemplate {
  id: string
  name: string
  created_at: string
  updated_at: string
}

export interface KnownTableHeadersOut {
  items: KnownTableHeader[]
}

/** Una somma della tabella rifatta sui valori letti (backend `table_checks`). */
export interface TableCheck {
  /** `row`: la somma corre lungo una riga; `col`: lungo una colonna. */
  kind: 'row' | 'col'
  cells: [number, number][]
  total: [number, number]
  ok: boolean
  /** Identità per valori: cambia se uno dei suoi numeri viene modificato. */
  key?: string
  /** Falsa ma confermata come refuso della stampa. */
  misprint?: boolean
}

/** Per pagina: somme riconosciute nelle sue tabelle e quante non tornano. */
export type PageSums = Record<number, { checks: number; failed: number; rows: number; cols: number }>

export interface TableChecksOut {
  checks: TableCheck[]
  passed: number
  failed: number
  misprints?: number
  /** Le celle da guardare per prime: stanno in una somma che non torna. */
  suspects: [number, number][]
}

export interface TableSaveOut {
  grid: TableGrid
  otsl: string
  /** Revisione della pagina dopo il salvataggio: va riallineata nello stato di
   *  annotazione, altrimenti il prossimo autosave del canvas vede un 409. */
  annotation_revision?: number
}

export interface PrefillEngines {
  ocr: { available: boolean; engine: string | null }
  model: {
    available: boolean
    url: string
    model: string
    adapter_id?: string
    /** L'endpoint attivo è remoto (gateway/cloud) o la macchina locale. */
    is_cloud?: boolean
    /** Cosa sa fare DAVVERO l'adapter attivo (sondato lato backend, non
     *  dichiarativo): un modello può servire senza supportare entrambe le
     *  modalità (es. MinerU2.5 fa due-stadi ma non end2end). */
    supports_two_stage?: boolean
    supports_end2end?: boolean
    /** Il percorso che il prefill offre oggi: inferenza nativa
     *  (prompt di default del modello, immagine non riscalata). */
    supports_native?: boolean
  }
  /** Quale usare di default: il modello quando è servito. */
  recommended: 'ocr' | 'model' | null
}

/** Risposta del ri-riconoscimento di una singola cella (non persiste nulla). */
export interface TableCellRecognizeOut {
  text: string
  score: number
  engine: string
}

export interface TableDetectRequest {
  min_support?: number
  suppress_leaders?: boolean
  /** none = solo struttura · ocr = per cella · model = struttura e testo dal modello */
  fill?: 'none' | 'ocr' | 'model'
  min_score?: number
  rows_per_band?: number
}

export interface TableDetectOut {
  grid: TableGrid
  /** Su quante righe è attestato ciascun confine verticale (len = cols + 1). */
  column_support: number[]
  /**
   * Condizioni misurate che limitano la proposta: codici stabili, tradotti a
   * video. Facoltativo perché un backend avviato prima di questo campo non lo
   * manda affatto, e l'editor non deve rompersi per una risposta più vecchia.
   */
  warnings?: string[]
  diagnostics: {
    pitch_px?: number
    row_bands?: number
    glyph_height_px?: number
    glyphs?: number
    otsu?: number
    shear?: number
    skew_deg?: number
    /** Confini interni riga per riga, 0–1: dove il taglio passa davvero. */
    row_columns?: number[][]
    /** Per ciascun confine di ciascuna riga, se un varco è stato provato. */
    row_columns_proven?: boolean[][]
    /** Quanti tagli sono rimasti sul prior perché nessun varco li provava. */
    row_columns_unproven?: number
    leader_dots_suppressed?: number
    gutters?: number[]
    content_x?: [number, number]
  }
  ocr: {
    engine?: string
    cells?: number
    filled?: number
    blank?: number
    below_threshold?: number
    uncertain?: number
    snapped?: boolean
    mean_score?: number
  } | null
}

// --- Convenzioni --------------------------------------------------------------

export interface ConventionItem {
  id: string
  label: string
  checked: boolean
}

export interface ConventionsOut {
  conventions: ConventionItem[]
}

export interface TableGuardOut {
  enabled: boolean
  source: 'project' | 'profile'
  profile_id: string
  profile_default: boolean
  declares_columns: boolean
}

export interface TableHintOut {
  hint: string
  active_model?: string | null
  accepts_hint: boolean
}

// --- Dataset (M4) --------------------------------------------------------------

export interface DatasetReport {
  project_id: number
  built_at: string
  collection_scope?: CollectionScope
  split: { ratio: number; seed: number; strategy?: string }
  adapter_id?: string
  pages: { total: number; with_blocks: number; train: number; val: number }
  counts: Record<string, { train: number; val: number }>
  crops_generated: number
  warnings: string[]
  files: Array<{ path: string; size: number; lines: number }>
  sample_lines: Record<string, string[]>
  dataset_dir: string
}

export interface DatasetStatus {
  built: boolean
  report: DatasetReport | null
}

// --- Training (M5) --------------------------------------------------------------

export interface GpuInfo {
  index: string
  name: string
  memory_total: number
  memory_used: number
  utilization: number
  temp: number
}

export interface TrainingMetric {
  eval_loss?: number
  epoch?: number
  total_steps?: number
  remaining_time?: string
  t?: number
  loss?: number
  lr?: number
  step?: number
}

export interface RunSummary {
  train_loss?: number
  eval_loss?: number
  eval_token_acc?: number
  train_runtime_s?: number
  duration_s?: number
  peak_gib?: number
  last_loss?: number
  steps?: number
  total_steps?: number
}

export interface CheckpointInfo {
  path: string
  relative_path: string
  name: string
  bytes: number
  train_type: string
  merged_path: string | null
  merged_relative_path: string | null
  merged_bytes: number
  needs_merge: boolean
  /** A PP-DocLayoutV3 export: used as it is, with the vendor evaluation before and after. */
  layout?: boolean
  eval_base?: { metrics?: Record<string, number> } | null
  eval_trained?: { metrics?: Record<string, number> } | null
}

export interface PreparePlan {
  run_id: string
  adapter_id: string
  toolchain: string
  train_type: string
  checkpoint: CheckpointInfo
  needs_merge: boolean
  mode: 'remote' | 'local' | 'register'
  ready: boolean
  blockers: string[]
  remote: boolean
  local_toolchain: { toolchain: string; available: boolean; command: string; hint: string }
  base_model: string
  remote_cleaned: boolean
}

export interface PrepareJob {
  state?: 'running' | 'finished' | 'failed' | string
  mode?: string
  phase?: string
  started_at?: string
  ended_at?: string
  error?: string | null
  model_id?: string | null
  model_name?: string | null
  progress?: {
    phase?: string
    done?: number
    total?: number
    percent?: number | null
    bytes_per_s?: number
  } | null
}

export interface PrepareStatus {
  run_id: string
  plan: PreparePlan
  job: PrepareJob
  log_tail: string
  model: { id: string; display_name?: string } | null
}

/** Gold-set evaluation of a run's checkpoint on the training GPU (`services/gold_eval.py`). */
export interface GoldEvalAggregate {
  tables: number
  pages: number
  cell_exact: number | null
  exact_cells: number
  reference_cells: number
  cer: number | null
  header_structure_ok: number
  structure_ok: number
  missing_rows: number
  extra_rows: number
  mean_teds: number | null
  failures: Record<string, number>
  failed: number
  seconds: number
}

export interface GoldEvalTable {
  id: string
  page_id: number
  block_id: number
  failure?: string
  seconds?: number | null
  generated_tokens?: number | null
  metrics: { cell_exact: number | null; cer: number | null; missing_rows: number; extra_rows: number; header_structure_ok: boolean; reference_cells: number; exact_cells: number }
}

export interface GoldEvalRecord {
  state: 'running' | 'finished' | 'failed'
  phase?: string
  completed?: number
  total?: number
  max_minutes?: number
  started_at?: string
  ended_at?: string
  error?: string | null
  complete?: boolean
  aggregate?: GoldEvalAggregate
  pages?: GoldEvalTable[]
  environment?: { image: string; image_digest: string; torch?: string; transformers?: string; gpu?: string; driver?: string | null }
  protocol?: { prompt: string; max_new_tokens: number; decoding: string }
}

/** What the one-click job decided at launch. */
export interface GoldEvalPlan {
  state: 'planned' | 'skipped' | 'not_applicable'
  reason?: 'disabled' | 'not_declared' | 'no_gold_tables'
  max_minutes?: number
  pages?: number
  tables?: number
}

export interface TrainingRun {
  gold_eval?: GoldEvalRecord
  data_view_manifest?: { counts?: Record<string, {train: number; val: number}> }
  activity?: { stage: string; started_at: number; updated_at: number; files_done: number; files_total: number; bytes_done: number; bytes_total: number }

  comparison_job?: {
    family?: string
    sample_number?: number
    sample_state?: string
    sample_started_at?: string
    target_total?: number
    updated_at?: string
    phase_started_at?: string
    download?: {name: string; done: number; total: number}
    instance_id?: number | null
    started_at?: string
    ended_at?: string
    state: string
    phase: string
    target?: string
    completed?: number
    total?: number
    hourly_rate?: number
    gpu?: string
    cleanup_confirmed?: boolean
    log_tail?: string
    transfer?: { done: number; total: number }
    error?: string
  }
  resumed_from?: string
  remote_cleaned_at?: string | null
  run_id: string
  state: string
  started_at?: string
  ended_at?: string
  exit_code?: number
  config?: Record<string, unknown>
  adapter_id?: string
  summary?: RunSummary
  checkpoint?: CheckpointInfo | null
  prepare_job?: PrepareJob
  evaluation?: {
    comparison_report?: string
    comparison?: {
      verdict: string
      counts: Record<string, number>
      output_changes?: { total: number; changed: number }
      training_context?: { pages: number; samples: number; optimizer_steps?: number | null }
      deltas: Record<string, { baseline: number; fine_tuned: number; delta: number; result: string; better: string }>
      limitations: string[]
    }
    error?: string | null
    pages_evaluated?: number
    evaluated_at?: string | null
    aggregates?: {
      layout?: { precision?: number | null; recall?: number | null; matched?: number; n_gt?: number; n_pred?: number }
      text?: { mean_cer?: number | null; mean_wer?: number | null; n?: number }
      tables?: { structure_ok_pct?: number | null; mean_cell_cer?: number | null; n?: number }
    }
  } | null
}

export interface TrainingRunItem {
  run_id: string
  state: string
  started_at?: string | null
  ended_at?: string | null
  exit_code?: number | null
  adapter_id?: string | null
  toolchain?: string | null
  train_type?: string
  summary?: RunSummary
  remote_cleaned_at?: string | null
  collection_scope?: CollectionScope
  gold_eval?: Pick<GoldEvalRecord, 'state' | 'complete' | 'aggregate' | 'error' | 'ended_at'> | null
}

export interface TrainingStatus {
  active: boolean
  run: TrainingRun | null
  log_tail: string
  metrics: TrainingMetric[]
  gpu: GpuInfo[]
}

export interface DatasetStaleness {
  built_at: string
  snapshot_id: string | null
  snapshot_pages: number
  eligible_pages: number
  changed_pages: number
  latest_change: string | null
}

export interface TrainingPreflight {
  ready: boolean
  errors: string[]
  warnings: string[]
  dataset: {
    dir: string
    counts: Record<string, number>
    snapshot_id?: string | null
    /** Set when eligible pages were approved or edited after the snapshot. */
    stale?: DatasetStaleness | null
  }
  executor?: string
  remote?: boolean
  training_repo: string | null
  python: string
  gpus: GpuInfo[]
}

export interface TrainConfigBody {
  executor?: 'local' | 'ssh' | 'vast' | 'runpod'
  ssh_host?: string
  ssh_user?: string
  ssh_port?: number
  ssh_key_path?: string
  ssh_root?: string
  ssh_train_repo?: string
  ssh_python?: string
  resume_run_id?: string
  model?: string
  model_path?: string
  adapter_id?: string
  train_type?: 'lora' | 'full'
  lora_rank?: number
  lora_alpha?: number
  freeze_vit?: boolean
  epochs?: number
  learning_rate?: number
  batch_size?: number
  grad_accum?: number
  max_length?: number
  max_pixels?: number
  gpus?: string
  nproc?: number
  eval_steps?: number
  output_dir?: string
  model_cache?: string
  use_hf?: boolean
  auto_prepare?: boolean
}

/**
 * La ricetta ufficiale di un modello (`/system/train-recipes`).
 *
 * Il form non conosce nessun modello per nome: nomi, tipi di training
 * ammessi e default arrivano da qui. Un modello senza `script_ready` non è
 * avviabile, e la UI lo dice invece di lasciare il pulsante acceso.
 */
export interface TrainRecipeInfo {
  adapter_id: string
  display_name: string
  hf_repo: string
  toolchain: string
  train_types: Array<'lora' | 'full'>
  data_view: string
  families: string[]
  official_doc: string
  maturity: 'verified' | 'experimental' | 'planned' | 'inference-only'
  note: string
  defaults: Partial<TrainConfigBody>
  type_defaults: Record<string, Partial<TrainConfigBody>>
  flags: Record<string, unknown>
  prompts: Record<string, string> | null
  trainable: boolean
  script_ready: boolean
  merge_supported: boolean
  official_notes: string[]
  verified_on: string
  environment?: Record<string, string>
}

// --- Valutazione (M6) ------------------------------------------------------------

export interface LabelLayoutMetrics {
  n_gt: number
  n_pred: number
  matched: number
  precision: number
  recall: number
  f1: number
}

export interface LayoutMetrics {
  n_gt: number
  n_pred: number
  matched: number
  precision: number
  recall: number
  // Assenti nei report salvati prima dell'F1.
  f1?: number
  per_label?: Record<string, LabelLayoutMetrics>
  mean_iou_of_matched: number | null
}

export interface OrderMetrics {
  mean_levenshtein_norm: number
  exact_pct: number | null
}

export interface EvalPage {
  page_id: number
  rel_path: string
  pdf_page?: number | null
  error?: string
  layout: {
    n_gt: number
    n_pred: number
    matched: number
    precision: number
    recall: number
    mean_iou: number
  }
  order: { levenshtein_norm: number; exact: boolean; n: number }
  gt_items: Array<{ bbox: number[]; label: string; content?: string }>
  pred_items: Array<{ bbox: number[]; label: string }>
  text?: Array<{ label: string; cer: number; wer: number; gt: string; hyp: string }>
  tables?: Array<{ structure_ok: boolean; cell_cer: number }>
  actions?: string[]
}

export interface EvalReport {
  project_id: number
  evaluated_at: string
  collection_scope?: CollectionScope
  config: {
    server_url: string
    model: string
    provider?: string | null
    with_text: boolean
    split: { ratio: number; seed: number }
  }
  pages_evaluated: number
  val_pages: number
  /** `all_approved` finché nessun training è finito, poi `val`. */
  scope?: 'val' | 'all_approved'
  aggregates: {
    layout: LayoutMetrics
    /** Stessa misura a IoU ≥ 0.75. */
    layout_strict?: LayoutMetrics
    order: OrderMetrics
    text: { n: number; mean_cer: number | null; mean_wer: number | null }
    tables: { n: number; structure_ok_pct: number | null; mean_cell_cer: number | null; mean_teds?: number | null }
  }
  pages: EvalPage[]
  warnings: string[]
  eval_dir: string
  comparison?: {
    layout_recall_delta: number
    layout_precision_delta: number
    text_cer_delta: number
    order_delta: number
  }
}

export interface BenchmarkTarget {
  adapter_id: string
  url?: string
  model?: string
  provider?: string
}

export interface BenchmarkEntry {
  adapter_id: string
  model: string
  url: string
  reachable: boolean
  failed?: boolean
  error?: string | null
  pages_evaluated: number
  seconds: number
  aggregates: EvalReport['aggregates']
}

export interface BenchmarkReport {
  project_id: number
  gold_pages: number
  scope: string
  config: { with_text: boolean; limit: number; use_cache: boolean }
  leaderboard: BenchmarkEntry[]
  targets?: BenchmarkEntry[]
  bench_dir?: string
  available?: boolean
}

export interface BenchStatus {
  state: 'idle' | 'running' | 'done' | 'error'
  index?: number
  total?: number
  current_adapter?: string
  page_index?: number
  page_total?: number
  /** Risultati già completati durante la run (la tabella si popola man mano). */
  results?: BenchmarkEntry[]
  error?: string
  report_dir?: string | null
  gold_pages?: number | null
  started_at?: string
  updated_at?: string
}

export interface PlaygroundResult {
  ok: boolean
  server: string | null
  model: string
  provider?: string | null
  width: number
  height: number
  items: Array<{ bbox_norm: number[]; bbox_px: number[]; label: string; content: string }>
}

export interface InferenceConfig {
  enabled?: boolean
  configured?: boolean
  url: string
  model: string
  adapter_id?: string
  provider?: string | null
  resource_id?: string | null
  has_api_key?: boolean
  extra_headers?: Record<string, string>
  timeout?: number
  max_pixels?: number | null
  is_cloud?: boolean
  available?: boolean
  latency_ms?: number | null
  models_available?: string[]
  error?: string | null
}

export interface InferenceTestResult {
  ok: boolean
  url: string
  model: string
  models_available: string[]
  latency_ms?: number | null
  is_cloud?: boolean
  error?: string | null
}

// --- Sessioni persistenti di riconoscimento ---------------------------------

export type RecognitionRunState =
  | 'queued'
  | 'running'
  | 'finished'
  | 'finished_with_errors'
  | 'failed'
  | 'cancelled'

export type RecognitionItemState =
  | 'queued'
  | 'running'
  | 'finished'
  | 'failed'
  | 'cancelled'

export interface RecognitionRunItem {
  id: number
  run_id: number
  page_id: number
  rel_path: string
  pdf_page?: number | null
  page_status: string
  collection_id?: number | null
  state: RecognitionItemState
  detected: number
  inserted: number
  blocks: number
  drafts: number
  /** Output grezzo del modello: arriva solo per la pagina chiesta con
   *  `?result_page=` (e negli export), altrimenti `null`. */
  result: {
    summary?: Record<string, unknown>
    blocks?: Array<Record<string, unknown>>
  } | null
  error: string | null
  started_at: string | null
  ended_at: string | null
}

export interface RecognitionRun {
  id: number
  project_id: number
  state: RecognitionRunState
  engine: 'model' | 'ocr'
  mode: 'merge' | 'replace_drafts' | 'replace_all'
  model_mode: string
  model_name: string | null
  adapter_id: string | null
  provider: string
  endpoint: string | null
  stop_policy: 'none' | 'disable_inference'
  total_pages: number
  completed_pages: number
  succeeded_pages: number
  failed_pages: number
  error: string | null
  created_at: string
  started_at: string | null
  heartbeat_at: string | null
  ended_at: string | null
  /** Paused by the user: the queue waits after the page in hand. */
  paused?: boolean
  items?: RecognitionRunItem[]
}

/** Ruoli della singola pagina, distinti dai permessi sul progetto. */
export interface PageWork {
  page_id: number
  assignee_id: number | null
  reviewer_id: number | null
  assignee_name: string | null
  reviewer_name: string | null
  state: 'annotation' | 'pending' | 'changes_requested' | 'approved'
  version: number
  note: string
  annotation_revision: number
  submitted_revision: number | null
  changed_since_submission: boolean
  can_assign: boolean
  can_submit: boolean
  can_review: boolean
  /** Approved page: its reviewer or a project manager may send it back for correction. */
  can_reopen: boolean
}

export interface AutoTrainingJob {
  failure_stage?: string
  phase_started_at?: string
  provider_status?: string
  provider_message?: string

  cost_unknown?: boolean
  last_observed_at?: string
  id: string
  project_id: number
  adapter_id: string
  profile: string
  state: 'queued' | 'renting' | 'waiting_ssh' | 'provisioning' | 'starting' | 'running' | 'finished' | 'failed' | 'cancelled'
  phase: string
  message: string
  error: string | null
  log: string
  offer: { id?: number; machine_id?: number; gpu_name?: string; dph_total?: number; cuda_max_good?: number } | null
  instance_id: number | null
  host: string | null
  port: number | null
  run_id: string | null
  instance_destroyed: boolean
  /** Only Vast.ai datacenter (Secure Cloud) hosts were searched for this job. */
  datacenter_only?: boolean
  /** Only hosts Vast.ai marks verified were searched for this job. */
  verified_only?: boolean
  /** Hosts whose container never started: deleted, replaced, and skipped for 24 h. */
  failed_hosts?: { machine_id: number | null; offer_id: number | null; instance_id: number; reason: string; at: string }[]
  gold_eval?: GoldEvalPlan
  created_at: string
  updated_at: string
}
