# Proposal: value layer

Status: **proposed**, not implemented.

## The problem

Exports give cells as printed: `1,200`, `12½`, `do.`, `"`, `—`, `3 cwt. 2 qrs.`. That is right for
the source and useless for a regression. Every team then writes its own cleaning script, whose
choices (is `—` zero or missing?) are never published. That is where errors enter unseen.

## The principle

**The transcription is never touched.** Beside it, each cell may have a *value*, and every value names
the rule that produced it:

| `Tons` | `Tons_value` | `Tons_rule` |
|---|---|---|
| `1,200` | 1200 | `number` |
| `12½` | 12.5 | `number` |
| `do.` | 12.5 | `ditto: row 3` |
| `—` | | `nil: missing` |
| `l5O` | | `unread` |

`unread` is explicit (R5): a cell no rule understands has no value and says so. Nothing is guessed.

## What the user does

On an assembled table, each column gets a type: text, number, money, quantity, date. A type is
proposed when most of the cells fit it and is never applied unasked. Beside it, the few questions
only the researcher can answer:

- `—`, `nil`, `..`: **zero, or missing?** No default. The app asks, because either is wrong somewhere.
- `1.200`: thousands or decimals?
- `ditto`: does it repeat the cell above? In a column of names yes; under a number it may be a total.
- Dates: which calendar, and which year when only day and month are printed?

Then a list of what was not understood, most frequent first: one rule often settles hundreds.

## Rules

| Rule | Reads | Note |
|---|---|---|
| `number` | thousands separators, `½`, `12 1/2` | exists: `table_checks.number()`, exact `Fraction`; move it to `domain/` and keep one owner (R4) |
| `ditto` | `do.`, `ditto`, `"`, `id.`, `idem` | the value of the nearest row above **in the same printed table**; never across tables, unless the user says the table continues |
| `nil` | the forms of `table_checks.is_nil()` | meaning chosen per column |
| `unit` | `cwt. qrs. lbs.`, `£ s. d.`, `tons` | to one base unit named in the column dictionary; the factors of `table_checks` are reused |
| `date` | `3 Jan.`, `Jan. 3rd, 1912` | ISO 8601; the missing year from `pages.issue_date`, and the rule says so |
| `manual` | anything | a value typed by a person for one cell |

Fractions stay exact in the computation and become a decimal only in the export.

## What must hold

1. Removing every rule gives back exactly today's export.
2. Values are **derived, not stored**: rules are saved, values recomputed. Correcting a transcription
   corrects its value. Only `manual` is stored, with the text it was decided on; if that text changes
   the value is dropped and the cell is listed for review.
3. A `ditto` pointing at an `unread` cell is `unread` too.
4. The sums of `table_checks` give the same result as before the move: it already reads numbers, and
   two readers would drift apart.
5. Out of scope: turning place or person names into identifiers. That is the entity proposal, and it
   needs its own confirmation step.

## Data model

Rules per project and column name in `settings_json.value_rules` (as `deposit.columns`), and
`cell_values(block_id, r, c, value, text_at_decision, user_id, decided_at)` for `manual` only.
Row insertions in a table move `r`: this table must follow the same path as the cells' `verified` mark.

Export: `_value` and `_rule` columns in Parquet, CSV and Excel, typed in Parquet. In the deposit,
`datapackage.json` gives the type, the unit and the rules of each column, so a reader can redo or
refuse them.

## Phases

| Phase | Acceptance test |
|---|---|
| A. `number`, `nil`, `ditto` | a printed page with dittos after nils and fractions gives the values worked out by hand; `l5O` stays `unread` |
| B. Units and dates | `£1 2s. 6d.` = 1.125; a date without a year takes the issue's and says so |
| C. Manual values and the list of the unread | editing the transcription drops the manual value and lists the cell |

A is useful alone, and comes first: the [quality audit](quality-audit.md) does not need it, but its
"wrong digits" rate becomes simpler once values exist.

## Decisions for the maintainer

- The meaning of `—` has no default. This makes the first export slower on purpose.
- Whether `_rule` columns are in the Excel export by default (proposed: yes; the deposit, always).
