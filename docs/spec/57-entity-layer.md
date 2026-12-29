# Entity layer

Verified facts for project-scoped canonical entities and explicit mention linking alongside
verbatim table transcriptions.

## Principle

The transcription stored in `tables.grid_json` is never modified. Beside a column `<Col>`
configured in `projects.settings_json["entity_columns"]`, Tabularium appends `<Col>_entity` and
`<Col>_entity_id`. Exact and fuzzy candidate matching only suggest links; **no mention is ever
auto-confirmed**. Unconfirmed, rejected, or dangling (deleted-entity) mentions emit `None`
(Parquet/Excel) or `""` (CSV/preview) (R5).

When a table series has no columns configured in `entity_columns`, its preview JSON, CSV, XLSX,
Parquet, and deposit outputs remain unchanged from the baseline layout.

## Single owner (R4)

`backend/app/domain/entities.py` owns the pure normalization (`normalize_mention`), external
identifier formatting (`entity_ref`), candidate ranking (`suggest_candidates`), rowspan-deduplicated
mention grouping (`summarize_mentions`), and explicit resolution (`resolve_cell_entity`).

- `ENTITY_KINDS`: `place`, `person`, `vessel`, `organization`, `commodity`, `other`.
- `AUTHORITIES`: `wikidata`, `geonames`, `viaf`, `custom`.
- `normalize_mention`: NFKD accent folding, combining-mark removal, whitespace collapsing,
  leading/trailing Unicode punctuation trimming, and casefolding.
- `entity_ref`: `<authority>:<external_id>` when `external_id` is set (defaulting `authority` to
  `custom` when omitted), otherwise `entity:<id>`.
- `suggest_candidates`: exact normalized canonical-name match scores `1.0`; otherwise
  `rapidfuzz.fuzz.ratio` (and `WRatio` when both strings have length >= 3) scaled to `0.0–1.0`
  with threshold `>= 0.82`, filtered by `kind` when provided, sorted descending by score.
- `summarize_mentions`: groups non-empty mentions per configured entity column, deduplicating
  `(block_id, r, c)` across `rowspan` rows, sorted most frequent first. Each entry carries one of
  four statuses: `confirmed` (explicit link pointing to an existing entity), `rejected` (explicit
  rejection), `suggested` (no active decision, >= 1 candidate), or `unresolved` (no active decision,
  no candidate).

## Persistence (schema v42)

- **Column mapping**: `projects.settings_json["entity_columns"]` maps `{column_name: kind}`.
  Clearing all columns removes the `entity_columns` key.
- **`project_entities`** (`id`, `project_id`, `kind`, `canonical_name`, `external_id`, `authority`,
  `notes`, `created_by`, `created_at`), `ON DELETE CASCADE` on `projects(id)`, indexed by
  `idx_project_entities_project`.
- **`entity_mentions`** (`id`, `project_id`, `column_name`, `mention_norm`, `mention_raw`,
  `entity_id`, `status`, `decided_by`, `decided_at`), `UNIQUE(project_id, column_name,
  mention_norm)`, `ON DELETE CASCADE` on `projects(id)`, `ON DELETE SET NULL` on
  `project_entities(id)`, indexed by `idx_entity_mentions_project`.
  - When a linked entity is deleted, SQLite sets `entity_mentions.entity_id` to `NULL`; both
    `summarize_mentions` and `resolve_cell_entity` treat a `confirmed` link with `NULL` or missing
    `entity_id` as unresolved so deleted entities never emit stale names or IDs.
- Owned by `backend/app/adapters/entities.py` and `backend/app/services/entities.py`.

## API endpoints

All routes live in `backend/app/api/entities.py`, enforce `ResourceRead`/`ResourceWrite`, and
return `404` for foreign projects or entities (R12):

- `GET /api/projects/{project_id}/entities`
- `POST /api/projects/{project_id}/entities`
- `PATCH /api/projects/{project_id}/entities/{entity_id}`
- `DELETE /api/projects/{project_id}/entities/{entity_id}`
- `GET /api/projects/{project_id}/table-series/{series_id}/entities`
- `PUT /api/projects/{project_id}/table-series/{series_id}/entities/columns`
- `PUT /api/projects/{project_id}/table-series/{series_id}/entities/confirm` (`action`:
  `confirm` | `reject` | `clear`)

## Exports and deposit

- **Inline column order**: `<Col>`, (if ruled: `<Col>_value`, `<Col>_rule`), `<Col>_entity`,
  `<Col>_entity_id`.
- **CSV / preview**: confirmed canonical name and `entity_ref`; empty string `""` otherwise.
- **Excel (`.xlsx`)**: confirmed strings as forced text (`data_type = "s"`); `None` otherwise.
- **Parquet**: both `<Col>_entity` and `<Col>_entity_id` are `pa.string()` (`null` when
  unconfirmed).
- **Deposit package (`services/deposit.py`)**:
  - `datapackage.json` adds `entityKind` on each configured source column and its
    `<Col>_entity` / `<Col>_entity_id` fields.
  - When at least one confirmed entity link resolves in the deposited tables, `entities.csv`
    (`entity_id`, `kind`, `canonical_name`, `authority`, `external_id`, `notes`) is written,
    registered in `datapackage.json`, and checksummed in `SHA256SUMS`.
  - `README.md` documents the entity columns and states explicitly whether `entities.csv` is
    included or omitted because no mentions were confirmed.

## UI

`frontend/src/app/EntityLayerPanel.tsx` renders as a collapsible section on `TableSeriesPage.tsx`
(`defaultOpen={false}`, lazy-loading only when expanded). Editors can map columns to entity kinds,
add or delete project entities (with inline delete confirmation, R9), confirm a top suggestion in
one click, pick any entity from a dropdown, create and confirm inline, reject, or clear decisions.
