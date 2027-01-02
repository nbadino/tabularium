/** Types shared between the frontend and the backend API. */

// --- Authentication & users (self-hosted) ------------------------------------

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

/** Outcome of creating a user: with an invitation it contains the link (only once). */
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
  oidc_groups_claim: string
  oidc_group_role_map: Record<string, 'admin' | 'editor' | 'viewer'>
  oidc_sync_roles_on_login: boolean
  /** The secret itself never arrives: only whether one is stored. */
  oidc_client_secret_set: boolean
}

export interface OidcTestResult {
  ok: boolean
  issuer: string
  authorization_endpoint: string | null
  token_endpoint: string | null
  userinfo_endpoint: string | null
  pkce_s256_supported: boolean | null
  scopes_supported: string[]
  warnings: string[]
  error_code: string | null
  detail: string | null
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
    /**
     * What this machine can do locally: platform, memory and which serving runtimes can be
     * hosted. It is the source of truth for every model's local verdict.
     */
    local_compute?: LocalCompute
  }
}

export interface LocalRuntimeSupport {
  supported: boolean
  reason: string | null
  /** Only for vLLM on Windows: the supported path is WSL2. */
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

// --- Projects & pages (M1) ---------------------------------------------------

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
  approved_pages?: number
  /** Read by a model or touched by a person, not approved yet. */
  to_check_pages?: number
  cover_page_id?: number | null
  last_activity_at?: string | null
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
  /**
   * Blocks on the page and, among these, drafts generated and not confirmed yet. `status` says
   * only what a person did with it: a page recognised and never reviewed stays `new`, but has
   * drafts to verify.
   */
  blocks?: number
  drafts?: number
  work?: PageWork | null
  /** `null` is the declared state "no collection" (docs/COLLECTIONS.md). */
  collection_id?: number | null
  /** Persistent 1-based manual page order within the project. */
  sort_order?: number | null
  /** IDs of project-scoped color tags assigned to this page. */
  tag_ids?: number[]
}

export type PageTagColor =
  'slate' | 'ochre' | 'stone' | 'amber' | 'crimson' | 'sage' | 'teal' | 'plum'

export interface PageTagItem {
  id: number
  project_id: number
  name: string
  color: PageTagColor
  pages: number
  created_at: string
  updated_at: string
}

export interface PageTagListResponse {
  items: PageTagItem[]
}

export interface PageTagBulkResponse {
  pages: number
  added: number
  removed: number
}

export interface PageOrderItem {
  id: number
  sort_order: number
}

export interface PageReorderResponse {
  items: PageOrderItem[]
  updated: number
}

export type BatchTransformOperation = 'rotate' | 'deskew' | 'reset'
export type BatchTransformAngle = 90 | 180 | 270

export interface BatchTransformFailure {
  page_id: number
  error: string
}

export interface BatchTransformStartResponse {
  job_id: string
  status: 'running'
  total: number
}

export interface BatchTransformJob {
  id: string
  project_id: number
  status: 'running' | 'done' | 'cancelled' | 'failed'
  operation: BatchTransformOperation
  angle: BatchTransformAngle | null
  current: number
  total: number
  transformed_ids: number[]
  skipped_ids: number[]
  noop_ids: number[]
  failed: BatchTransformFailure[]
  cancelled?: boolean
  error?: string | null
}

export interface TrashedPageItem {
  id: number
  project_id: number
  rel_path: string
  source_kind: 'image' | 'pdf'
  pdf_page: number | null
  width: number
  height: number
  status: string
  blocks: number
  deleted_at: string
  deleted_by: number | null
  deleted_by_name: string | null
  days_remaining: number
}

export interface TrashedProjectItem {
  id: number
  name: string
  created_at: string
  owner_id: number | null
  owner_name: string | null
  deleted_at: string
  deleted_by: number | null
  deleted_by_name: string | null
  pages_count: number
  days_remaining: number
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

export type RotateAngle = 90 | 180 | 270

export interface TransformCandidatePayload {
  engine: TransformEngine
  perspective_points?: [number, number][]
  mesh_grid?: [number, number][][]
}

export interface TransformMetadata {
  version: number
  level: string
  engine: string
  requested_engine?: string
  actual_engine?: string
  size: [number, number]
  original_size?: [number, number]
  angle?: number
  cumulative_angle?: number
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
  width?: number
  height?: number
}

export interface RotatePageResponse extends TransformState {
  rotated: boolean
  angle: RotateAngle
  width: number
  height: number
}

export interface ResetTransformResponse {
  page_id: number
  deskewed: boolean
  reset: boolean
  width?: number
  height?: number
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

/** The statuses a person can set by hand (`MANUAL_PAGE_STATUSES` in `api/pages.py`). */
export const MANUAL_PAGE_STATUSES = ['new', 'annotated', 'review'] as const

// --- Annotazioni (M2) --------------------------------------------------------

export type BlockTagType = 'unclear' | 'abbreviation' | 'gap' | 'strikethrough' | 'superscript'

export interface BlockTag {
  id: number
  block_id: number
  tag_type: BlockTagType
  start_offset: number
  end_offset: number
  attrs: Record<string, string | number | boolean | null | undefined>
  author: string
  created_at: string
  annotation_revision?: number
}

export interface BlockComment {
  id: number
  block_id: number
  author: string
  body: string
  resolved: boolean
  created_at: string
  resolved_at?: string | null
  annotation_revision?: number
}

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
  tags?: BlockTag[]
  comments?: BlockComment[]
  /**
   * Present only in the response to a PATCH: the page's revision after the change, to realign in
   * the annotation state.
   */
  annotation_revision?: number
}

/**
 * Response of the bulk save: all the page's blocks, the revision reached and — aligned with the
 * payload — the ids assigned to its items.
 */
export interface BlockListOut {
  items: BlockOut[]
  annotation_revision?: number
  assigned_ids?: number[]
}

export type PageRevisionTrigger =
  | 'autosave'
  | 'delete_block'
  | 'clear'
  | 'submit'
  | 'review'
  | 'approve'
  | 'restore'
  | 'bulk_replace'

export interface PageRevisionSummary {
  block_count: number
  changed_blocks: number
  added_blocks: number
  removed_blocks: number
  table_count: number
  restored_from_id?: number | null
  restored_from_revision?: number | null
  decision?: string | null
}

export interface PageRevisionItem {
  id: number
  page_id: number
  revision: number
  actor_id: number | null
  actor_name: string
  trigger: PageRevisionTrigger | string
  summary: PageRevisionSummary
  created_at: string
}

export interface PageRevisionListOut {
  page_id: number
  current_revision: number
  items: PageRevisionItem[]
}

export interface PageRevisionSnapshotBlock {
  id: number | null
  label: string
  kind: string
  points: number[][]
  content: string
  order_idx: number | null
  prefill_source: string | null
  confirmed: boolean
  edited?: boolean
  grid?: TableGrid | null
  tags?: Array<Record<string, unknown>>
  comments?: Array<Record<string, unknown>>
}

export interface PageRevisionSnapshot {
  blocks: PageRevisionSnapshotBlock[]
}

export interface PageRevisionDetailOut extends PageRevisionItem {
  snapshot: PageRevisionSnapshot
}

export interface PageRevisionRestoreOut {
  page_id: number
  annotation_revision: number
  restored_from_id: number
  restored_from_revision: number
  revision: PageRevisionItem
  items: BlockOut[]
}

export interface BlockBulkWrite {
  expected_revision?: number
  /**
   * Blocks really deleted: the server does not deduce it from their absence, because the canvas
   * does not carry all the prefill's drafts.
   */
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
  /** `public` = the base model already knows it; `custom` = a token to teach. */
  origin: 'public' | 'custom'
  /** Class of the default schema: always present, not removable. */
  builtin: boolean
  /** Accepted native synonyms (the bridge between the models' vocabularies). */
  aliases: string[]
  /** Adapters that emit it natively. Empty = no base model. */
  known_models: string[]
}

/** Write payload: only the project's custom ones (the defaults are not touched). */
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

// --- Tables (M3) -------------------------------------------------------------

export interface TableCell {
  r: number
  c: number
  rowspan: number
  colspan: number
  text: string
  /** Who wrote the text: `manual` after a human edit, otherwise the prefill. */
  source?: 'manual' | 'ocr' | 'model'
  /** False until an annotator confirms the text proposed by the prefill. */
  verified?: boolean
  verification_source?: 'page_approval' | null
}

export interface TableGrid {
  rows: number
  cols: number
  cells: TableCell[]
  phantom_cols: number[]
  /** Header rows declared manually; zero means none. */
  header_rows?: number
  vlines?: number[]
  hlines?: number[]
  /** Bent vertical boundaries, persisted row by row when detected. */
  row_columns?: number[][]
  row_columns_proven?: boolean[][]
  /**
   * Sums compared with the scan and declared misprints (key `TableCheck.key`): they no longer
   * count as errors.
   */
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

/** Reusable logical header: coordinates relative to the selection. */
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

/** A sum of the table redone on the values read (backend `table_checks`). */
export interface TableCheck {
  /** `row`: the sum runs along a row; `col`: along a column. */
  kind: 'row' | 'col'
  cells: [number, number][]
  total: [number, number]
  ok: boolean
  /** Identity by values: it changes when one of its numbers is modified. */
  key?: string
  /** False but confirmed as a misprint. */
  misprint?: boolean
}

/** A page left to review and what there is to look at on it (`services/review_queue.py`). */
export interface ReviewQueueItem {
  page_id: number
  rel_path: string
  pdf_page: number | null
  page_no: string | null
  status: string
  drafts: number
  doubts: number
  sums_failed: number
  digits: number
  text: number
  missing: number
  sums_checked: number
  compared: boolean
  /** False: no comparison and no sums, so zero doubts says nothing about the page. */
  checked: boolean
  collection_id?: number | null
  assignee_id?: number | null
  assignee_name?: string | null
  reviewer_id?: number | null
  reviewer_name?: string | null
  work_state?: 'annotation' | 'pending' | 'changes_requested' | 'approved'
  work_version?: number
  risk_score?: number
  risk_tier?: RiskTier
}

export interface ReviewQueueOut {
  items: ReviewQueueItem[]
  unread: number
  done: number
  /** Pages whose comparison is not computed yet: ask again until it is zero. */
  comparing: number
}

export interface SearchPassage {
  /** Row of the table, from 0; null in running text. */
  row: number | null
  segments: { text: string; hit: boolean }[]
  /** Rectangle [x1, y1, x2, y2] in page pixels. */
  box: [number, number, number, number] | null
}

export interface SearchItem {
  block_id: number
  page_id: number
  label: string
  confirmed: boolean
  draft: boolean
  rel_path: string
  pdf_page: number | null
  page_no: string | null
  status: string
  width: number
  height: number
  passages: SearchPassage[]
  passage_count: number
}

export interface SearchOut {
  items: SearchItem[]
  blocks: number
  pages: number
}

export interface SearchReplaceIn {
  find: string
  replace: string
  case_sensitive?: boolean
  whole_word?: boolean
  collection_id?: number | 'none' | null
  status?: 'all' | 'draft' | 'confirmed'
  include_tables?: boolean
  dry_run: boolean
  block_ids?: number[]
  expected_revisions?: Record<number, number>
}

export interface SearchReplaceSegment {
  text: string
  hit: boolean
  replacement: string | null
}

export interface SearchReplacePassage {
  row: number | null
  segments: SearchReplaceSegment[]
  box: [number, number, number, number] | null
}

export interface SearchReplaceItem {
  block_id: number
  page_id: number
  annotation_revision: number
  label: string
  confirmed: boolean
  draft: boolean
  is_table: boolean
  rel_path: string
  pdf_page: number | null
  page_no: string | null
  status: string
  width: number
  height: number
  replacement_count: number
  passages: SearchReplacePassage[]
  passage_count: number
}

export interface SearchReplaceOut {
  dry_run: boolean
  blocks: number
  pages: number
  replacements: number
  truncated: boolean
  items: SearchReplaceItem[]
}

export interface TableSeries {
  id: string
  columns: string[]
  titled: boolean
  tables: number
  pages: number
  rows: number
  verified_tables: number
  continuations: number
  continuation_rows: number
}

export type ValueRuleType = 'text' | 'number' | 'money' | 'quantity' | 'date'
export type NilMeaning = 'zero' | 'missing'
export type ThousandsSep = 'comma' | 'dot' | 'auto'
export type DateYearSource = 'issue_date' | 'none'

export interface ColumnValueRule {
  type: ValueRuleType
  nil_meaning: NilMeaning | null
  thousands_sep: ThousandsSep
  ditto: boolean
  ditto_across_continuations: boolean
  unit: string | null
  date_year_source: DateYearSource
  calendar: 'gregorian'
}

export interface UnreadCellSample {
  block_id: number
  page_id: number | null
  r: number
  c: number
  table_row: number
  column: string
  stale_manual: boolean
}

export interface UnreadCellGroup {
  text: string
  count: number
  columns: string[]
  samples: UnreadCellSample[]
}

export interface SeriesValueRules {
  series_id: string
  columns: string[]
  rules: Record<string, ColumnValueRule>
  suggestions: Record<string, ValueRuleType>
  unread: UnreadCellGroup[]
  unread_total: number
}

export interface ManualCellValue {
  block_id: number
  r: number
  c: number
  value: string
  text_at_decision: string
  user_id: number | null
  decided_at: string
}

export type EntityKind = 'place' | 'person' | 'vessel' | 'organization' | 'commodity' | 'other'
export type EntityAuthority = 'wikidata' | 'geonames' | 'viaf' | 'custom'
export type EntityMentionStatus = 'confirmed' | 'rejected' | 'suggested' | 'unresolved'

export interface ProjectEntity {
  id: number
  project_id: number
  kind: EntityKind
  canonical_name: string
  external_id: string | null
  authority: EntityAuthority | null
  notes: string | null
  entity_ref: string
  created_by: number | null
  created_at: string
}

export interface EntityCandidate {
  entity_id: number
  canonical_name: string
  kind: EntityKind
  entity_ref: string
  score: number
  exact: boolean
}

export interface EntityMentionSummary {
  column_name: string
  kind: EntityKind
  mention_norm: string
  mention_raw: string
  count: number
  status: EntityMentionStatus
  entity_id: number | null
  canonical_name: string | null
  entity_ref: string | null
  candidates: EntityCandidate[]
}

export interface SeriesEntities {
  series_id: string
  columns: string[]
  entity_columns: Record<string, EntityKind>
  entities: ProjectEntity[]
  mentions: EntityMentionSummary[]
  confirmed_count: number
  pending_count: number
}

export interface TableSeriesPreview {
  columns: string[]
  rows: {
    page_id: number
    block_id: number
    rel_path: string
    pdf_page: number | null
    page_no: string | null
    table_row: number
    verified: boolean
    cells: string[]
    values?: string[]
    rules?: string[]
    entities?: string[]
    entity_ids?: string[]
  }[]
  value_columns?: string[]
  value_rules?: Record<string, ColumnValueRule>
  entity_columns?: Record<string, EntityKind>
}

export interface TableSeriesListResponse {
  items: TableSeries[]
  preview?: TableSeriesPreview | null
}

/** Per page: sums recognised in its tables and how many do not add up. */
export type PageSums = Record<
  number,
  { checks: number; failed: number; rows: number; cols: number }
>

export interface TableChecksOut {
  checks: TableCheck[]
  passed: number
  failed: number
  misprints?: number
  /** The cells to look at first: they are in a sum that does not add up. */
  suspects: [number, number][]
}

export interface TableSaveOut {
  grid: TableGrid
  otsl: string
  /**
   * The page's revision after the save: it must be realigned in the annotation state, otherwise
   * the canvas's next autosave sees a 409.
   */
  annotation_revision?: number
}

export interface PrefillEngines {
  ocr: { available: boolean; engine: string | null }
  model: {
    available: boolean
    url: string
    model: string
    adapter_id?: string
    /** The active endpoint is remote (gateway/cloud) or the local machine. */
    is_cloud?: boolean
    /**
     * What the active adapter can REALLY do (probed on the backend side, not declarative): a
     * model can serve without supporting both modes (e.g. MinerU2.5 does two-stage but not
     * end2end).
     */
    supports_two_stage?: boolean
    supports_end2end?: boolean
    /**
     * The path the prefill offers today: native inference (the model's default prompt, image not
     * rescaled).
     */
    supports_native?: boolean
  }
  /** Which to use by default: the model when it is served. */
  recommended: 'ocr' | 'model' | null
}

export interface TableDetectRequest {
  min_support?: number
  suppress_leaders?: boolean
  /** none = structure only · ocr = per cell · model = structure and text from the model */
  fill?: 'none' | 'ocr' | 'model'
  min_score?: number
  rows_per_band?: number
}

export interface TableDetectOut {
  grid: TableGrid
  /** On how many rows each vertical boundary is attested (len = cols + 1). */
  column_support: number[]
  /**
   * Measured conditions that limit the proposal: stable codes, translated on screen. Optional
   * because a backend started before this field does not send it at all, and the editor must not
   * break on an older response.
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
    /** Inner boundaries row by row, 0–1: where the cut really passes. */
    row_columns?: number[][]
    /** For each boundary of each row, whether a gap was proven. */
    row_columns_proven?: boolean[][]
    /** How many cuts stayed on the prior because no gap proved them. */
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

export interface VirtualKeyboardKey {
  id: string
  value: string
  label?: string | null
  description?: string | null
  shortcut?: string | null
}

export type VirtualKeyboardDirection = 'ltr' | 'rtl'

export interface VirtualKeyboardGroup {
  id: string
  name: string
  dir?: VirtualKeyboardDirection | null
  keys: VirtualKeyboardKey[]
}

export interface VirtualKeyboardLayout {
  version: number
  groups: VirtualKeyboardGroup[]
}

export interface VirtualKeyboardOut extends VirtualKeyboardLayout {
  is_default: boolean
  updated_at?: string | null
}

// --- Dataset (M4) --------------------------------------------------------------

export interface DatasetReport {
  project_id: number
  built_at: string
  collection_scope?: CollectionScope
  split: {
    mode?: 'auto' | 'manual'
    ratio: number
    seed: number
    strategy?: string
    validation_scope?: CollectionScope | null
  }
  adapter_id?: string
  pages: {
    total: number
    with_blocks: number
    train: number
    val: number
    train_ids?: number[]
    val_ids?: number[]
  }
  counts: Record<string, { train: number; val: number }>
  crops_generated: number
  warnings: string[]
  files: Array<{ path: string; size: number; lines: number }>
  sample_lines: Record<string, string[]>
  dataset_dir: string
  exclude_unclear_gap?: boolean
  text_exclusions?: Array<{
    page_id: number
    block_id: number
    reason: string
    tag_types: string[]
  }>
}

export interface DatasetStatus {
  built: boolean
  /** Pages were approved or edited after the build. */
  stale?: boolean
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
  metrics: {
    cell_exact: number | null
    cer: number | null
    missing_rows: number
    extra_rows: number
    header_structure_ok: boolean
    reference_cells: number
    exact_cells: number
  }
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
  environment?: {
    image: string
    image_digest: string
    torch?: string
    transformers?: string
    gpu?: string
    driver?: string | null
  }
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
  data_view_manifest?: { counts?: Record<string, { train: number; val: number }> }
  activity?: {
    stage: string
    started_at: number
    updated_at: number
    files_done: number
    files_total: number
    bytes_done: number
    bytes_total: number
  }

  comparison_job?: {
    family?: string
    sample_number?: number
    sample_state?: string
    sample_started_at?: string
    target_total?: number
    updated_at?: string
    phase_started_at?: string
    download?: { name: string; done: number; total: number }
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
  recoverable?: boolean
  run_id: string
  state: string
  started_at?: string
  ended_at?: string
  exit_code?: number
  error?: string | null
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
      deltas: Record<
        string,
        { baseline: number; fine_tuned: number; delta: number; result: string; better: string }
      >
      limitations: string[]
    }
    error?: string | null
    pages_evaluated?: number
    evaluated_at?: string | null
    aggregates?: {
      layout?: {
        precision?: number | null
        recall?: number | null
        matched?: number
        n_gt?: number
        n_pred?: number
      }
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
  auto_job?: AutoTrainingJob | null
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
 * A model's official recipe (`/system/train-recipes`).
 *
 * The form knows no model by name: names, allowed training types and defaults come from here. A
 * model without `script_ready` cannot be started, and the UI says so instead of leaving the
 * button lit.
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
  // Missing in the reports saved before the F1.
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
  /** `all_approved` until a training has finished, then `val`. */
  scope?: 'val' | 'all_approved'
  aggregates: {
    layout: LayoutMetrics
    /** The same measure at IoU ≥ 0.75. */
    layout_strict?: LayoutMetrics
    order: OrderMetrics
    text: { n: number; mean_cer: number | null; mean_wer: number | null }
    tables: {
      n: number
      structure_ok_pct: number | null
      mean_cell_cer: number | null
      mean_teds?: number | null
    }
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
  profile_id?: number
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
  pages?: EvalPage[]
  warnings?: string[]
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
  state: 'idle' | 'running' | 'cancelling' | 'done' | 'cancelled' | 'error'
  index?: number
  total?: number
  current_adapter?: string
  page_index?: number
  page_total?: number
  /** Results already completed during the run (the table fills up as it goes). */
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

// --- Persistent recognition sessions ----------------------------------------

export type RecognitionRunState =
  'queued' | 'running' | 'finished' | 'finished_with_errors' | 'failed' | 'cancelled'

export type RecognitionItemState = 'queued' | 'running' | 'finished' | 'failed' | 'cancelled'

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
  /**
   * Raw model output: it arrives only for the page asked for with `?result_page=` (and in
   * exports), otherwise `null`.
   */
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

/** Roles on the single page, distinct from the permissions on the project. */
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

export interface WorkMember {
  id: number
  username: string
}

export interface BulkWorkSkipped {
  page_id: number
  code: string
  reason: string
}

export interface BulkWorkReport {
  updated: number
  updated_ids: number[]
  unchanged: number
  skipped_count: number
  skipped: BulkWorkSkipped[]
  items: PageWork[]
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
  state:
    | 'queued'
    | 'renting'
    | 'waiting_ssh'
    | 'provisioning'
    | 'starting'
    | 'running'
    | 'finished'
    | 'failed'
    | 'cancelled'
  phase: string
  message: string
  error: string | null
  log: string
  offer: {
    id?: number
    machine_id?: number
    gpu_name?: string
    dph_total?: number
    cuda_max_good?: number
  } | null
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
  failed_hosts?: {
    machine_id: number | null
    offer_id: number | null
    instance_id: number
    reason: string
    at: string
  }[]
  gold_eval?: GoldEvalPlan
  created_at: string
  updated_at: string
}

// --- Quality audit --------------------------------------------------------------

export type QualityAuditStratify = 'none' | 'column' | 'decade'
export type QualityAuditVerdict = 'match' | 'dataset_wrong' | 'auditor_misread' | 'ambiguous'
export type QualityAuditSettlement = 'dataset_wrong' | 'auditor_misread' | 'ambiguous'

export interface QualityAuditPrecisionRow {
  size: number
  zero_errors_ci_95: [number, number]
  two_pct_errors: number
  two_pct_ci_95: [number, number]
}

export interface QualityAuditBreakdownRow {
  column?: string
  period?: string
  drawn: number
  checked: number
  wrong: number
  digits_wrong: number
  illegible: number
  ambiguous: number
  rate: number | null
  ci_95: [number, number] | null
  digits_rate: number | null
  digits_ci_95: [number, number] | null
}

export interface QualityAuditErrorCell {
  id: number
  stratum: string
  is_empty: boolean
  block_id: number
  page_id: number
  r: number
  c: number
  column_name: string
  issue_date: string | null
  text_at_draw: string
  reading: string
  digits_differ: boolean
}

export interface QualityAuditReport {
  performed: boolean
  closed: boolean
  reason: string | null
  rate: number | null
  ci_95: [number, number] | null
  digits_error_rate: number | null
  digits_ci_95: [number, number] | null
  total_drawn: number
  read_count: number
  disagreements_total: number | null
  disagreements_settled: number | null
  illegible_count: number
  illegible_share: number | null
  checked_nonempty: number
  wrong_nonempty: number
  digits_wrong_nonempty: number
  ambiguous_count: number
  empty_checked: number
  empty_missed: number
  empty_missed_rate: number | null
  by_column: QualityAuditBreakdownRow[]
  by_period: QualityAuditBreakdownRow[]
  errors: QualityAuditErrorCell[]
  headline: string | null
  unrecognized_rows_note: string
}

export interface QualityAuditCell {
  id: number
  audit_id: number
  stratum: string | null
  is_empty: boolean | null
  block_id: number
  page_id: number
  r: number
  c: number
  column_name: string
  issue_date: string | null
  text_at_draw: string | null
  reading: string | null
  illegible: boolean
  verdict: QualityAuditVerdict | null
  reader_id: number | null
  read_at: string | null
  is_read: boolean
  matches?: boolean | null
  digits_differ?: boolean | null
  disagreement?: boolean
}

export interface QualityAuditSummary {
  id: number
  project_id: number
  series_key: string
  columns: string[]
  scope: { verified_only: boolean; continuations: boolean; stratify: QualityAuditStratify }
  seed: number
  size: number
  population: number
  strata_counts: Record<string, { population: number; drawn: number; is_empty: boolean }>
  created_by: number | null
  created_at: string
  closed_at: string | null
  closed: boolean
  read_count: number
  total_drawn: number
  report: QualityAuditReport
}

export interface QualityAuditDetail
  extends Omit<QualityAuditSummary, 'read_count' | 'total_drawn'> {
  changed_since_draw: number
  stale: boolean
  self_annotated_pages: number
  unrecognized_rows_note: string
  cells: QualityAuditCell[]
}

export interface QualityAuditListResponse {
  items: QualityAuditSummary[]
  what_size_buys: QualityAuditPrecisionRow[]
}

export type RiskTier = 'certified_low' | 'medium' | 'high' | 'uncalibrated'

export interface RiskLttGridPoint {
  threshold: number
  n: number
  k: number
  empirical_risk: number | null
  upper_bound: number
  p_value: number
  rejected: boolean
}

export interface RiskLttResult {
  alpha: number
  delta: number
  certified: boolean
  threshold: number | null
  selected_n: number
  selected_k: number
  empirical_risk: number | null
  upper_bound: number | null
  p_value: number | null
  reason: string | null
  grid: RiskLttGridPoint[]
}

export interface RiskCalibration {
  id: number
  project_id: number
  audit_id: number | null
  alpha: number
  delta: number
  certified: boolean
  threshold: number | null
  calibration_cells: number
  low_risk_pages: number
  population_pages: number
  strata: Record<string, RiskLttResult>
  summary: {
    audit_id?: number
    series_key?: string
    alpha?: number
    delta?: number
    delta_per_stratum?: number | null
    active_strata_count?: number
    certified?: boolean
    all_strata_certified?: boolean
    threshold?: number | null
    calibration_cells?: number
    low_risk_pages?: number
    population_pages?: number
    overall?: RiskLttResult
    empty_stratum?: RiskLttResult | null
    reason?: string | null
    has_logprobs?: boolean
    citable_sentence?: string
  }
  created_by: number | null
  created_at: string
}

export interface RiskClosedAuditOption {
  id: number
  series_key: string
  closed_at: string | null
  size: number
  population: number
  scope: { verified_only?: boolean; continuations?: boolean; stratify?: string }
}

export interface RiskControlStatus {
  calibrated: boolean
  certified: boolean
  reason: string | null
  calibration: RiskCalibration | null
  closed_audits: RiskClosedAuditOption[]
  tier_counts: Record<RiskTier, number>
  population_pages: number
  low_risk_pages: number
  has_logprobs: boolean
  citable_sentence: string | null
}

export interface VisualSearchProviderInfo {
  provider: string
  model_name: string
  indexed_pages: number
  last_indexed_at: string | null
}

export interface VisualSearchStatus {
  total_pages: number
  unread_pages: number
  indexed_pages: number
  sidecar_configured: boolean
  sidecar_model: string | null
  providers: VisualSearchProviderInfo[]
}

export interface VisualSearchIndexResult {
  provider: string
  indexed: number
  skipped: number
  failed: number
  errors: string[]
}

export interface VisualSearchHeatmapBox {
  bbox: [number, number, number, number]
  score: number
}

export interface VisualSearchHit {
  page_id: number
  rel_path: string
  pdf_page: number | null
  page_no: string | null
  status: string
  is_unread: boolean
  score: number
  boxes: VisualSearchHeatmapBox[]
  lexical_rank: number | null
}

export interface VisualSearchQueryResponse {
  provider: string
  query_kind: 'similar_page' | 'text_to_image'
  sidecar_configured: boolean
  items: VisualSearchHit[]
}
