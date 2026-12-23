# Proposal: quality audit

Status: **proposed**, not implemented.

## The question it answers

"How many cells of this dataset are wrong, and how sure are you?" Today a deposit says how many
tables a person confirmed and how many sums add up, then declares `error_rate_audit.performed =
false`. Neither figure is an error rate: a confirmed table can hold errors, and a sum says nothing
about names, ports or tables without totals.

The result is a sentence a historian can print: *"300 cells drawn at random, 6 wrong: 2.0 %, 95 %
interval 0.9–4.3 %."*

## How it works for the user

1. **Draw.** On an assembled table: choose what to audit (all rows, or verified ones only) and the
   size. The screen shows what the size buys before starting.
2. **Read blind.** The auditor sees the crop of one cell, with its row and column in context, and
   types what is printed. The dataset's text is **not** shown, nor whether they differ. *Illegible*
   is an answer.
3. **Settle.** Only the cells that differ are shown again, both readings side by side: the dataset is
   wrong, the auditor misread, or the print is ambiguous.
4. **Report.** The rate with its interval, by column and by period, and the list of errors.

Blind reading is the point: shown a plausible text, people confirm it. It is also what separates
this from the existing *Verified* tick.

## The statistics

- **Unit: the cell**, drawn uniformly without replacement, never whole pages. Errors cluster by page,
  so 300 cells of 3 pages are worth far fewer than 300; drawn one by one, the simple interval holds.
- **Interval: Wilson**, 95 %. The usual formula gives 0 ± 0 when no error is found.
- **What a size buys**, which the first screen shows:

| Cells read | If 0 are wrong | If 2 % are wrong |
|---|---|---|
| 100 | below 3.7 % | 0.6 – 7.0 % |
| 300 | below 1.3 % | 0.9 – 4.3 % |
| 750 | below 0.5 % | 1.2 – 3.3 % |

- **Strata.** Optional, by column or decade, when each needs its own rate. The overall rate is then
  weighted by the size of each stratum; it is not the mean of the rates.
- **Empty cells** are a stratum of their own: they are most of a sparse table, nearly always right,
  and would flatter the rate. The headline figure is on non-empty cells; a value missing where one is
  printed is counted when an empty cell is drawn.
- **Illegible** cells leave the denominator, and their share is always printed beside the rate.
- **Severity.** Two rates: any difference, and differences in digits.

`services/pilot.py` cannot draw this sample: it balances years and page types on purpose, so its
pages are not a random draw and no rate can be computed from them.

## What must hold

1. The sample is fixed when drawn (`seed`, and the text of each cell at that moment). Correcting the
   dataset later does not change a past audit.
2. **Errors found by the audit may be corrected, and the audit still reports them.** The corrected
   dataset has a new, unknown rate; the report says it was measured before the corrections.
3. An unfinished audit gives no rate: people stop when it looks good.
4. An audited page is excluded from training like a gold page (`study_protocol.gold_pages`), or a
   fine-tuned model would be measured on what it learned.
5. An audit knows which rows it covered. When the table changes, the report says how many of its
   cells changed since.
6. Rows that were never recognised are outside the audit, and the report says so: it measures what is
   in the dataset, not what is missing from it.

## Data model

`quality_audits(id, project_id, series_key, columns_json, scope_json, seed, size, population,
created_by, created_at, closed_at)` and `quality_audit_cells(id, audit_id, stratum, block_id, r, c,
column, text_at_draw, reading, illegible, verdict, reader_id, read_at)`. `block_id` without a cascade:
deleting a table must not delete the evidence.

Pure functions in `domain/audit.py` (draw, comparison, Wilson interval, weighting); SQL in
`adapters/audits.py`; a schema version.

The deposit then replaces `performed: false` with the figures, the seed and the sample as
`audit.csv`.

## Phases

| Phase | Acceptance test |
|---|---|
| A. Draw, blind reading, settling, rate | on a grid with a planted error rate, 95 % of the intervals over 1 000 seeds contain it |
| B. Strata and the report by column and period | unequal strata give the weighted rate, not the mean |
| C. In the deposit | the package holds the figures; after an edit it says the audit is older than the data |

## Decisions for the maintainer

- **The crop.** Cells have no box of their own in every table. Proposed: the row when its lines are
  known, else the whole table with row and column named. Tables where the auditor cannot tell which
  cell is meant are counted apart.
- **Who may audit.** Proposed: anyone who can edit, with a warning when they annotated the page
  themselves. Refusing would block people who work alone.
- **Comparison.** Proposed: spaces and typographic quotes ignored, everything else counts.
