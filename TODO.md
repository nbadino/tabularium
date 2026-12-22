# TODO — Research workflow, quality and extensible platform

Operational backlog that emerged from the review of the `archive → annotation →
dataset → fine-tuning → evaluation` flow. It does not replace the
[roadmap](docs/spec/80-roadmap.md): it details its priorities and adds the multi-domain and
multi-model direction. Historic Shipping Index and MonkeyOCRv2 remain the first domain profile
and the first model adapter, not architectural limits.

## Technical review checklist — updated 2026-08-31

Checklist derived from the attached review. It is updated
progressively: `[x]` means closed and verified, `[ ]` means still
open or only partially covered.

### P0 — security and collaborative integrity

- [x] Concurrent autosave: page revision, `expected_revision`, `409`
  response with the remote state and explicit reconciliation in the annotator.
- [x] Project sharing: members, editor/viewer roles, removal,
  owner transfer, candidate list and audit of the main operations.
- [x] Cloud/API secrets: keys are no longer saved in the browser;
  the encrypted server-side vault is implemented, `cryptography` is a mandatory
  dependency checked by the installers and by the suite of the Python
  3.12 virtualenv; CI installs the same `requirements.txt`.
- [x] Inference/playground SSRF: endpoints restricted, URLs validated,
  private destinations blocked and HTTP redirects not followed.

### P1 — operations, compute and persistence

- [x] Atomic compute profiles: adapter, endpoint, served model, runtime,
  hardware, health check and activation without losing the previous profile.
- [x] Local jobs persisted in SQLite, with PID/process group, logs, stop and
  reconciliation of processes after a backend restart.
- [x] Online SQLite backup, integrity check, retention, download and administrative
  restore with confirmation.
- [x] Append-only audit for administrative authentication and sensitive
  operations on projects, annotations, users, compute and training.
- [x] Configurable `Secure` cookie, persistent rate limiting for auth, restricted
  CORS, security headers/CSP and SSH verification through known_hosts.
- [x] Real FK constraint on `projects.owner_id` and complete migration of the
  ownership invariants: SQLite migration v12 with `ON DELETE RESTRICT`,
  plus regressions on foreign key, deletion and deactivation of the owner.
- [ ] Uniform persistence/recovery for all the cloud and remote training
  orchestrators; local, Modal and the Vast/RunPod identifiers are
  persisted and reconciled, but uniform end-to-end verification
  of the remote lifecycles is still missing.
- [ ] Remote executor (local/SSH/Vast/RunPod), manifest, checksum, upload,
  checkpoint, resume, stop, cleanup, costs and credential references.
  Contracts and main paths are implemented and tested; the complete cycle
  against real providers remains to be run.
- [ ] Reproducible Vast/RunPod recipes: pinned versions, declared
  branch/commit, verified hardware, manifest and API contract tests.
  The local contract is covered; the complete operational trial on the
  providers is missing.

### P1/P2 — product quality and verification

- [x] Collaboration UI: access to the project with add/remove,
  inline role change, owner transfer and readable recent activity.
- [ ] Complete UI for settings, access/activity, declared capabilities,
  responsive studio and consistent components/modals.
- [x] Non-blocking auth/annotation tests and a CI matrix on the supported Python
  versions; the full backend suite passes in the aligned Python 3.12
  virtualenv (`240 passed`) and CI covers Python 3.11–3.13.
- [ ] Real pilot of 30–50 pages with LoRA, protected gold set, error analysis
  and then scaling to 150–300 pages.

### Evidence from the last batch

- The full backend suite can now also run in the Python 3.14 virtualenv
  through the ASGI client confined to the tests: `225 passed, 3 skipped`.
  The skips are explicit for `cryptography` missing from the virtualenv and optional
  real scans; in the Python 3.12 virtualenv with `cryptography` installed
  `240 passed`; frontend verified with `79 passed` and build completed.
- The bent vertical boundaries (`row_columns`) and the flags
  (`row_columns_proven`) are now part of the `TableGrid` contract, are
  saved in the table's JSON and are reused by the overlay after
  loading; the API validates cardinality, monotonicity and normalization;
  detector structure regression: `4 passed`.
- `ProjectDetailPage` loads `/activity`, updates the history after access
  changes and keeps long names readable without showing
  technical payloads; `npm run build` passes and the UI detector reports nothing.
- `SettingsPage` is now really universal: account, role, email and language
  are available to editors/viewers too; the administrative sections stay
  conditional on the role.
- `ModelsModal` uses the shared `Modal` primitive (focus trap and focus
  restore), without divergent shadows/radii or Unicode glyphs; build and UI detector
  stay clean.
- `AnnotationPage` exposes again polygon, pan, flow preview, reading
  order and conventions checklist; the existing controls receive the
  tools and actions of the real store. TypeScript build verified.
- The studio now has a mode persisted per user: `All`, `Canvas only`
  and `Transcription only`; the first keeps the splitters, the others collapse
  the panels not needed on narrow viewports. Build, frontend tests and
  UI detector pass; the behaviour on real devices remains to be validated.
- Frontend tests: `13` files and `79` tests passed (`npm run test -- --run`).
- The remote training contract is now also verified at the API boundary: `TrainConfig`
  keeps the remote repository and interpreter; the Vast/RunPod recipe uses dataset,
  cache and checkpoints relative to the synchronized directory. Targeted
  trainer/executor tests: `24 passed`; frontend build and UI detector pass.
- `.github/workflows/ci.yml` checks the backend on Python 3.11, 3.12 and 3.13;
  Python 3.14 stays explicitly out until the TestClient stack is
  compatible and verified.
- The README's promise about LoRA merging was made honest: the product keeps
  verified adapter, recipe and manifest; the integration of the official merge
  into a servable checkpoint, with end-to-end tests, remains open.
- The Training Center UI now exposes the local/SSH/Vast/RunPod executor and the
  SSH parameters without saving secrets; the API schema also keeps the remote
  repository and Python. The script uses paths relative to the synchronized recipe,
  so dataset, cache and checkpoints no longer point to the local filesystem.
  The trainer persists and recovers the `remote_job_id` for Vast/RunPod too. The
  complete remote lifecycle stays open until upload,
  checkpoint/resume, cleanup and costs are verified end to end.
- Resume is now explicit through `resume_run_id`: it validates that the run
  belongs to the project, copies only the verified local checkpoints into the
  new recipe and synchronizes them to the remote executor too.
- Vast provisioning now requires an explicit `monkeyocr_ref` (commit SHA or
  verified tag); the ref is passed to the onstart and the server key is no
  longer interpolated in the script, but only in the instance's environment variable.
  Contract test: mandatory ref, quoting and no plaintext in the onstart;
  `bash -n` on the script passes.
- The UI now blocks automatic Vast rental until the pinned ref is
  filled in, avoiding an action the backend would refuse.
- The parsing order in the script was also verified: `--ref` is processed
  before the mandatory check. The Vast contract test passes (`1 passed`).
- The cloud recipe now checks the minimum compute capability for BF16 and saves
  in `cloud-manifest.json` recipe ID, Python, Transformers, dtype, vLLM
  limits, GPU memory utilization and hardware capability.
- The `vast_onstart.sh` script and the manual RunPod command also explicitly
  require the pinned ref; there is no longer an operational example that
  starts the setup with the implicit branch.
- Modal tasks now persist PID, process group, template, log, status and
  owner, exit code in `jobs`; after a restart `status()` recovers logs and tasks still
  alive instead of losing the singleton state; stopping the app also
  interrupts a recovered deploy. Modal regressions: `2 passed`.
- Local model serving also persists `serve` in `jobs` now, with PID,
  process group, log, owner and command; `status`/`stop` recover a server
  still alive after a backend restart. Lifecycle + recovery regression:
  `2 passed` (dedicated suite verified up to the known TestClient limit).
- The lifespan also reconciles `serve` jobs: PIDs no longer present
  are marked `failed` instead of staying stuck in `running`; the non-HTTP
  serving suite now covers lifecycle, recovery and dead PID (`10 passed`).
- Frontend graph checked: Handsontable was declared but not used and
  is removed from `package.json` and `package-lock.json`; React Query stays
  because `main.tsx` uses it. Frontend build and tests: `66 passed`.
- The documentation now declares the backend support really covered by
  CI (Python 3.11–3.13); Python 3.14 stays explicitly pending because of the
  known block in the TestClient/AnyIO adapter.
- Remote training now exposes an explicit, authenticated cleanup: it refuses
  active runs, validates the `run_id` inside the project's directory, removes
  only the remote directory already composed by the provider and leaves the
  local checkpoints intact; the UI action requires a second press. SSH
  and training contract tests: `25 passed`.
- The documentation clarifies the cross-platform boundaries: dashboard, CPU OCR,
  annotation and export work on Linux/macOS/Windows; local CUDA serving and
  training require Linux or WSL2, while SSH/Vast/RunPod are available
  from every client. The frontend installers now use `npm ci` and the lockfile
  is verified with `npm ci --dry-run --offline`.
- `/api/system/info` now declares the machine's capabilities (`dashboard`,
  `cpu_ocr`, `local_cuda`, `remote_gpu`) and Environment shows them in the UI; on
  Windows it explicitly exposes the CUDA path through WSL2.
- Refreshing Vast/RunPod instances now also registers resources already created
  outside Tabularium, updates status/rate and computes the persisted estimate;
  Vast refresh regression: `2 passed` together with the provisioning contract test.
- Deactivating a user who owns projects now returns `409` until their
  projects are transferred; regression added in
  `tests/test_auth.py`.
- The cloud SSH tunnel now persists PID, process group and parameters in `jobs`;
  after a restart the backend reconciles the process and stop checks that the
  PID is still an `ssh` process. The cloud orchestrators still stay
  open for remote lifecycle, costs and teardown.
- Vast/RunPod now register the created resources in `jobs` with provider, owner,
  status, optional rate and cumulative cost estimate; start/stop/delete
  update the lifecycle. The UI shows the current estimate and offers
  `Destroy` with explicit confirmation for both platforms; targeted cloud
  tests: `4 passed`.

- `tests/test_compute_profiles.py`, `tests/test_db_migrations.py`,
  `tests/test_backup.py` and `tests/test_training.py` are the control tests;
  together with `tests/test_rate_limit.py`, last result: `26 passed` after
  migration v12 and the fix to rate limit persistence.
- The backend lifecycle now runs `PRAGMA integrity_check` after
  `init_db()` and stops the start with a diagnostic error if the database
  is not intact; the check stays exposed on the backup page too.
  Lifecycle regression: `test_startup_stops_on_corrupt_database`.
- Fixed a regression in the health test: it no longer assumes the old DB
  baseline `6`, but checks the current version declared by `SCHEMA_VERSION`.
- Added tests without the Paddle runtime for the official parser: nested JSON
  variants, full-page markdown fallback and empty output.
- The HTTP suite now uses an ASGI compatibility layer only on Python 3.14: it keeps
  cookies and SSE streams and works around the `TestClient` portal deadlock; the app's
  runtime is not modified.
- The shell/PowerShell backend setups explicitly accept Python 3.11–3.13
  and refuse other versions with a diagnostic message; this avoids
  creating environments that look supported but are incompatible with the CI matrix.
- The installers also check that `cryptography` imports after installation:
  no environment is declared ready while the encrypted vault is missing.
- The CLI SSH helper no longer uses `eval` on the pasted command and applies
  `StrictHostKeyChecking=yes` with a dedicated `known_hosts`, consistent with the
  tunnel managed by the backend; the documented cloud recipes now explicitly
  require a verified ref and pass secrets through the environment.
- The Vast hook requires and downloads the Tabularium setup at its `TABULARIUM_REF`,
  separate from the runner's `MONKEYOCR_REF`, before starting it; an onstart copied
  on its own can no longer point to a local script that does not exist.
- The pilot protocol no longer allows gold/pilot overlaps: protecting
  a page removes it from the saved sample and the API returns the count
  of exclusions; regression `test_gold_pages_cannot_enter_saved_pilot`.
- The pilot sampler now applies the 30–50 page contract on the backend too
  (`target` out of range answers `422`), not only in the CLI script;
  regression `test_pilot_sample_requires_review_sized_target`.
- The E2E smoke test now waits up to 30 seconds for the backend's readiness when
  it has to build the frontend first, avoiding false failures on slow
  machines and on Windows/WSL.
- Modal preferences use only `tabularium.*` keys.
- The frontend type `InferenceConfig` no longer declares `api_key`: the API exposes
  only `has_api_key`, preventing a secret from accidentally coming back
  into the client contract during future refactoring.
- The model registry now exposes an explicit maturity (`supported`,
  `experimental`, `catalog`, `unavailable`) derived from the adapter's
  contract: downloadable no longer implicitly means ready for
  inference or training.
- The inference configuration no longer leaves a `vault:inference` reference
  in the legacy profile when the credential is removed; the cloud test uses an
  ephemeral Fernet key and contains no persistent secrets.
- The Vast recipe generated by the backend now requires verified refs both for
  MonkeyOCRv2 and for Tabularium, downloads the script from the right repository
  at the declared revision and no longer uses an implicit `main`; provisioning
  regression: `10 passed`.
- The RunPod procedure in the guide and in the panel also uses two explicit
  refs (`MONKEYOCR_REF` and `TABULARIUM_REF`) and the server credential via
  env, without URLs on `main` or `--api-key` exposed in the copyable command.
- The frontend also handles the case of a page open during a new
  build: if a hashed lazy chunk is no longer present, it attempts a single automatic
  reload to realign `index.html` and the assets. The marker is
  cleared only after a successful mount inside Suspense, avoiding loops if the
  server keeps serving inconsistent assets; frontend tests `79 passed` and
  build repeated after the change.
- `scripts/run.sh` and `scripts/run.ps1` now automatically rebuild the
  frontend when the sources are newer than `dist/index.html`;
  `TABULARIUM_BUILD_FRONTEND=1` is also available to force the build and prevent
  mismatches between the HTML manifest and hashed chunks on restart.
- The shell and PowerShell backend installers now validate Python 3.11–3.13
  before creating or using the virtualenv, avoiding setups that look successful
  on unsupported versions; README updated.
- The vault was tried with the system Python (`vault probe ok`): the
  plaintext does not appear in the ciphertext; verification in the virtualenv stays
  suspended until `cryptography` is available.
- The vault suite passes with the system Python: `2 passed`; the API path
  also records replacement/removal of the credential without saving its value;
  `POST/DELETE /api/system/secrets`, reserved to the admin, are available and the
  Vast/RunPod/Modal endpoints accept vault references.
- `scripts/cloud/setup_cloud_vllm.sh` now requires an explicit MonkeyOCRv2
  ref, pins the main dependencies, fails on GPU/disk prerequisites,
  removes the incompatible flag and generates `cloud-manifest.json`; `bash -n` passes.
- The Vast onstart quotes model and API key without unsafe shell interpolation;
  search now uses `PUT /api/v0/search/asks/` and RunPod provisioning uses
  `POST /pods` with the documented persistent schema; mocked contract tests: `8/8`.
  The Vast shape remains to be validated against the real API, and lifecycle,
  teardown and costs to be completed.
- Local training now uses `TrainingRecipe` + `LocalProcessExecutor` and
  writes `recipe.json` with the SHA-256 hash of script and dataset; control tests:
  `33 passed, 2 skipped`. `SshExecutor` is also available, with
  `rsync --checksum` sync and host-key verification, with a persisted remote PID,
  recovery and stop through the process group; reconciliation no longer marks SSH
  jobs as failed on restart. Checkpoints and artifacts now have a SHA-256
  manifest, SSH download and verification before the run closes. Real API
  validation and cost lifecycle for Vast/RunPod remain open;
  the related executors are already explicit providers on top of SSH for
  instances/pods that are already ready.
- The checklist does not replace the backlog below: the items already present
  further down keep the historical and technical detail of the implementations.

## P0 — Integrity and reproducibility

- [x] Make the quality and reproducibility boundaries authoritative in the backend.
  - `approved`/`exported` can no longer be set with the generic PATCH;
    approval goes through readiness and unconfirmed pseudo-labels block it.
  - The preflight reads the families from the immutable snapshot, requires a real
    validation split and blocks a GPU already saturated by vLLM.
  - Every run uses a local train/val copy of the declared snapshot; the log
    has a single writer.

- [x] Fix the coordinates of the layout evaluation.
  - GT and predictions are both compared on the 0–1000 scale; source pixels
    stay separate to generate the text/table crops.

- [x] Keep the correct geometry of tables.
  - `vlines`/`hlines` are persisted and validated as monotonic, instead of
    being accepted by the API and discarded before saving.

- [x] Prevent the bulk autosave from deleting table grids.
  - The client sends back the server IDs and the backend updates the existing blocks,
    inserts only the new ones and deletes only the IDs really removed.
  - Regression test: a grid stays readable after a later bulk PUT.

- [x] Invalidate crops when source, bbox/polygon or transformations change.
  - Use the annotation hash/version in the name; do not reuse obsolete crops.
  - Check: move a block and verify that the JSONL crop changes.

- [x] Fix the training quoting: replace `shutil.quote` with
  `shlex.quote` in `services/trainer.py`.
  - Check: valid script with `TABULARIUM_TRAIN_PYTHON` containing spaces.

- [x] Make export atomic, versioned and immutable.
  - Write in a temporary directory, validate, then publish snapshots
    `dataset/v0001`, `v0002`, etc. with manifest, hash and seed.
  - Check: a failed export does not change the previous snapshot.

- [x] Repair the backend HTTP check and always use
  `.venv/bin/python -m pytest` in the scripts.
  - `httpx2` is pinned in requirements-dev; the full suite also passes in the
    Python 3.14 virtualenv using an ASGI compatibility layer confined to
    `tests/conftest.py`, while the production runtime stays unchanged.
  - The `test_backend.sh` and `test_backend.ps1` scripts call the virtualenv's
    Python; the CI matrix keeps checking Python 3.11–3.13.

## P1 — Research protocol and reliable dataset

- [x] Create a **research study** on top of the technical project.
  - Wizard: corpus, time range, objective, conventions, model
    and domain profile.
  - Version and show the study protocol.
  - The unit of generalization lives only as the **split unit** on the
    Dataset page (`split_strategy`): it was duplicated in the protocol, where nobody
    read it.

- [x] Produce a map of the corpus after import.
  - Statistics by year/issue/page type/scanner, table estimate,
    duplicates/near-duplicates and a balanced initial sample.

- [x] Support splits by group: date/issue, year, scanner, collection and
  page type; separate `train`, `validation` and `gold test`.

- [x] Implement annotation states: `draft → verified → approved`.
  - Show a checklist for layout, reading order, text, tables and warnings.
  - Export only approved pages.

- [x] Create QA and gold set.
  - The protected gold set can be assigned from the registry, is excluded from tuning and
    subject to a second review; `/qa-report` aggregates recurring errors.
  - Second review on a sample; 8–12 pages invisible to tuning;
    recording of recurring errors.

- [x] Blocking export preflight.
  - Bboxes valid after normalization too; grids/merges/OTSL round-trip;
    prompts, transcriptions, crops and classes verified.
  - Distinguish blocking errors from warnings.

## P1 — Guided, high-precision annotation

- [x] Operational home: **Study status / next best task**.
  - Progress by stage, label coverage, warnings, dataset and latest runs.

- [x] Guided annotation queue.
  - Continue work, complete almost finished pages, review complex tables,
    cover weak classes, work on balanced or uncertain samples.

- [x] Make the page steps explicit: structure, content, table,
  review; allow skipping steps that do not apply.

- [~] Turn the table editor into a dedicated working view.
  - **Done**: image and grid overlaid and synchronized, local zoom,
    draggable lines with the keyboard as an alternative, support per boundary
    readable from the shape (solid = attested, dashed = to check),
    and acceptance boundary by boundary — "Add column/row" and "Reject
    boundary", with `dropBoundary`/`insertBoundary` refusing ambiguous cases
    instead of guessing (`lib/grid.ts`, `studio/components/TableGridOverlay.tsx`).
    The item was marked as complete but the code still had numeric
    sliders next to the image: on a 2600 px crop an 80 px wide slider
    moves the line by ~32 px per pixel, so fine correction was not
    possible.
  - **To do**: phantom columns reachable from the overlay, `header_rows`
    exposed in the modal, notes and totals as declarable row roles.
  - OTSL/HTML remain advanced tools.

- [x] Introduce a tile pyramid for large scans.
  - High-frequency state outside the React rendering cycle.
  - Check: smooth zoom/pan with large images and many regions.

- [x] Add a cross-platform local folder browser, keeping the
  manual path as a fallback. The `webkitdirectory` picker safely uploads
  an import session without exposing or modifying the local path.

## P2 — Experiments, evaluation and active learning

- [x] Training Center with presets: quick trial, standard LoRA, comparative and
  advanced; GPU/CUDA/disk/dataset/checkpoint preflight.

- [x] Link every run to a precise dataset snapshot; save manifest,
  config, script, app/model version and incremental JSONL metrics.

- [x] Use SSE in the frontend for logs, metrics and GPU instead of
  polling as the normal path.

- [x] Complete M6: base-vs-fine-tuned comparison, overlay, IoU/mAP, order,
  TEDS, CER/WER and worst failures.

- [x] Turn failures into actions: "add similar examples", "review
  these tables", "cover this label".

- [x] Make the grid detector reliable on the whole sample.
  - Rows from the glyph baselines (connected components) instead of
    the autocorrelation of the profile, Otsu threshold, skew estimated and
    compensated without rotating the image, `skewed` warning exposed and translated.
  - From 1 page out of 4 to 4 out of 4 on the real sample; the three breakages are pinned
    by regression tests that fail on the previous version.
  - Still known and documented (AGENTS.md §2.3.4): on a multi-column newspaper
    page the detector does not know it is out of domain, and the two hypotheses to
    notice it were measured and rejected.

- [x] Assisted prelabeling and active learning.
  - Drafts from model/OCR stay unconfirmed, keep provenance and
    confidence, and the queue favours pages with low confidence or eval errors.

- [x] Expose and trace the official MonkeyOCRv2 END2END path.
  - One bbox+label+content call at 2 MP; valid OTSL is imported without a
    second inference, otherwise the report declares the fallback on the crop.
  - The default stays `two_stage` until the A/B on the gold set measures structure,
    CER/TEDS, completeness and latency on more pages.

- [x] Make table bands a safe, experimental augmentation.
  - The full crop stays included; bands are created only from verified
    `hlines`, do not cross rowspans and are counted separately.
  - No first row is automatically assumed to be a header.

- [x] Assign values to cells instead of cutting at a fixed x.
  - Columns drift by 25–77 px going down (0.6–2.0 steps) while a digit
    is ~20 px wide: no straight line describes the table. `snap_boundaries()`
    moves every boundary into the white gap of its row; where a gap exists
    (86–96% of the cuts) no value is split, where it does not the cut
    is marked as unproven and the cell joins the `uncertain` ones.
  - From 5.7% to 0.5% of split values on the real sample.
  - The overlay draws the real polyline under the editable straight line.
  - The bent boundaries and the `row_columns_proven` flags are now persisted in the
    saved grid; old grids stay compatible because the fields are
    optional. Regression: shape, cardinality and normalization verified.

- [x] Let the preflight know whether the configuration fits the GPU.
  - The check looked at free VRAM in absolute terms and always passed on an
    idle card; then `swift sft` went OOM after downloading the weights.
  - `services/vram.py` estimates the real terms: on 8 GB the official preset
    (batch 4, 16384) asks for 26 GB, and the dominant term is the **logits**
    (vocabulary of 151936 on hidden 1024), not the weights.
  - None of the three shipped presets fitted in 8 GB: added `gpu8`
    (batch 1, 8192, grad_accum 4 → ~5.4 GB, same effective batch).

- [ ] Run a pilot: 30–50 representative pages, protected gold set,
  first LoRA, error analysis, then scale to 150–300 pages.
  - The deterministic 30–50 page sampler is available and can be saved in the
    protocol; the Dataset Builder now offers `pilot_only` to generate an
    isolated snapshot from the saved sample (gold excluded). Still to be done
    with the real corpus: the first LoRA, the error analysis and scaling to
    150–300 pages. `scripts/prepare_pilot.py` automates the preparation and the
    preflight, but annotated data and a GPU of the user's remain necessary.

## P2 — Generalization beyond Historic Shipping Index and MonkeyOCRv2

- [x] Define a **core annotation schema** independent of the model.
  - Pages, regions, polygons/bboxes, reading order, transcriptions, logical
    tables, cells, merges, metadata, provenance and QA state.
  - Always keep source coordinates and rich data; do not save OTSL,
    ms-swift JSONL or prompts as the primary truth.

- [x] Introduce configurable **domain profiles**.
  - Initial `shipping-registers-1900s`: labels, colours, conventions, sampling,
    prompts, QA rules and preferred metrics.
  - Future profiles: registers, modern newspapers, manuscripts, invoices,
    forms, books, maps or technical documents.

- [x] Introduce **model adapters**.
  - Common contract: capabilities, input, export, training config, inference,
    checkpoint, metrics and hardware constraints.
  - First adapter: MonkeyOCRv2-Parsing/ms-swift/OTSL.
  - Do not assume that all models use prompts, 0–1000 coordinates, crops,
    OTSL or LoRA in the same way.

- [x] Separate export from the model.
  - Every snapshot can produce several exports: MonkeyOCRv2 JSONL, COCO/DocLayNet
    layout, ALTO/PAGE XML, HTML/CSV tables, internal JSON and future formats.
  - `internal`, COCO layout, PAGE XML, ALTO XML and HTML table exports available.
    Check: the same ground truth produces several views without altering the primary annotation.

- [x] Model/domain capability catalog.
  - Declare for every adapter: layout, text, tables, formulas, polygons,
    reading order, multilingual, local/remote inference and training.
  - The UI shows only the tools and exports supported by the chosen combination.

- [x] Design a plugin pipeline, not a monolith.
  - Internal interfaces for scanner, prelabeler, exporter, trainer, evaluator and
    inference provider.
  - Validated, versioned and portable YAML/JSON configurations.

- [x] Keep the initial focus.
  - Do not implement generic adapters before the Historic Shipping Index workflow is
    validated end to end; create only the boundaries and interfaces now.

## P3 — Tests, documentation and usability

- [x] Frontend tests for coordinates, merge/split, OTSL preview, autosave and
  the e2e path import → annotate → snapshot → training script.
  - Coordinates, merge/split, i18n structure and dictionary shape are
  covered; `scripts/e2e_smoke.sh` now checks Chromium rendering, the
  `/dataset` deep link and server health. `scripts/e2e_workflow.py` now covers the
  UI path scan → deterministic annotation → dataset snapshot →
  training preflight, including opening the table editor, a DOM change with
  the autosave debounce verified by the backend, and the OTSL preview.

- [x] Update the README with pilot protocol, GPU requirements, reproducibility,
  domain profiles and extension model through adapters.

## Recommended order

1. P0: crops, quoting, backend tests, atomic export.
2. Protocol, group splits, QA, preflight and dataset snapshot.
3. Guided queue, table editor on the image and tile pyramid.
4. Reproducible training, SSE and controlled pilot.
5. Evaluation that generates new annotation.
6. Prelabel/active learning.
7. Multi-domain/model adapters and profiles, using the already stabilized core.
