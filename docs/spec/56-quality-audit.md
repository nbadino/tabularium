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
   `table`. Unread cells always return `text_at_draw: null` and omit comparison fields. *Illegible*
   is an explicit answer and excludes the cell from the error denominator while reporting its share
   beside the rate.
3. **Settle.** Disagreeing cells (ignoring whitespace and typographic quotes) are shown side by
   side for resolution: `dataset_wrong`, `auditor_misread`, or `ambiguous`. Only `dataset_wrong`
   counts as a dataset error. When choosing `dataset_wrong`, the auditor may optionally apply the
   blind reading back to the table grid; `quality_audit_cells.text_at_draw` is never mutated, so
   the audit still reports the pre-correction error and flags the audit as older than the data.
4. **Close and report.** Unclosed audits return `performed: false`, `reason: "audit_not_closed"`,
   and `rate: null` so auditors cannot stop early when results look favorable. Closing requires
   every cell to be read and every disagreement settled (`409 audit_incomplete` otherwise).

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
  cascade (`db.py` migration v40).
- **Training exclusion**: `dataset_builder.gold_page_ids` and `pilot.sample_pilot` both exclude
  every page ID present in `quality_audit_cells` (`adapters/audits.py::audited_page_ids`).
- **Self-annotation warning**: editors may audit pages they edited themselves (so solo researchers
  are never blocked); the response reports `self_annotated_pages` and the UI displays a warning.
- **Unrecognized rows**: every report and deposit note states explicitly that rows never
  recognized are outside the audit.

## Deposit integration

`services/deposit.py` queries the latest closed audit matching the deposited series IDs
(`adapters/audits.py::latest_closed_for_series`). When present:

- `provenance.error_rate_audit` records `performed: true`, `audit_id`, `series_key`, `seed`,
  `size`, `population`, `closed_at`, `error_rate`, `ci_95`, `digits_error_rate`, `digits_ci_95`,
  `illegible_count`, `illegible_share`, `ambiguous_count`, `empty_checked`, `empty_missed`,
  `empty_missed_rate`, `changed_since_audit`, `stale`, `by_column`, `by_period`, `headline`, and
  `unrecognized_rows_note`.
- `audit.csv` is written into the ZIP, registered as a Frictionless resource in
  `datapackage.json`, and checksummed in `SHA256SUMS`.
- `README.md` prints the citable headline sentence and a staleness warning when
  `changed_since_audit > 0`.

When no closed audit matches, `provenance.error_rate_audit` remains
`{"performed": false, "reason": NO_AUDIT}`.

## Owners

- Pure statistics and comparison: `backend/app/domain/audit.py`
- SQLite persistence: `backend/app/adapters/audits.py`
- Service and crops: `backend/app/services/quality_audit.py`
- HTTP API (`ResourceRead` / `ResourceWrite`, 404 on foreign projects):
  `backend/app/api/quality_audit.py`
- UI panel on the table series page: `frontend/src/app/QualityAuditPanel.tsx`
