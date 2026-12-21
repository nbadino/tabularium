# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Researchers, archivists and digital humanists who work on historical sources with complex layouts
(multi-column pages, dense tables) and want structured text, and sometimes a parsing model
fine-tuned on their own corpus. The tool is open source and self-hosted, one instance per research
team: first start with administrator setup, login with sessions (HttpOnly cookie), global roles
(admin/editor/viewer), access to projects as owner or member, instance settings and user management
(creation, activation, password reset, deletion). Registration is closed by default and the admin
opens it from Settings; `TABULARIUM_AUTH=off` keeps a local single-user mode for those who do not
want a login.

## Product Purpose

Tabularium is a professional environment for producing structured text from images and documents.
The user picks a model and where to run it (local machine or remote provider), then uses the same
workflow to recognize a page or a whole archive, check and correct the results even with the GPU
off, and export them. It also registers pages (images/PDF) with metadata, guides very detailed
annotation (semantic blocks, tables with merged cells, reading order, transcription with
conventions), exports the dataset in the official format of each model's trainer, generates and
launches the training (LoRA or full) with live monitoring, and evaluates on unseen pages (TEDS,
CER/WER, layout IoU, reading order) to iterate.

Success = the owner of an archive can, alone, turn pages into reviewable and exportable results
and, when needed, produce a fine-tuned model, without knowing the provider's infrastructure or
touching JSONL, OTSL or training scripts by hand.

## Positioning

A guided end-to-end tool from scanned archive to fine-tuned model. Annotation is designed for
period layouts (tables with merged cells, "phantom" columns, multi-column reading order), export
strictly follows each model's official conventions (for MonkeyOCRv2: ms-swift JSONL, 0–1000
coordinates, OTSL checked against `otsl_to_html`), and training uses the scripts and
hyperparameters of the official repositories. MonkeyOCRv2-Parsing is the reference model and the
*Historic Shipping Index* the reference corpus; neither is a limit.

## Operating Context

- Cross-platform local web app (Windows/Linux/macOS): one FastAPI backend process serves the UI
  and orchestrates everything; annotation and export work everywhere.
- Training needs an NVIDIA GPU with CUDA, local (typically Linux) or rented. The models' official
  repositories stay external checkouts, never modified.
- Long annotation sessions on high-resolution scans: smooth zoom/pan, keyboard shortcuts,
  autosave, undo/redo, the project's rules always one click away.
- Real user data: no automatic destruction; every destructive operation needs an explicit
  confirmation.
- Project languages: documentation, comments, identifiers and logs in English; the interface in
  English, Italian and French.

## Capabilities and Constraints

- In use: projects and pages, annotation studio, tables and reading order, dataset builder,
  training center, evaluation and playground, pseudo-labeling, plus the self-hosted layer (initial
  setup, login, roles, instance settings, user management). The milestones are in
  [`docs/spec/80-roadmap.md`](docs/spec/80-roadmap.md).
- Bulk runs are saved page by page: they support original and reviewed results, export as
  searchable PDF, Markdown, text, CSV or JSON, retrying only the failed pages, and releasing the
  local server at the end. One model run uses the GPU at a time.
- Non-negotiable data conventions, from the official repositories: coordinates in source pixels in
  the database and in the model's own format only at export, tables in OTSL where the model wants
  it, official prompts. The facts are in
  [`docs/spec/10-official-conventions.md`](docs/spec/10-official-conventions.md).
- Taxonomy extensible per project: the canonical document labels plus newspaper classes
  ([`docs/spec/60-taxonomy.md`](docs/spec/60-taxonomy.md)).
- Backend without PyTorch: training and inference run in separate processes and environments; the
  dashboard never depends on a running training.
- Storage: SQLite + filesystem; no hard-coded paths (env var `TABULARIUM_ROOT`).
- Local inference **depends on the hardware, and Tabularium says so**: vLLM on Linux with an NVIDIA
  GPU, WSL2 on Windows, MLX on Apple Silicon for the models that have a port, ONNX Runtime for the
  Indra models. The UI gives the verdict per model, with the cause, instead of offering a command
  that fails, and Tabularium prepares the runtimes at first start. One module decides,
  `backend/app/services/hardware.py`; matrix and measurements are in
  [`docs/guide/local-inference.md`](docs/guide/local-inference.md).

## Brand Commitments

- Name: **Tabularium**, after the public archive where ancient Rome kept its records.
- The product is public and open source (MIT): naming, UX and documentation must hold up in front
  of an external audience.

## Evidence on Hand

- Technical source of truth: the code, then [`docs/spec/`](docs/spec/README.md); the working rules
  are in `AGENTS.md`.
- Local and GPU measurements: `benchmarks.md`. They mostly prove that protocols work, not the
  accuracy against gold pages. Claims about quality must come from an evaluation, never be
  invented.

## Product Principles

1. **Inference first, infrastructure second**: model and provider are configuration; recognition,
   review and export stay identical wherever they run.
2. **Faithful to upstream**: every data convention, prompt and format follows the model's official
   repository; when in doubt, check the source code, never approximate.
3. **Guided, not magic**: every manual correction is training data; the tool shows and teaches the
   conventions instead of hiding them.
4. **User data is sacred**: no automatic destruction, explicit confirmations, logs and replay
   always available.
5. **Works wherever people annotate**: data preparation is cross-platform; only training needs a
   dedicated GPU.
6. **Measured iteration**: every annotation → training → evaluation cycle produces metrics (TEDS,
   CER/WER, IoU) that guide the next one.
