# Selective Risk Control

Certified selective risk control ranks open review pages by interpretable risk and, once a blind
quality audit has been closed, calibrates a finite-sample risk threshold using Learn-Then-Test
(LTT) with exact Clopper-Pearson binomial bounds and Holm-Bonferroni step-down control.

Calibration never auto-approves pages or blocks. Every low-risk classification remains an
advisory triage tier for human reviewers.

## What a certificate says

*When the audit was drawn, at most `alpha` of the legible, non-empty table cells on these pages were
wrong, with confidence `1 - delta`.* "These pages" are the pages the audit drew cells from that were
open (not approved) and checked at the draw, with a score at or below the threshold.

- **Why the binomial test holds.** The audit draws cells at random, without replacement, from a fixed
  set of tables. Errors may cluster on pages; the draw does not, so the count of wrong cells is
  hypergeometric and the binomial tail is conservative. This is true only for the set that was drawn
  from: the certificate never extends to other series, approved pages, or pages recognised later.
- **Scores are frozen at the draw** (`quality_audits.risk_snapshot_json`, migration v44). A score
  computed later has seen the audit's own corrections. A page whose `annotation_revision` changed
  since the draw loses its `certified_low` tier.
- **Refused:** audits with `verified_only` (`409 risk_audit_verified_only`: confirmed cells say nothing
  about pages to review) and audits drawn before v44 (`409 risk_audit_no_scores`). A calibration saved
  without its page list is reported as `outdated_calibration`, never as a certificate.
- **What it takes.** With the default grid of 20 thresholds, one stratum and no error found, about
  297 audited cells below the threshold certify 2 % at 95 % confidence, and about 117 certify 5 %.
  Each further stratum needs its own.
- **Not covered:** values missing from cells recorded as empty, illegible cells, rows never recognised.
  Drawing audits or changing `alpha` until one certifies voids the stated confidence.

## 1. Layers and single ownership

- Pure math and scoring: `backend/app/domain/risk_control.py` (Python stdlib only; zero SQL,
  zero HTTP, zero PyTorch). Reuses `EMPTY_STRATUM` (`"__empty__"`) from
  `backend/app/domain/audit.py`.
- Optional token logprobs parsing: `backend/app/domain/inference.py`
  (`openai_request(..., logprobs=..., top_logprobs=...)`, `summarize_openai_logprobs`).
- Reliability-weighted consensus: `backend/app/domain/consensus.py`
  (`compute_model_weights`, optional `model_weights` and `model_confidences` in `compare_page`).
- Persistence: `backend/app/adapters/risk_control.py` and `backend/app/adapters/consensus.py`.
- Orchestration: `backend/app/services/risk_control.py`, integrated read-only into
  `backend/app/services/review_queue.py` and `backend/app/services/deposit.py`.
- HTTP API: `backend/app/api/risk_control.py` (`GET /api/projects/{project_id}/risk-control`,
  `POST /api/projects/{project_id}/risk-control/calibrate`).
- UI: `frontend/src/components/RiskControlBanner.tsx` mounted in
  `frontend/src/pages/ReviewQueuePage.tsx`.

## 2. Schema migration v43

- `ALTER TABLE consensus_outputs ADD COLUMN confidence_json TEXT;`
  Nullable JSON summary (`token_count`, `mean_logprob`, `min_logprob`, `mean_entropy`,
  `min_margin`, `low_conf_tokens`). `NULL` means the backend or model did not emit token
  logprobs; confidence is never fabricated.
- `CREATE TABLE IF NOT EXISTS risk_calibrations`: stores `project_id`, `audit_id`
  (`ON DELETE SET NULL`), `alpha`, `delta`, `certified`, nullable `threshold` (`NULL` when
  uncertified), `calibration_cells`, `low_risk_pages`, `population_pages`, `strata_json`,
  `summary_json`, `created_by`, and `created_at`. Indexed on `(project_id, id DESC)`.

## 3. Scoring and calibration method

### 3-channel risk score (`score_item_risk`)

Each page receives a clamped score in `[0.0, 1.0]` combining three transparent channels:

1. **Validation**: arithmetic sum failures (`sums_failed`), value-layer parse failures
   (`rule == "unread"`), and open consensus disagreements (`digits`, `text`, `missing`),
   normalized by `max(1, block_count)` via `1 - exp(-weighted_anomalies / denom)`.
2. **Perception**: when token logprobs are present, averages normalized entropy over
   `top_logprobs` (or binary entropy from `exp(logprob)` when fewer than two candidates exist)
   and `exp(-min_margin)`. Absent logprobs remain explicit `None`.
3. **Coverage**: unconfirmed draft ratio (`drafts / max(1, block_count)`), plus a hard floor
   of `0.55` when `checked` is `False` so unchecked pages never enter a certified low-risk
   batch.

### Learn-Then-Test and Mondrian strata

- Exact lower tail `Pr[Bin(n, p) <= k]` is computed in log-space with `math.lgamma` and
  log-sum-exp (`binomial_cdf_le`).
- Upper confidence bound `clopper_pearson_upper(k, n, delta)` uses 60-step deterministic
  bisection (`n <= 0` or `k >= n` returns `1.0`).
- Hypothesis test `H0: R(lambda_j) > alpha` uses `clopper_pearson_p_value(k, n, alpha)` across
  a fixed deterministic threshold grid (default: `0.00, 0.05, ..., 0.95`).
- Holm-Bonferroni step-down sorts by `(p_value, -threshold)` and rejects while
  `p_(r) <= delta / (M - r + 1)`, stopping at the first failure. The certified threshold is
  the largest rejected `lambda_j`, or `certified = False` / `threshold = None` with an explicit
  `reason`.
- `calibrate_mondrian_ltt` isolates `EMPTY_STRATUM` from non-empty strata and allocates
  `delta_g = delta / G` across the `G` non-empty strata of the eligible pages. The global threshold is
  the largest one certified in **every** stratum (`no_common_threshold` when there is none): the error
  rate below a threshold is not monotone, so the smallest of the strata's own thresholds may never
  have passed in the others. A stratum that received no audited cell blocks the certificate.
- Audit verdicts follow `backend/app/domain/audit.py`: illegible and unread cells are skipped;
  only `verdict == "dataset_wrong"` counts as an error.

## 4. API contract and auth (R12)

- `GET /api/projects/{project_id}/risk-control` (`ResourceRead`: non-members receive `404`).
  Returns calibration state (`calibrated`, `certified`, `reason`, `calibration`), eligible
  `closed_audits`, live open-page `tier_counts`, `population_pages`, `low_risk_pages`,
  `has_logprobs`, and `citable_sentence`.
- `POST /api/projects/{project_id}/risk-control/calibrate` (`ResourceWrite`: viewers receive
  `403`, non-members receive `404`). Validates `0.001 <= alpha <= 0.25`,
  `0.001 <= delta <= 0.25`, optional `audit_id`. Returns `404` for missing or cross-project
  audits and `409` for unclosed audits, projects with no closed audit, and audits that cannot support
  a certificate. Without `audit_id` it takes the newest closed audit that can.
- `GET /api/projects/{project_id}/review-queue?sort=doubts|risk`: default `doubts` preserves
  existing order; every item includes additive `risk_score` and `risk_tier`.

## 5. Deposit integration

When exporting a deposit package, if a persisted certified `risk_calibrations` row matches one
of the deposited series' closed audits and the audit's `verified_only` scope matches the deposit
scope, `datapackage.json` includes `provenance.risk_control` (`audit_id`, `alpha`, `delta`,
`threshold`, `certified`, `calibration_cells`, `low_risk_pages`, `population_pages`,
`citable_sentence`) and `README.md` appends `citable_sentence` under `## Quality`. Scope
mismatches and uncertified calibrations are never emitted as certificates.
