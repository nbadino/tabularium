# 6. Data model (SQLite)

> Extracted from `AGENTS.md` (October 2026). This is a record of verified
> facts, not a rule book: the rules are in `AGENTS.md`. If this file disagrees
> with the code or with a test, the code wins — fix this file in the same
> commit. Sections are loaded on demand; do not paste them into a prompt.

- `projects(id, name, root_dir, owner_id, created_at, settings_json, deleted_at, deleted_by)` — settings keys actually
  written by the code: `labels` (custom classes + colors + prompts), `conventions` (transcription
  rules), `table_hint`, `table_guard` (bool; absent = the domain profile's default),
  `known_table_headers`, `study_protocol` (+ `study_protocol_history`), `deposit` (title, authors,
  licence, version, keywords and column dictionary of the citable package; `schemas.py::DepositMetadata`),
  `value_rules` (per-column Value Layer parsing rules; see `55-value-layer.md`),
  `entity_columns` (per-column Entity Layer kind map `{column_name: kind}`; see `57-entity-layer.md`).
  Model choice, image caps and the split ratio are **not** stored here: they belong to the active
  compute profile / model settings, and the split ratio is a request parameter (see §7).
  `owner_id` = who created the project (see permissions below).
- `pages(id, project_id, rel_path, abs_path, width, height, issue_date, issue_no, page_no,
  page_type, status, meta_json, content_sha256, file_size, consensus_cleared_through, deleted_at, deleted_by, sort_order)`.
  `sort_order` (v38, nullable integer, indexed by `idx_pages_project_sort`) stores manual 1-based
  page order per project. It is `NULL` until the project is first reordered (file-name order
  applies); after that, new pages get `MAX(sort_order) + 1` on ingest. All page listings, search, consensus, and export queries sort by
  `COALESCE(sort_order, 2147483647), rel_path, pdf_page, id`.
  `deleted_at`/`deleted_by` (v33, on both `projects` and `pages`) implement a 14-day soft-delete
  recycle bin (`services/trash.py`): `idx_pages_unique` is a partial unique index
  (`WHERE deleted_at IS NULL`) so re-importing a trashed path does not collide while the original
  sits in Trash, and `idx_pages_trash` / `idx_projects_trash` index trashed rows. Uploaded files
  and thumbnails stay on disk until permanent purge or 14-day expiry; external `archive_dir` files
  are never unlinked.
  `content_sha256`/`file_size` (v27)
  describe the source file (the whole PDF for PDF pages): an upload, zip import or scan skips a
  file whose content is already an available page of the project and names it in the report's
  `already_present` (`services/content_identity.py`). Pages older than v27 are hashed by a
  background backfill at start-up (`TABULARIUM_CONTENT_HASH_BACKFILL=0` turns it off); until
  then a same-name, same-size page is hashed on the spot. Uploads keep their own file name as
  `rel_path`; only a second file of the same name in one request gets the `000000_` counter.
  `consensus_cleared_through` (v28, additive, backfilled from `recognition_runs` with
  `mode='replace_all'`): highest consensus `run_id` superseded by a full-page overwrite so Studio and
  the Table Editor ignore older comparisons while keeping explicit `?run_id=` history intact.
- `blocks(id, page_id, label, bbox_px_json [x1,y1,x2,y2 pixels], content, order_idx, kind
  ['text','table','formula','picture','custom'], prefill_source, confirmed, edited, updated_at)`.
  `edited` (v29) is set when a person changes a block or the text of its grid: an edited draft
  counts as human work, so "replace drafts" keeps it. `idx_blocks_page_drafts` (v36) covers
  `(page_id, confirmed, prefill_source)` so page-list block/draft aggregation stays scoped to
  matched page IDs without table-row lookups.
- `block_tags(id, block_id, tag_type, start_offset, end_offset, attrs_json, created_at)` (v32,
  `ON DELETE CASCADE` to `blocks(id)`): standoff character-offset annotations (`unclear`,
  `abbreviation`, `gap`, `strikethrough`, `superscript`) on `blocks.content`, keeping plain text
  markup-free. Offsets are rebased on text edits and pruned when the tagged span is deleted
  (`services/standoff.py`).
- `block_comments(id, block_id, author, body, resolved, created_at, updated_at)` (v32,
  `ON DELETE CASCADE` to `blocks(id)`): per-block editorial comment threads (`author='local'` when
  auth is off).
- `page_revisions(id, page_id, revision, actor_id, actor_name, trigger, summary_json,
  snapshot_json, created_at)` (v35, `ON DELETE CASCADE` to `pages(id)`): persistent per-page
  annotation snapshots storing all blocks, linked `tables.grid_json`, standoff tags, and comments.
  Rapid `autosave` writes by the same actor within `TABULARIUM_REVISION_COALESCE_SECONDS` (default
  60s) coalesce into the latest autosave row, and stored autosaves per page are capped at
  `TABULARIUM_REVISION_AUTOSAVE_LIMIT` (default 100); milestone snapshots (`delete_block`, `clear`,
  `submit`, `review`, `approve`, `restore`) are always stored distinctly and retained. Owned by
  `adapters/revisions.py` and `services/revisions.py`.
- `tables(id, block_id, grid_json, grid_hash)` — `grid_json`: `{rows: n, cols: m, cells:[{r,c,rowspan,colspan,
  text, source, verified}], vlines:[...], hlines:[...]}` (physical grid; spans are the merges;
  `source` = who wrote the cell text, `verified` = human confirmation — only cells with text;
  `structure_repairs` = what the structure guard changed in the model's draft, kept on save,
  see `20-requirements.md` "table structure guard"). `grid_hash` (v33, nullable, `<len>:<crc32>`):
  content fingerprint written alongside `grid_json` so `/sum-failures` and `/review-queue` verify
  `_SUMS_CACHE` hits without reading `grid_json` blobs, backfilled on first read for legacy rows.
- `cell_values(block_id, r, c, value, text_at_decision, user_id, decided_at)` (v40, primary key
  `(block_id, r, c)`, `ON DELETE CASCADE` to `blocks(id)`, indexed by `idx_cell_values_block`):
  stores manual Value Layer overrides tied to the cell text at decision time. An override whose
  text no longer matches the cell is ignored, never deleted (`adapters/cell_values.py`; see `55-value-layer.md`).
- `quality_audits(id, project_id, series_key, columns_json, scope_json, seed, size, population,
  strata_counts_json, created_by, created_at, closed_at)` and `quality_audit_cells(id, audit_id,
  stratum, block_id, page_id, r, c, column_name, issue_date, text_at_draw, reading, illegible,
  verdict, reader_id, read_at)` (v41): frozen random cell samples and blind readings
  (`adapters/audits.py`; see `56-quality-audit.md`). `block_id` and `page_id` intentionally have
  no foreign key cascade so deleting a table or page never destroys audit evidence.
  `quality_audits.risk_snapshot_json` (v44, nullable): `{pages: {page_id: {score, checked, revision}},
  strata: [...]}`, the risk of the open pages at the draw; `NULL` on audits drawn before v44
  (see `58-selective-risk-control.md`).
- `project_entities(id, project_id, kind, canonical_name, external_id, authority, notes,
  created_by, created_at)` and `entity_mentions(id, project_id, column_name, mention_norm,
  mention_raw, entity_id, status, decided_by, decided_at)` (v42, `UNIQUE(project_id, column_name,
  mention_norm)`, `ON DELETE SET NULL` on `project_entities(id)`): project-scoped canonical
  entities and explicit mention links (`adapters/entities.py`; see `57-entity-layer.md`).
- `consensus_outputs.confidence_json` (v43, nullable `TEXT`): optional per-model token logprobs
  summary JSON (`adapters/consensus.py`; see `58-selective-risk-control.md`).
- `risk_calibrations(id, project_id, audit_id, alpha, delta, certified, threshold,
  calibration_cells, low_risk_pages, population_pages, strata_json, summary_json, created_by,
  created_at)` (v43, `ON DELETE CASCADE` to `projects(id)`, `audit_id` `ON DELETE SET NULL` to
  `quality_audits(id)`, indexed by `idx_risk_calibrations_project`): persisted Learn-Then-Test
  calibration snapshots (`adapters/risk_control.py`; see `58-selective-risk-control.md`).
- `visual_index_pages(project_id, page_id, provider, model_name, grid_rows, grid_cols, dim,
  quant, vec_path, indexed_at)` (v43, primary key `(project_id, page_id, provider)`, `ON DELETE
  CASCADE` to `projects(id)` and `pages(id)`, indexed by `idx_visual_index_project`): stores
  metadata and project-relative `.npz` path for pre-OCR visual search patch embeddings
  (`adapters/visual_search.py`; see `59-pre-ocr-visual-search.md`).
- `collections(id, project_id, name, created_at, updated_at)` (migration 21): named groups of
  pages inside a project, name unique per project (case-insensitive). `pages.collection_id`
  (nullable, `ON DELETE SET NULL` as a safety net) puts a page in at most one collection;
  `NULL` is the declared state "no collection" (`none` in the API). Deleting a collection goes
  through the API, which requires `pages=unassign|delete` (see `docs/COLLECTIONS.md`).
  `collections.cover_page_id` (migration 22, nullable, `ON DELETE SET NULL`) is the page shown
  for the collection; it must belong to the collection and is cleared when that page moves out.
- `page_tags(id, project_id, name, color, created_at, updated_at)` and
  `page_tag_assignments(page_id, tag_id, created_at)` (v39, owned by `adapters/page_tags.py`):
  project-scoped color-coded page labels with case-insensitive unique names per project and
  many-to-many page assignments (`ON DELETE CASCADE` on both `pages(id)` and `page_tags(id)`).
  Kept separate from `block_tags` (v32), which stores inline text-span annotations on blocks.
- `page_work` (migration 19): per-page annotator, reviewer, state
  (`annotation`/`pending`/`changes_requested`/`approved`) and optimistic version. An `approved`
  page goes back to `changes_requested` (and `pages.status='review'`) through a review that
  requests changes, an edit after approval, or `POST /api/pages/{id}/work/reopen` (reviewer or
  project manager, note required; logged as `page.reopened` and as a failed `page_reviews` row).
- Coordinates **stored in source pixels**; normalization to 0–1000 **only at export** (§7).
- **Auth**:
  - `users(id, username UNIQUE, password_hash, email, role ['admin','editor','viewer'], active,
    created_at, last_login_at, must_change_password, invite_token_hash, invite_expires_at,
    email_confirmed)` — `email_confirmed` is 1 when an administrator or the SSO provider wrote the
    email, 0 when the owner typed it; SSO links a sign-in only to a confirmed email;
  - `sessions(id, user_id, token_hash, expires_at)` — random 32-byte token, stored **only as a
    hash**; cookie `tab_session` (HttpOnly, SameSite=Strict);
  - `project_members(project_id, user_id, role ['editor','viewer'])` — shared access;
    `projects.owner_id` is the other side (only the owner deletes);
  - instance settings (`instance_name`, `allow_registration`, `default_new_user_role`) are a JSON
    value in `meta` (`services/settings.py`).
- Other tables: `compute_profiles` (active model/provider, v10+; inactive rows are the saved
  models of a consensus run; `key_required` (v26) marks those that reach a paid API; a recognition run can
  read with one too: its `profile_id` is in the job's `command_json`, `adapters/runs.py::run_profile_id`,
  no migration; such a run never stops the active model and does not wait for its runs),
  `recognition_runs` / `recognition_run_items`, `consensus_runs` / `consensus_outputs` (v24: each model's blocks for a
  page, never written to `blocks`/`tables`), `consensus_decisions` (v25: what people settled in a
  comparison, shared by the project: run, page, area `cluster_id` or table `block_id`, `kind`
  ∈ resolved/reopened/use_model/removed/confirm_mine/group_confirm/add_table/adopt_page/revert/comment,
  `model_key`, `before_json`/`after_json`, `comment`, `user_id`, `created_at`; `about_id` is the
  decision a revert or a comment is about, `reverted_by` the revert that took it back; owned by
  `adapters/consensus.py`, rules in `services/consensus_decisions.py`), `user_model_keys` (v26: each
  user's own API key for a saved model, `(user_id, profile_id)` → vault Fernet `ciphertext`, cascades on
  either side; owned by `adapters/model_keys.py`, rules in `services/model_keys.py`: a run on a saved
  model uses the key of the user who starts or retries it, never another user's nor the machine's
  OpenCode key, and no route returns a key. Migration 26 moved each saved model's
  `vault:consensus_profile_*` key, still encrypted, to the admin who saved it (audit trail, else the
  first active admin); with no user at all it stays on the profile, read only in local mode), `jobs`, `page_reviews`, `custom_models`, `secrets` (vault),
  `audit_events`, `rate_limits`, `meta`.
- **API tokens** (v31, owned by `adapters/api_tokens.py`): `api_tokens(id, user_id, name, token_hash,
  scope, created_at, expires_at, last_used_at)`. Only the SHA-256 is stored; `scope` ∈ read/write;
  `expires_at` NULL = never expires, chosen by the user. Rules in `services/auth.py`: a token is read
  from the `Authorization` header only, acts as its owner without administrator powers, and is
  refused on `/api/auth/*` except `GET /api/auth/me`. Deleted with the account, and on a password
  reset by an administrator or the CLI.
- **Pages from a library**: `pages.meta_json.iiif` = `{manifest, canvas, image, label, rights,
  attribution}` (`services/iiif_import.py`). A canvas already in the project is not downloaded again.
- **Search index** (v30 / v37, derived, owned by `adapters/search.py`): `search_index` (FTS5, one row per
  block, rowid = block id, `words` = the folded words of its table or text, table rows separated by
  U+E000), `search_words` (its vocabulary, for the tolerance to reading errors), `search_trigram`
  (v37, FTS5 `tokenize='trigram'`, rowid = block id, `raw_text` = raw `blocks.content` for text blocks
  or raw cell texts joined with U+E000 for table blocks, with the Turkish `İ` and `ı` stored as `i`, used to prefilter project-wide find & replace
  for queries of 3+ characters), and `search_dirty`
  (the blocks to index). Triggers on `blocks` and `tables` fill `search_dirty` whoever writes;
  `refresh` indexes them before a search or replace. A migration that rebuilds `blocks` or `tables` must create
  the triggers again. Folding, query and passages: `domain/search_text.py`.
- **Migrations**: up to **baseline 6** they are additive by column presence
  (`db.py::_ensure_columns`); from then on every schema change is a **versioned, ordered**
  migration in `db.py::_MIGRATIONS` (version → DDL), applied once to databases that are behind,
  with the version recorded in `meta` **in the same transaction as its DDL**
  (`db.py::_run_migration`; a foreign-key PRAGMA is applied outside it) and a visible startup
  error if the chain is incomplete. Restoring a backup migrates it at once.
- **Upgrade guard** (`db.py::_guard_upgrade`, before `init_db` writes anything): a database whose
  `schema_version` is newer than `SCHEMA_VERSION` is refused with an error; one that is behind (or
  has no version) is first copied to `backups/tabularium-<time>-pre-migration-v<version>.db`.
  `tabularium restore-db` puts a backup back offline without migrating it (the rollback path);
  `tabularium backup` archives the data root plus `config.ENV_FILE` (`--runs` drops the
  `checkpoints/` of the other runs; paths outside the root are listed, not archived);
  `tabularium restore --replace` moves the root aside to `<root>.pre-restore-<time>`, extracts
  with tarfile's `data` filter, carries `*-runtime/`, `vendor/`, `cache/` over, swaps only the
  `TABULARIUM_VAULT_KEY` line of `config.ENV_FILE`, and runs `init_db`.
- **Data root relocation** (`db.py::_follow_data_root`): paths are stored absolute
  (`projects.root_dir`, `projects.archive_dir`, `pages.abs_path`, `pages.thumb_path`,
  `jobs.log_path`, `custom_models.source_path`, `pages.meta_json.extracted_path`). `meta.data_root` records the root the
  database last ran from; when it differs from `config.ROOT_DIR`, paths under the old root are
  rewritten after a `pre-relocation` backup. Paths outside the root (server folders) are left
  alone, and so are paths inside `jobs.command_json`.
  Current `SCHEMA_VERSION`: **43**. Upgrade tests in `tests/test_db_migrations.py`. The historical
  test suite runs with `TABULARIUM_AUTH=off`; `test_auth.py` turns it `on` with a fixture.

---
