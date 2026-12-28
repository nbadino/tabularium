# Value layer

Verified facts for the derived value layer alongside verbatim table transcriptions.

## Principle

The transcription stored in `tables.grid_json` is never modified. Beside a ruled column `<Col>`,
Tabularium derives `<Col>_value` and `<Col>_rule`, keeping exact `fractions.Fraction` arithmetic
throughout evaluation and converting to decimal strings (CSV/preview) or `float64` (Parquet/Excel)
only at output time. Any cell that no active rule understands produces `value=None` and
`rule="unread"` (R5). Nothing is guessed.

When a table series has no rules configured for any of its columns, its preview JSON, CSV, XLSX,
Parquet, and deposit outputs remain unchanged from the raw transcription layout.

## Single owner (R4)

`backend/app/domain/values.py` owns the pure parsing, conversion, evaluation, type suggestion, and
unread summary logic, including the canonical `is_nil`, `number`, `IN_LBS`, `UNIT_NAMES`, and
`unit_factor` helpers. `backend/app/services/table_checks.py` imports and re-exports them so
arithmetic table checks and value derivation share one implementation.

## Column rules and persistence

- **Rules**: stored per project and column name under `projects.settings_json["value_rules"]`
  (managed via `services/value_layer.py`). When all rules are cleared, the `value_rules` key is
  removed.
- Fields of each rule (`schemas.py::ColumnValueRule`):
  - `type`: `"text" | "number" | "money" | "quantity" | "date"`
  - `nil_meaning`: `"zero" | "missing" | null` — **no default**: when `null`, printed blanks,
    dashes, dots, and `nil` markers stay `unread` (except empty `""` cells in `text` columns,
    which stay `""` with `rule="text"`).
  - `thousands_sep`: `"comma"` (default, accepting only valid Anglo or Indian grouping or no commas;
    malformed comma strings such as `"12,5"` or `"1,20"` stay `unread`), `"dot"` (dot thousands,
    comma decimal), or `"auto"` (cautious inference; ambiguous `"1.200"` stays `unread`).
  - `ditto`: `bool` (default `false`). When enabled, copies the value of the nearest preceding row
    in the same printed table (`block_id`) for `do.`, `do`, `ditto`, `"`, `„`, `,,`, `„ „`, `id.`,
    and `idem`. A ditto pointing at an `unread` cell or the first row of a table stays `unread`.
  - `ditto_across_continuations`: `bool` (default `false`). Allows ditto resolution to carry across
    into an untitled continuation table.
  - `unit`: target unit for `money` (`gbp`/`£`, `s`, `d`) or `quantity` (`lb`, `qr`, `cwt`, `ton`).
    Quantity strings containing units require an explicit target unit; otherwise they stay `unread`.
  - `date_year_source`: `"none"` (default) or `"issue_date"`. When a date omits the year and
    `issue_date` is set, the row's `pages.issue_date` supplies the year and records
    `rule="date: issue_date"`.
  - `calendar`: `"gregorian"`.
- **Manual overrides**: stored in `cell_values(block_id, r, c, value, text_at_decision, user_id,
  decided_at)` (schema v39, `ON DELETE CASCADE` on `blocks(id)`). Owned by
  `backend/app/adapters/cell_values.py`.
  - Physical coordinates `(r, c)` map through `domain/table_series.py::data_rows_with_coords`,
    accounting for `phantom_cols` and `rowspan` origins. `summarize_unread` deduplicates by
    `(block_id, r, c)` so a cell spanning multiple rows is counted once.
  - Manual overrides targeting a `number`, `money`, or `quantity` column must parse as an exact
    numeric `Fraction` (accepting plain numbers, fractions, `£ s. d.`, and configured quantity
    units); otherwise `PUT .../cell-values` returns `422 value_manual_not_numeric` so CSV, XLSX,
    and Parquet stay consistent.
  - `text_at_decision` is normalized with collapsed whitespace (`" ".join(text.split())`) across
    `set_manual_value`, `reconcile_block`, and `evaluate_rows` so whitespace-only differences never
    trigger false staleness.
  - Saving a table via `PUT /api/blocks/{block_id}/table` calls `cell_values.reconcile_block` in
    the same transaction and deletes any manual value whose `text_at_decision` no longer matches
    the cell text or lies out of bounds.
  - At evaluation time, a manual value whose `text_at_decision` does not match the current cell
    text is ignored and flagged with `stale_manual=true`.

## API endpoints

All routes live in `backend/app/api/value_layer.py`, enforce `ResourceRead`/`ResourceWrite`, and
return 404 for foreign projects or blocks belonging to another project (R12):

- `GET /api/projects/{project_id}/table-series/{series_id}/value-rules`
- `PUT /api/projects/{project_id}/table-series/{series_id}/value-rules`
- `PUT /api/projects/{project_id}/blocks/{block_id}/cell-values`
- `DELETE /api/projects/{project_id}/blocks/{block_id}/cell-values?r=<r>&c=<c>`

`GET /api/projects/{project_id}/table-series/{series_id}/export` accepts `include_rules`
(default `true`) for Excel exports (`include_rules=false` keeps `<Col>_value` and omits
`<Col>_rule`). CSV, Parquet, and deposit packages always include both `<Col>_value` and
`<Col>_rule` when rules are active.

## Exports and deposit

- **Inline column order**: `<Col>`, `<Col>_value`, `<Col>_rule`.
- **CSV**: exact decimal strings for terminating `Fraction` values, empty string for `None`.
- **Excel (`.xlsx`)**: numeric values written as floats so spreadsheet formulas work; source
  columns stay forced text (`data_type = "s"`).
- **Parquet**: `pa.float64()` for `number`, `money`, and `quantity` `_value` columns (`null` for
  missing/unread); `pa.string()` for `date`/`text` `_value` and all `_rule` columns.
- **Deposit package (`services/deposit.py`)**: `datapackage.json` records `valueRule` metadata on
  each ruled source column and its `<Col>_value` field alongside `type` and `unit`; `README.md`
  documents the derived columns when any deposited series has active rules.

## UI

`frontend/src/app/ValueRulesPanel.tsx` renders as a collapsible section on `TableSeriesPage.tsx`
(`defaultOpen={false}`, fetching lazily only when expanded). Column type suggestions are displayed
with an explicit **Apply** button and are never auto-applied. Unread cells are grouped most
frequent first with links to Studio and inline manual override inputs for editors.
