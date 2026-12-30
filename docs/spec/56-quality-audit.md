# Quality audit

Status: **implemented** (`SCHEMA_VERSION` 40).

Quality audit answers *"How many cells of this dataset are wrong, and how sure are you?"* by
drawing individual cells uniformly at random (without replacement), having a person read them
blind from the scan, settling disagreements, and publishing a population-weighted error rate
with a 95 % Wilson score interval.

## Workflow

1. **Draw.** Choose scope (`all` rows or `verified_only`), sample size (`100`, `300`, `750`, or
   custom), optional stratification (`none`, `column`, or `decade`), and optional seed. Before
   drawing, the UI shows what each preset size buys under 95 % Wilson intervals at 0 % and 2 %
   errors (`domain/audit.py::what_size_buys`).
2. **Read blind.** Each sampled cell is shown via `GET /api/projects/{id}/quality-audits/{audit_id}/cells/{cell_id}/crop`:
   the row band (with vertical padding) when `hlines` match `rows + 1`, otherwise the full table
   with the row and column named. The response header `X-Tabularium-Crop-Scope` reports `row` or
   `table`. Unread cells always return `text_at_draw: null`, `stratum: null`, `is_empty: null`, and
   omit comparison fields; the blind UI hides stratum/emptiness hints until after reading. Already
   read cells reject re-reads atomically with `409 audit_cell_already_read`. *Illegible*
   is an explicit answer and excludes the cell from the error denominator while reporting its share
   beside the rate.
3. **Settle.** Disagreeing cells (ignoring whitespace and typographic quotes) are shown side by
   side for resolution: `dataset_wrong`, `auditor_misread`, or `ambiguous`. Only `dataset_wrong`
   counts as a dataset error. When choosing `dataset_wrong`, the auditor may optionally apply the
   blind reading back to the table grid (recording `source: "manual"`, skipping soft-deleted or
   foreign pages, and publishing a live annotation update so open Studio tabs resync). A cell
   edited after the draw is never overwritten (`409 audit_cell_changed`);
   `quality_audit_cells.text_at_draw` is never mutated, so the audit still reports the
   pre-correction error and flags the audit as older than the data.
4. **Close and report.** Unclosed audits return `performed: false`, `reason: "audit_not_closed"`,
   and `rate: null` so auditors cannot stop early when results look favorable. Closing requires
   every cell to be read and every disagreement settled (`409 audit_incomplete` otherwise).

The draw also freezes the risk score of the open pages (`risk_snapshot_json`), which selective risk
control calibrates on. It is not returned by the audit endpoints, because it would hint at which
pages look wrong while the audit is read blind.

## Statistics and invariants

- **Unit**: individual cell (`(block_id, r, c)`), never whole-page clusters.
- **Empty stratum**: blank cells are always placed in `__empty__` so sparse tables never flatter
  the headline non-empty error rate. Missed values on empty cells are reported separately
  (`empty_checked`, `empty_missed`, `empty_missed_rate`).
- **Stratification**: proportional largest-remainder allocation across strata, clamped to each
  stratum population. Overall rate and digit error rate are **population-weighted** across active
  non-empty strata (`W_h = N_h / sum(N_k)`), never the unweighted mean of stratum rates.
- **Confidence interval**: exact Wilson 95 % interval (`Z_95 = 1.959963984540054`) on the
  effective non-empty sample size `n_eff = 1 / sum(W_h^2 / n_h)` (equal to `sum(n_h)` under exact
  proportional allocation).
- **Severity**: both any difference (ignoring whitespace and typographic quotes) and differences
  in digit sequences (`digits_error_rate`, `digits_ci_95`) are reported.
- **Evidence survives deletion**: `quality_audit_cells.block_id` and `page_id` have no foreign key
  cascade (`db.py` migration v41). Staleness counts exclude blocks on soft-deleted pages via
  `adapters/pages.py::active_table_grids_by_block_ids`, treating deleted or trashed pages as
  changed since draw.
- **Training exclusion**: `dataset_builder.gold_page_ids` and `pilot.sample_pilot` both exclude
  every page ID present in `quality_audit_cells` (`adapters/audits.py::audited_page_ids`).
- **Self-annotation warning**: editors may audit pages they edited themselves (so solo researchers
  are never blocked); the response reports `self_annotated_pages` and the UI displays a warning.
- **Unrecognized rows**: every report and deposit note states explicitly that rows never
  recognized are outside the audit.

## Deposit integration

`services/deposit.py` queries the latest closed audit **per series key** matching the deposited
series IDs (`adapters/audits.py::latest_closed_for_series`). When at least one closed audit
matches:

- `provenance.error_rate_audit` keeps the primary (most recently closed) audit's fields at the top
  level for single-series backwards compatibility (`performed`, `audit_id`, `series_key`, `table`,
  `scope`, `seed`, `size`, `population`, `closed_at`, `error_rate`, `ci_95`, `digits_error_rate`,
  `digits_ci_95`, `illegible_count`, `illegible_share`, `ambiguous_count`, `empty_checked`,
  `empty_missed`, `empty_missed_rate`, `changed_since_audit`, `stale`, `by_column`, `by_period`,
  `headline`, `unrecognized_rows_note`), and also records `deposit_scope`, `scope_mismatch`,
  `audited_tables`, `unaudited_tables`, and `series_audits` (one entry per audited series).
- `audit.csv` holds the frozen sample evidence of all matched closed audits (keyed by `audit_id`),
  registered as a Frictionless resource in `datapackage.json`, and checksummed in `SHA256SUMS`.
- `README.md` names every audited table/series (and any unaudited tables in the package), prints
  each citable headline sentence, warns when `changed_since_audit > 0`, and warns when an audit's
  `scope.verified_only` differs from the deposit's `verified_only`.

When no closed audit matches, `provenance.error_rate_audit` remains
`{"performed": false, "reason": NO_AUDIT}`.

## Owners

- Pure statistics and comparison: `backend/app/domain/audit.py`
- SQLite persistence: `backend/app/adapters/audits.py`
- Service and crops: `backend/app/services/quality_audit.py`
- HTTP API (`ResourceRead` / `ResourceWrite`, 404 on foreign projects):
  `backend/app/api/quality_audit.py`
- UI panel on the table series page: `frontend/src/app/QualityAuditPanel.tsx`
