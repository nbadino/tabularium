# Changelog

Notable changes to Tabularium. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- A rented Vast.ai GPU pauses itself after 30 minutes without work (or 15, 60, 120, never), also when
  the computer running Tabularium is off. It is never destroyed: the disk is kept, and still billed.
- Renting a Vast.ai GPU: the offers show the estimated cost of a two-hour session, downloads included,
  are sorted by it, and the cheapest one on a reliable, fast host is marked as recommended. Models that
  read faster on a CPU (Indra OCR) say that no GPU is needed.

### Changed
- The documentation lives at <https://tabularium-ocr.org/>; the old GitHub Pages address redirects there.
- The documentation site has a new home page and look, matching the app's About page.

### Removed
- **Unlimited-OCR v1 is gone, replaced by Unlimited-OCR-2.** The `unlimited-ocr` model
  (`baidu/Unlimited-OCR`) no longer appears in the model library, and its serving and training
  paths went with it: the local Docker image, the Apple Silicon (MLX) server, the Modal template
  and the ms-swift recipe. Unlimited-OCR-2 needs an NVIDIA GPU and has no Apple Silicon or Modal
  path. Stored references to the old model (active model, settings, saved models, custom models,
  past runs) stay in the database and keep their history; activating a saved model that points at
  it says that it is no longer available.

### Fixed
- PaddleOCR-VL reads pages from a model server protected by an API key (Modal or your own vLLM):
  the key was not passed on and the server answered 401.
- Unlimited-OCR-2: blocks without content (images excepted) and the model's placeholders
  (`[unreadable]`, `[non-text]`…) no longer become empty boxes in the Studio: a page where the
  model looped used to fill it with hundreds of them. Bare coordinate lines are dropped, and the
  `picture`/`img` labels are recognised.
- Changing the model on a rented Vast.ai GPU replaces a server protected by an API key: it was not
  recognised, and the new model found its port taken after the whole installation.
- Reading a whole document with Unlimited-OCR-2: a page the model returned empty is read again on
  its own instead of being saved as finished without blocks, and the upload of the pages may stall
  for two minutes instead of 10 seconds.
- Cloud GPU: a Vast.ai host that cannot start its container is reported with Vast's error and what to
  do, instead of staying "starting" while it is billed.
- The "verified" badge appears on the Vast.ai offers that are verified; it never did.
- Renting a Vast.ai GPU: the waiting times shown match the measured ones, and the start of the instance
  says that the preparation of the server follows.
- Modal: the API key, the serving settings and the fine-tuned checkpoint chosen in the app now reach the
  container. Before, the endpoint answered anyone who knew its address, and publishing a fine-tuned
  model served the base one. **Deploy again any Modal endpoint you already have.**
- MonkeyOCRv2 on Modal starts again: its image installed a video library built for CUDA 13 on CUDA 12.9.
- GLM-OCR installs again, on Vast.ai and on Modal: the recipe asked for a Transformers version that was
  never published, together with a vLLM that refuses it. It now installs 5.4.0, the first one with which the
  vendor's page service starts; that service now gives the server's API key to vLLM and waits for it to load.
  Large pages are no longer refused, and a page the model could not read gives an error instead of coming out empty.
- Qwen3-VL-8B on Modal uses an L40S GPU (about $2 an hour): on the L4 it ran out of memory and restarted
  for ever, while billing.
- MinerU2.5, GLM-OCR and TeleOCR read pages on Modal, through the same vendor service used on Vast.ai.
  Before, their server started but no page could be read. Pages that take longer than Modal's 150-second
  request limit are read too. **Deploy these endpoints again.**
- A server on Modal or Vast.ai starts also when its API key begins with a dash, and vLLM no longer writes the key
  in its log. On Vast.ai the key no longer shows in the process list, except with Unlimited-OCR-2.
- GLM-OCR starts on Vast.ai machines with 16 GB of RAM and a 12 GB GPU. vLLM prepared a dummy video that took 17 GB,
  and the system killed it; it also reserved GPU memory for texts eight times longer than the vendor asks for, and
  left too little to the vendor's layout model. A page whose layout fails now gives an error instead of coming out
  empty. The RAM check before the installation now reads the limit of the rented container, not the RAM of the whole
  machine. When the model server of GLM-OCR or MinerU2.5 stops, the setup fails at once instead of waiting up to 30
  minutes on a paid GPU.
- The Vast.ai panel no longer shows a server as ready after it stopped, for example when a paused GPU is started
  again: it says that the GPU must be prepared again. Indra OCR no longer looks failed while it starts.
- Qwen3-VL-8B warns, before you choose where to run it, that on dense pages it can return the text without the
  position of the blocks, and that those pages are refused.
- SSH tunnel startup now validates the host, user, port, and key path (restricted to the app's SSH key directory or
  `~/.ssh`) and passes `--` before `user@host`; Vast.ai server probing and provisioning reject control characters in
  API keys.
- OIDC discovery, token exchange, and userinfo requests now pin resolved IPs against DNS rebinding, block link-local
  and cloud metadata addresses and redirects, verify that the discovery `issuer` matches the configured one, and
  leave the stored OIDC secret untouched in the vault when a settings update fails validation.
- Modal's page-service front now rejects path traversal outside `/v1/`, enforces a bounded request body (64 MB by
  default) and finite upstream timeouts, and requires the `Bearer ` prefix on `/v1/models`.
- Replacing an installed local model with `--force` or `force=true` backs up the existing directory and restores it
  if renaming or writing state fails, instead of deleting it first.
- TeleOCR on Vast.ai checks its native sidecar during `ping()`, switching away from or reconfiguring
  `Unlimited-OCR-2` (SGLang) or `TeleOCR` on Vast.ai cleanly stops their running server or gateway, and saving an
  inference config with a non-profile provider such as `opencode` normalises the `legacy-active` profile row to
  `custom`.

## [0.10.0] - 2026-12-23

### Before upgrading
- The database moves to schema 31 (the search index and the API tokens). Tabularium copies it to `backups/` first;
  going back to 0.9.0 needs that copy.

### Added
- **Search in the text of a project** (`Search` tab): every recognised or corrected text, table
  cells included, whatever the accents and case. Quotation marks search an exact phrase, an option
  tolerates reading errors (one or two letters; numbers stay exact). Each result shows the passage
  with its place on the scan (the table row when its lines are known, otherwise the block) and opens
  the Studio on that block. `GET /api/projects/{id}/search`. The index lives in SQLite (FTS5) and
  follows every write; the first search after the upgrade indexes the existing text.
- **Pages to review, the most doubtful first** (`To review` tab): sums that do not add up and places
  where two models read something different, counted per page. The Studio follows that order. A page
  no check covers says so instead of showing zero. `GET /api/projects/{id}/review-queue`.
- **Tables gathered into one** (`Tables` tab): tables with the same columns across the project
  become a single one, tolerating reading errors in the headers; tables without a header that
  continue them can be included. Export to Excel or Parquet, with the file, page, table, row,
  verification and Studio link of every row. `GET /api/projects/{id}/table-series`. New
  dependencies: `openpyxl` and `pyarrow` (about 60 MB to download).
- **Import from a library (IIIF)** (*Add pages → From a library*): paste the manifest of a volume,
  see its pages and its rights, choose the pages. They download in the background, and importing the
  same manifest again fetches only what is missing. The rights statement and the address of every
  page are kept. Presentation 2 and 3, Image API 1 to 3; no login-protected images.
- **Prepare a deposit** (`Tables` tab): a ZIP for Zenodo or another data repository, with the tables
  in CSV and Parquet, the source pages, a column dictionary (Frictionless Data Package), a README, a
  `CITATION.cff` and checksums. It names the models, counts what a person verified, and says that no
  error rate was measured. No scans, user names or server addresses.
- **API tokens** (*Settings → Account*) and `clients/python/tabularium_client.py`, one file without
  dependencies, to read projects from Python; R needs only `httr2`. The export of a table also
  answers `format=csv`.

### Changed
- **About** sits next to Projects and Models in the header, and the language (IT · EN · FR) changes
  there with one click instead of from the account menu.

## [0.9.0] - 2026-12-22

### Before upgrading
- The database moves to schema 29. Tabularium copies it to `backups/` first; going back to 0.8.0
  needs that copy (see `docs/guide/upgrading.md`).
- PaddleOCR-VL needs its new weights: download the model again.
- A Modal endpoint now needs a Bearer key. Behind a proxy that rewrites `Host`, set
  `TABULARIUM_PUBLIC_URL`, or live updates stop.
- Drafts corrected before this release are not marked as corrected: tick *Verified* on them before
  using *Replace drafts*.

### Added
- **An About page** (`/about`, in the account menu and the command palette): the project, a plan of
  the workflow drawn as the logo, a printed table with its transcription whose sums are recomputed
  as you edit it, the structure of the app and the models per hardware. In English, Italian and
  French. `GET /api/models/support` returns the model rows, from the same derivation as the tables
  in the README and the docs (`services/model_support.py`).
- **OCRia-nano-1.5 (LlamaIndex, `llamaindex/OCRia-nano`)** joins the catalogue (experimental): an
  80 MB OCR pipeline (detection, recognition, layout, tables) that runs on the CPU alone. The
  Indra gateway serves it through LiteParse with a reader of its own
  (`scripts/cloud/ocria_nano_reader.py`), in `<root>/ocria-runtime`, which installs itself on first
  start. Local only, inference only. The models' licence is free for research and restricts
  commercial use; the Models page shows it.
- **PaddleOCR-VL: crop deformation correction** (`use_layout_deform`), new in the 1.8 pipeline and
  off by default, can be set in the model's workflow settings.
- **A home that says what to do next.** Projects opens on the page you last had in the Studio (or
  the project worked on most recently) with its scan, then lists every project with a cover, its
  progress (approved, to check, not read), the recognition in progress and the last activity. `/`
  leads there instead of jumping into the last project. `GET /api/projects` returns
  `approved_pages`, `to_check_pages`, `cover_page_id` and `last_activity_at`.
- **Drop pages to start.** Files or a folder dropped on the home create a project: confirm its
  name and they are uploaded to it.
- **A logo and a tab icon**: a table whose merged cells read as a T.
- **`tabularium recognition import-second-reading`** stores the table cells a second recognizer
  read differently (`doubts` in each page's result file) as a finished comparison between two
  models: the first reading against the same reading with the doubted cells as the second one read
  them. The Studio shows them as cells to check, with the other reading on right click. No page is
  written; verified pages, straightened pages, pages without doubts and pages another comparison
  already covers are left alone, and `--dry-run` shows the plan.
- **`tabularium recognition import`** stores results a model produced on another machine (one
  `<page id>.json` per page, as the Indra gateway returns them) through the prefill itself, as
  recognition runs with provider `import`: drafts are replaced, verified work stays, only pages in
  the chosen statuses are touched, a straightened page is skipped and `--dry-run` shows the plan.
- **The Lloyd's reader can return the whole page.** A whole-page package for `indra-lloyds` gives
  the gateway its own blocks (title, issue date, page number, letter range, section titles,
  adverts, text, table), which arrive in the project with those labels; it reads the text outside
  the table with the stock Indra models, passed with `--stock-model-dir`. Table-only packages
  keep working. The Indra runtime also installs rapidfuzz.
- **Indra · Lloyd's registers (`indra-lloyds`)** joins the catalogue (experimental): a recognizer
  fine-tuned on whole table lines of the *Lloyd's Shipping Index*, read by a pipeline of its own
  (page flattening, line finding, one reading per line, table assembled from column marks). It
  returns one table per page as OTSL and runs in the Indra gateway (`--line-reader`) on this
  machine only. Its package folder (`rec.onnx`, `meta.json`, `lloyds_lines.py`) is not on Hugging
  Face: `tabularium models import <folder> --adapter indra-lloyds` installs it, and the Models
  page says so instead of offering a download. A serve recipe can now be `local_only`, which
  keeps the model out of the rented-GPU lists.
- **Indra OCR (Datalab, `datalab-to/indra-ocr`)** joins the catalogue (experimental): a 7.3M-parameter
  OCR pipeline on ONNX Runtime (line detection, recognition in 80+ languages, layout and reading
  order) that needs no GPU. Tabularium runs the vendor's `indra_ocr` package behind a small gateway
  (`scripts/cloud/indra_native_gateway.py`, `/v1/models` + `/parse`) that returns the page's layout
  blocks, with tables as HTML. The same gateway serves the local machine on the new
  `onnxruntime` local runtime (CPU on Linux and Apple Silicon, CUDA via onnxruntime-gpu when an
  NVIDIA GPU is present; its venv installs itself under `<root>/indra-runtime` on first start), a
  rented Vast.ai GPU (recipe `indra-native`: no vLLM, onnxruntime-gpu 1.23.2 on CUDA 12, weights
  pinned to the `v1.1.0` tag) and a server started by hand (manual endpoint). Settings: device,
  threads per page, pages in parallel, math as LaTeX. Inference only: the vendor publishes no
  training code, and there is no Modal template.
- **Sending a folder again only adds what is missing.** Every page now stores the SHA-256 and
  size of its source file (migration 27). An upload, a zip import or an archive scan skips a file
  whose content is already a page of the project, deletes the redundant uploaded copy and lists
  it in the report ("N files already in the project, skipped"). Existing pages are hashed by a
  background backfill at start-up; until it reaches a page, a same-name, same-size page is
  hashed on the spot, so the check is exact from the first upload.
- **Check folder** (project page, *Add pages*): compares a folder with the project by name and
  size without sending anything, lists the files still missing and uploads just those
  (`POST /api/projects/{id}/import-upload/check`). A folder import does the same check first.

### Changed
- **Gemini 4 Carbon** works under the Gemini adapter: give its id (`gemini-4-carbon`) with a
  pay-as-you-go OpenCode or Google endpoint. On Google's own API a saved `gemini-4-argon`, retired
  on 15 December 2026, becomes Carbon. OpenCode Go does not include Carbon and keeps Argon, which
  stays the default.
- **Indra OCR moves to `indra-ocr` 1.3.1 and the `v1.2.0` models**: on 16 approved Lloyd's pages
  the table cells read entirely right go from 7% to 25%. Math as LaTeX is on by default, as in the
  vendor's package; a saved setting keeps its value. The models must be downloaded again (a folder
  holding `v1.1.0` is reported as not installed) and the runtime updates itself on the next start.
  The licence of the new weights limits free commercial use to $5M of revenue or funding (it was
  $20M).
- **Dependencies**: Univer 1.5, Recharts 3 and `huggingface-hub` 2.4, with the minor updates of
  the Python and npm groups. NumPy keeps its `>=2` floor: 2.5 has no build for Python 3.11.
- **PaddleOCR-VL moves from 1.6 to 1.8**: new weights, PP-DocLayoutV4 and the `v1.8` pipeline, on
  this machine (the MLX weights are now the 8-bit ones), on rented GPUs and on Modal. The weights
  must be downloaded again: a folder holding 1.6 is reported as not installed, and nothing is
  deleted until the new download replaces it. The Paddle runtime updates itself to PaddleOCR 3.8 on
  the next start. A training run now records the base model it used, and a LoRA trained on 1.6 is
  still merged into 1.6.
- **One header row instead of two**: the name, Projects and Models, search and the menu share it.
- **Pillow 13** (`pillow>=13,<14`) replaces Pillow 12, which has known security advisories. Run
  `scripts/setup_backend.sh` again to update an existing environment.
- **The documentation is in English and matches the code again**: `DESIGN.md` and `PRODUCT.md`
  describe the current interface, and the design notes, backlog and benchmark log are translated.
- **Code comments, script messages and test names are in English**, like the documentation. The
  phases of a rented GPU's setup are read from the new English log; a log written by an earlier
  setup is still recognised.
- **Server messages without a translation are in English** instead of Italian: errors from rented
  GPUs, training, model servers and settings. Messages translated into Italian, English and
  French still follow the interface language.
- **The model tables in the README and `docs/models.md` are generated from the code**
  (`python scripts/surfaces.py --update-docs`); `--check` fails when they, or the surface matrix,
  are out of date.
- **Large folder uploads survive a failed batch.** A batch that hits a network error, a
  Cloudflare 52x, a timeout or a busy database is sent again (four retries over about a minute);
  one that still fails is named in the report and the rest of the folder goes on. Retrying is
  safe because the server skips what it already has. The page shows how many files were sent.
- **Pages are listed in file-name order** (natural: `_9` before `_10`) on the project page,
  ignoring the old `000000_` upload counter, and folders are uploaded in that order. New uploads
  keep their own file name on disk instead of the counter prefix.
- **The Studio's code is split by responsibility**, with no change in what it does: saving,
  navigation, recognition, tables, comparison and approval each have their own file, and the page
  has tests of its own for the gestures that could lose work.
- Uploaded files are copied to disk in 1 MB chunks instead of being read whole into memory.
- **PDF pages work out of the box**: `pypdfium2` is now installed with Tabularium.
- **A recognition interrupted by a restart goes on by itself** with the pages it had not read. The
  page in hand is marked failed and can be retried, a paused session stays paused, and a document
  read as a whole still has to be started again.
- **A folder sent from the browser keeps its subfolders** in the page names.

### Fixed
- **Every page of a multi-page TIFF is imported.** Only the first one was, without a word. A TIFF in
  a folder on the server is never rewritten: the report says that its other pages were left out.
- **An expired session no longer loses what you were typing**: the login covers the page and gives
  it back.
- **A training run that outlives a restart can be followed and stopped**, and one that died with it
  is recorded as failed, with the reason, instead of running for ever.
- *Replace drafts* no longer puts a second copy of a block over one you had verified.
- The Modal, RunPod and manual panels save an endpoint only when it answers; a failed test was
  ignored.
- A local model that crashes while starting keeps showing the reason until the next start.
- The training page shows why a run failed and why its checks could not run, no longer says that a
  model is ready when its preparation failed, and offers to resume only runs with a checkpoint.
- A status menu lists only the statuses that can be set by hand, and a refused change goes back.
- Dropping a file beside the drop area no longer replaces the app with the file, and dragging a
  thumbnail no longer uploads it.
- The dataset page says when pages changed after the dataset was built.
- With a single administrator, the roles of the other users can be changed again. A wrong current
  password no longer signs you out, and signing in with SSO ends a forced password change.
- Import errors no longer show server paths and follow the interface language. The advice about a
  running training appears only for training. Recent activity keeps the name of deleted users.
- A custom model with an invalid repository, context length or GPU share is refused.
- The Paddle dataset counts layout pages instead of blocks, and links to the ms-swift guides work.
- Stopping a local training ends the trainer too, a stopped run is no longer reported as failed,
  and a second run cannot start while one is running.
- Undo after deleting a block in the Studio restores it, table grid included.
- "Replace drafts" keeps drafts you corrected, even if not ticked Verified (schema 29).
- The "complete data" JSON export includes tables; the raw CSV, Markdown and text do too.
- Removing a custom model asks before deleting its weights.
- Text typed just before closing the tab, or still in an open table cell, is no longer lost.
- Building a dataset from a selection with no samples leaves the existing one untouched.
- Remote cleanup of a run with no local weights needs an explicit confirmation.
- **A recognition stops after 10 pages in a row fail with the same error**, instead of spending
  the whole document on a dead endpoint. The pages left are marked failed with the reason, and
  *Retry* sends them again. A busy gateway (429, 503) does not count.
- A checkpoint preparation that ended while its status was being read could be recorded as failed.
- An evaluation is saved to disk before it is shown as ended, so a restart right after keeps it.
- `PUT /api/projects/{id}/members/{user_id}` no longer wants the user id in the body too.
- **Undo in the Studio takes back the last thing done.** Canvas and drafts had a history each, so
  the button could revert a draft's text instead of the box drawn after it, and Ctrl+Z ignored the
  drafts. There is now one history for both, and any new edit clears *Redo*.
- Saving a draft no longer empties the canvas's undo: the live echo of one's own save could arrive
  before the answer, and was taken for a colleague's change.
- Undoing a correction on a draft that was then discarded no longer writes to a block that does not
  exist: that write kept failing and the page could not be left.
- The deletion notice goes away as soon as something else is done: its *Undo* would have taken back
  the later edit.
- **Undoing a deletion in the Studio no longer ends in a false conflict.** Once the autosave had
  run, the restored block carried an id the server had already removed: the page reported a change
  by another user, refused every later save, and reloading lost the block. A restored table also
  gets its grid back, with the verified cells, and *Redo* stays available after an autosave.
- Pages sent back for review no longer count as approved in fine-tuning, dataset and evaluation.
- The evaluation page goes by any finished training run, as the server does, not by the latest one.
- The Studio names a fine-tuned model by its run instead of its path on the server, the page list
  shows long file names whole, and the deletion notice says *Undo* instead of *Cancel*.
- The Models page no longer announces a download for a checkpoint already on this machine, nor vLLM
  for models that run on ONNX Runtime.
- The project selector no longer shows the first project when the open one does not exist, and the
  recognition page fits a phone screen in Italian and French.
- **Configuring one cloud provider no longer touches another.** With a Vast.ai tunnel open, opening
  the Modal, RunPod or manual step could make the Vast.ai server the active configuration again.
  Only the chosen provider is now queried.
- **A manual endpoint that cannot be saved says why.** The error was recorded but never shown.
- **Importing a second reading** no longer refuses a page whose second recognizer read text
  where the first reading has a merged cell, or one column more: the second reading gets that
  cell (the merge is split, the table widened) and the page gets its comparison.
- **Importing results no longer re-guesses tables from the pixels.** `tabularium recognition import`
  ran the geometric "does this look like a table?" check on every imported Text block: about a
  second per block, which made 15,510 pages take hours, and it could have relabelled what the
  model had already labelled. The check now honours `table_promote` everywhere and an import turns
  it off. Running an interrupted import again resumes it: pages it already wrote are skipped
  (`--again` writes them once more).
- **The model list opens on the whole catalogue.** With one model installed on the server the
  picker opened on "Run on this computer (1)", so the remote and fine-tuned models looked
  deleted. The filter is now applied only when chosen.
- **Projects larger than 10,000 pages are listed in full.** The page list had a hidden cap of
  10,000: on a 14,759-page project the Studio showed "1 of 10000" and the other pages could not
  be reached. The list now has no cap unless the caller asks for one.
- **Opening a page in the Studio no longer stalls the server.** Each block crop decoded the whole
  page image again (a 12 MB TIFF, ~0.25 s), and a page has hundreds of blocks; the decoded page is
  now kept for the last few pages and shared by its crops. 40 crops at once: 3.9 s → 0.9 s, and
  other requests meanwhile 1.3 s → 0.2 s.
- **Faster page list.** Items no longer carry `abs_path`, the query reads only the listed columns,
  the JSON is written without per-item validation, and an `ETag` turns an unchanged list into a
  304. During an import the project page fetches only the new pages (`after_id`) instead of the
  whole list every 3 seconds.
- **Sum checks survive a restart.** The per-table results of `sum-failures` are saved under
  `<root>/cache/`, so the first Studio opening after a restart or deploy no longer recomputes every
  table (~6–9 s of CPU during which other requests waited); concurrent requests compute once.
- The Studio requests a page's blocks together with its preview image instead of after it.
- **A register cut into side-by-side halves is read as one table.** On curved pages of bound
  volumes PP-DocLayoutV3 split one borderless register into a left half (often in stacked pieces
  too narrow for the stacked-table repair) and a right half, so Xiaomi-OCR-0 read fragments that
  no longer lined up. Adjacent `table` boxes at least a fifth of the page tall are now joined, and
  pieces lying inside the union are absorbed; a narrow strip of the facing page at the edge stays
  out.

### Security
- Deactivating an account or resetting its password revokes a pending invitation link, and an
  administrator can no longer invite themselves.
- Restoring a backup signs everyone out and voids invitation links.
- A Modal endpoint can no longer be deployed without a Bearer key.
- The benchmark validates endpoint URLs like Evaluate does.
- The live channel refuses WebSocket connections from another origin. Behind a proxy that
  rewrites `Host`, set `TABULARIUM_PUBLIC_URL`.

## [0.8.0] - 2026-11-22

### Added
- **Fine-tune the PP-DocLayoutV3 layout detector on a project's pages** (experimental). A new
  Training Center recipe, `pp-doclayoutv3` (PaddleX `release/3.7`), trains the detector behind
  Xiaomi-OCR-0's region mode from the approved snapshot's layout family, written as a PaddleX
  layout-analysis dataset (COCOInstSegDataset + `read_order`, the 25 PP-DocLayoutV3 categories;
  `Issue-date` trains as `header`, `Advertisement` as `text`). The run evaluates the official weights
  and the trained ones on the same val split with the vendor metric. Locally it needs
  `TABULARIUM_PADDLEX_DIR` (CPU allowed, except on Apple Silicon where training diverges); one-click uses the new `tabularium-train-layout:layout-v1`
  image. Xiaomi-OCR-0's new *Layout model* setting picks the official weights (default) or a
  trained run.
- **`tabularium restore <archive> --replace` puts a full backup back.** With the app stopped it
  swaps the data folder for the archive's, moving the current one next to it
  (`<data>.pre-restore-<time>/`, never deleted), carries this computer's model runtimes and
  caches over, installs the archive's vault key in `.env` (the old one kept aside) and rewrites
  the stored paths. It refuses an archive from a newer release and entries outside `data/`/`.env`.
- **`tabularium backup --runs ID,…`** keeps the checkpoints of those training runs only, so a
  server moves to a laptop with the model that matters; the other runs keep logs and metrics. The
  backup now lists the paths outside the data folder that the archive does not carry.
- **One-click training scores the new checkpoint on the gold set on the same GPU.** After the
  remote merge and before the download and the GPU release, a Xiaomi-OCR-0 run reads the
  project's approved gold tables with the merged model (training crops, training prompt and image
  bounds, greedy, 12,288 new tokens; truncated or unparsable output scores zero), in the fixed
  `tabularium-eval-xiaomi:v1` environment (torch 2.14.0, transformers 5.17.0; digest and measured
  versions recorded). Per-table and aggregate metrics (exact cells, CER, header structure,
  missing/extra rows) are stored in the run and shown next to the loss and in *Compare runs*. On by
  default, with a time cap (60 min); `gold_eval: false` skips it. An evaluation failure is
  recorded and never stops the model from being prepared. This removes the separate eval rental.
  `evaluate.table_metrics` now also reports row-aligned exact cells, CER, missing/extra rows and
  header structure.
- **One-click training replaces a Vast.ai host that does not start.** While waiting for SSH the job
  polls the instance; a container error in Vast's `status_msg` (e.g. "Error response from daemon:
  failed to create task for container", seen on prod with two A100 SXM4 rentals stuck in `created`
  for 20+ minutes until cancelled by hand), or 10 minutes stuck in `created`/`offline`, deletes the
  instance and rents the next offer on another machine, up to 3 hosts, with an explicit message.
  Failed hosts are listed in the job (`failed_hosts`). Hosts that failed or were cancelled before
  training are now skipped for 24 h by `machine_id`, not only by offer id: the second prod job had
  picked another GPU slot of the same machine.
- **Verified hosts only.** `POST /training/auto` accepts `verified_only` (stored in the job), with a
  *Verified hosts only* toggle next to *Datacenter only*.
- **Structure guard for model tables.** A fine-tuned model's OTSL can no longer break a page's
  columns unnoticed: before a model grid is stored, `domain/table_guard.py` folds a column split by
  a broken printed header ("Gr ss" read as "Gr" | "as") into its neighbour, and realigns a row
  where the model inserted an empty cell or glued the flag to the vessel name. Both repairs only
  move existing text, only fire when the domain profile's column types confirm the row fits
  better, and skip ambiguous rows. Every repair is listed on the grid (`structure_repairs`, shown as
  "Structure repairs: n" in the table editor) and counted in the prefill summary. On by default for
  the `shipping-registers-1900s` profile, which now declares its column types; switchable per
  project (`GET/PUT /api/projects/{id}/table-guard`, advanced settings → Table schema). On the
  Lloyd's gold set: Xiaomi-OCR-0 LoRA v2 81.3% → 92.4% exact cells, v3 86.2% → 89.7%, no page worse.
- **Rent only Vast.ai datacenter hosts.** A *Datacenter only* toggle next to the one-click
  training budget (and *Datacenter hosts only* in the Vast.ai serving panel) restricts the search
  to datacenter (Secure Cloud) hosts: Vast's `datacenter` filter plus a local `hosting_type` check,
  and a rent-time check that refuses a community host. When none fits the budget the job fails
  with "no datacenter Vast.ai offer under $X/h" instead of falling back to community hosts, whose
  dropped SSH sessions, exited containers and 84 KB/s downloads (on a host advertising 3.9 Gb/s)
  cost real runs. `datacenter_only` is accepted by `POST /training/auto` (and stored in the job),
  `/system/cloud/vast/offers`, `/rent` and `/rent-training`.
- **Evaluation image for Xiaomi-OCR-0** (`ghcr.io/nbadino/tabularium-eval-xiaomi:v1`, `docker/eval-xiaomi`): the qwen training image plus `/root/eval-env` with the exact stack the gold evaluations are scored with (torch 2.14.0, torchvision 0.29.0, transformers 5.17.0, accelerate, peft). A rented GPU is ready in minutes instead of reinstalling ~3 GB from PyPI (observed at ~3 MB/s on Vast hosts) on every rental. Built by the `eval-image` workflow on main.
- **An approved page can be reopened for correction.** The page's reviewer or a project manager
  sends it back from the page work panel with a required note (`POST /api/pages/{id}/work/reopen`):
  it moves to *Changes requested*, the annotator corrects and resubmits, and the reviewer approves
  again. The reopening is recorded in the audit log (`page.reopened`) and in the page's review
  history. Before, the only way was to reassign the page to someone else and back.
- **Xiaomi-OCR-0 can be fine-tuned (experimental).** Xiaomi publishes no training code, but the
  checkpoint is a stock Qwen3.5, which ms-swift supports as `qwen3_5` since 4.0.0. The recipe
  follows ms-swift's Qwen3.5 Best Practice (LoRA 1e-4 r8/α32, full 1e-5), trains text, tables and
  formulas on the vendor's own task prompts with OTSL tables (merged header cells included), and
  keeps image tokens within the model's serving bounds (64–4096). One-click training uses the
  `qwen` environment. It stays `experimental` until a real run.

### Changed
- The Paddle export's layout view (`build-paddle`) is now the PaddleX layout-analysis format:
  `annotations/instance_{train,val}.json`, `images_mask/`, `file_name` relative to `images/`, the
  25 PP-DocLayoutV3 categories (manifest `paddlex-layout-ppocr-rec-v2`). The old
  `layout_{train,val}.json` with project labels as categories is no longer written.
- **MinerU2.5's training evidence is on record.** A fresh search found the vendor's
  `mineru_sft_code.zip` (the `run_mineru.py sft` wrapper the lesson requires) in no public source;
  the only public `run_mineru.py` is an unmerged lesson edition that swaps it for plain `swift sft`,
  which is not adopted. The recipe stays `planned`, says the lesson targets the 2509 checkpoint
  rather than Pro 2605, and names the zip as what would unblock it.
- **TeleOCR says why it cannot be trained.** Besides the missing vendor code, its weights are a
  Qwen2.5-VL vision tower with a Qwen3 decoder, which ms-swift's `qwen2_5_vl` cannot load; the
  recipe now states this instead of only "no training code".
- **TeleOCR's training evidence is on record.** A fresh search of the vendor's repository, issues,
  HF card and paper found no fine-tuning path; the recipe now cites the paper's stage
  hyperparameters, the authors' structure-first table scheme (issue #11) and what a custom
  ms-swift registration would need, so the choice to build one is explicit.

- **A consensus model reads four pages at once.** One page at a time left Gemini at about a page a
  minute, 11 hours for the 560 Lloyd's pages. Each model now keeps `PAGES_IN_PARALLEL` (4) requests
  in flight, each worker with its own client; the stop rule still counts the model's failures.

### Fixed
- **Frontend UX and workflow polish across the entire app (99 audit findings).** Added a loading
  fallback and IT/EN/FR language switcher on auth pages, `Ctrl+K`/`⌘K` palette scoping, ZIP/collection/
  project-sharing clarity, localized Playground validation errors, Annotation Studio shortcut help,
  sidebar filters, inline transcription rules, and vertical stacked mobile layout (`< 768px`).
  Table Workspace now auto-verifies manually edited cells, separates merge/unmerge buttons, shows
  clean page filenames without `#blockId` or 404 lookups; Fine-tuning adds dataset deletion (`DELETE
  /api/projects/{id}/datasets`), overwrite confirmations, and explicit failed/unreachable benchmark
  target reporting; Settings, Models Hub, and Users align tables, enforce non-admin/viewer guards,
  and unify IT/EN/FR translations.
- **A fine-tuned model on a Mac serves its own weights.** A model registered from a training run
  inherited its base's MLX checkpoint, so on Apple Silicon a Xiaomi-OCR-0 fine-tune was served
  with the vendor's weights under its own name. It now serves the run's merged checkpoint with
  `mlx-vlm`; an unmerged LoRA, or a base whose MLX checkpoint is a separate port (PaddleOCR-VL,
  Qwen3-VL 4-bit), declares that it has no MLX path instead.
- **A local model server answers behind a network proxy.** Python sent the app's calls to its own
  servers on `127.0.0.1` through the macOS/Windows system proxy when that proxy had no
  `localhost` exception, so a local MLX server stayed "loading" and recognition failed. The app
  now adds the loopback hosts to `no_proxy` at start, after copying the system proxy to the
  environment so downloads still use it.
- A fine-tuned model follows a moved data folder: `custom_models.source_path` is rewritten
  with the other stored paths, instead of pointing at the old machine's checkpoint.
- **A transient SSH timeout no longer fails a finished training.** After a Vast run trained to the
  end and its checkpoints were downloaded, the single 20 s SSH read of the remote artifact manifest
  timed out, the run was marked failed, the instance destroyed and the model stranded. The rsync
  and the manifest read are now retried with backoff (the read with a 60 s timeout); if the
  manifest stays unreachable after a completed download the run finishes with a warning, while a
  checksum mismatch still fails it. `run.json` records the training exit code and download outcome
  under `post_training`. A run already failed this way can be recovered with
  `POST /api/projects/{id}/training/recover`, which re-verifies the local checkpoints, keeps the old
  error under `recovery`, and then prepares the checkpoint as for any finished run.
- **Vast never rents an NVIDIA CMP mining card.** A one-click Xiaomi-OCR-0 training on 2026-11-16
  rented a "CMP 170HX" (instance 60981030): a GA100 mining card with no display outputs, a narrowed
  PCIe link and throttled FP16 throughput, which met every numeric filter (sm_8.0, x86, CUDA 13.3,
  64 GB) and was the cheapest offer. The shared offer filter now drops `CMP <n>HX` cards and renting
  one is refused with a localised reason, for training and serving. `POST /training/auto` also
  accepts an optional `gpu_name` to pin one GPU model.
- **Training says when the dataset snapshot is older than the pages.** One-click training used
  the 13:29 snapshot (124 pages) while 134 eligible pages had been approved or corrected after it,
  without a word. The training preflight now reports `dataset.stale` with a warning when an
  eligible page was approved, reviewed or edited after the build, or the eligible page count
  differs; the one-click Vast start refuses it unless confirmed (`allow_stale_dataset`), and the UI
  asks before renting.
- **The training loss chart stays filled for ms-swift 4.x runs.** ms-swift ≥ 4.3 logs every value
  as a quoted string (`'loss': '0.0542'`), and the log parser only accepted bare numbers, so the
  status kept the step counter but dropped loss, eval loss and learning rate: the "Training
  metrics" and "Validation loss" charts were empty while the log showed the losses. Every known
  key (loss, eval_loss, learning_rate, grad_norm, token_acc, eval_token_acc, epoch, memory) now
  accepts both shapes, and an eval line without a step counter (LLaMA-Factory) is kept too.
- **A Vast listing error is never read as an empty account.** Vast's v0 instance collection
  (`GET /api/v0/instances/`, with or without `?owner=me`) now answers 410 Gone with no `instances`
  key. Tabularium already listed through the paginated `GET /api/v1/instances/` (vast-cli
  `show_instances`), but fell back to the gone v0 collection whenever v1 failed, and read any body
  without a recognised list as "no instances": a complete, empty inventory that closes every open
  `cloud_resource` row and fails every running auto-training job. Now the listing reads only
  vast-cli's shape (`instances`, `next_token`, `total_instances`, ordered by id), has no v0
  fallback, and raises on any HTTP error or other body; fewer rows than `total_instances` is an
  incomplete inventory that closes nothing. Auto-training checks its own GPU with the
  per-instance `GET /api/v0/instances/{id}/?owner=me` (vast-cli `show_instance`): only
  `instances: null` means gone, and a failed lookup leaves the job as it is. The cloud panel's
  instance detail no longer records a "running" cost row for an instance Vast does not have.
- **A background Vast lookup no longer opens a cost row for instances Tabularium did not rent.**
  The end of a one-click training confirms the GPU deletion with a full account listing, and that
  listing recorded every instance it saw, so an instance rented outside Tabularium got a
  `cloud_resource` row left `running` with no owner that nothing would ever close (prod row 43).
  Auto-training polling, the destroy check and the startup reconcile now only refresh and close
  known rows; only the cloud panel, which lists the account on every refresh, adopts new ones.
- **Vast.ai never offers or rents an ARM host.** One-click PaddleOCR-VL training rented a GB10
  (NVIDIA DGX Spark: arm64 Grace CPU, unified memory, sm_12.1) for an amd64-only image; it never
  left `loading`. Every Vast search now asks for `cpu_arch = amd64` and also drops arm64 offers
  locally, the rent button and the one-click job refuse one with a localised reason, an unknown or
  zero `gpu_ram` no longer passes a VRAM minimum, and images built on CUDA < 12.8 (PaddleOCR-VL and
  the torch 2.6 profiles) are no longer matched with Blackwell GPUs. VRAM minimums use vast-cli's
  GB → MB factor (1000, was 1024).
- **A destroyed Vast instance no longer stays "running" in the jobs table.** Deleting an
  instance (auto-training cancel and cleanup, the cloud panel) never closed its `cloud_resource`
  row: auto-training did not record the delete at all, and the panel recorded the raw verb
  `delete`, which the row read as still open. Every start/stop/delete now records its state in
  the control call itself, a complete Vast listing closes the rows of instances the account no
  longer has (`closed_reason`, ended at the last heartbeat), and startup runs that listing, so
  stale rows heal on the next deploy. An unreachable provider or a truncated listing closes
  nothing.
- **A busy model gateway no longer stops a consensus model.** Gemini behind the OpenCode gateway
  answered `429 RESOURCE_EXHAUSTED` ("overloaded, try again later") three times in seven seconds,
  which the stop rule read as "out of credits" and failed all 549 pages left of a Lloyd's run.
  Rate-limit and overload answers (429, 503) now send the same page again after growing waits
  (15 s up to 10 min, about 45 min in all) before the page counts as failed.
- **A restart resumes the consensus runs it interrupted.** A deploy or crash used to fail every
  page still in the queue and leave the run to be started again by hand. The run now carries on
  with its owner's keys; the finished outputs are kept and only the lost request is sent again.
- **Page-break continuations reach the exports.** Unlimited-OCR 2 marks a paragraph or table that
  goes on to the next page (`cross_`/`append_`), and the model does so on the real book (page 41's
  last paragraph, page 42's first), but the page pipeline rebuilt its items without the mark: the
  first live run stored none on 83 pages, so the Markdown export could not join the pieces. The
  mark is now kept, checked by a test that runs the real page pipeline.
- **A whole-document run no longer exhausts the Tabularium host.** The first live run sent 333 pages
  in one request: the server decoded them all at once (4.7 GB) and the OOM killer stopped it, making
  the web app crawl and answer Cloudflare 524. Requests are now sized as the vendor's `infer.py`
  does (the output gets all the context the pages leave, `context - prompt - 700`) on how many pages
  the model can also write, from per-page prompt and output estimates refitted after every request
  from the usage the server reports; at most 48 pages per request; pages are opened, encoded and
  closed one at a time (150 MB peak for 12 pages on the live server); a request that breaks before
  any output is retried with half the pages instead of falling back to page by page. Pages are sent
  lossless, as the model card does (the original file, or PNG), no longer re-encoded as JPEG.
- **Unlimited-OCR 2 is no longer driven as Unlimited-OCR 1.** The served name "Unlimited-OCR-2"
  contains "unlimited-ocr", the alias of version 1, which came first; and the guess from the name won
  over the adapter saved with the configuration. A recognition would have used version 1's prompt,
  parser and page-by-page path. Version 2 now has its own alias, checked first, and the saved adapter
  wins over any guess.
- **Unlimited-OCR 2 can be set up on a rented Vast.ai GPU.** The setup script's preflight demanded a
  preinstalled `vllm` whenever a recipe installs none, which is also true of SGLang recipes:
  Unlimited-OCR 2 stopped before its SGLang install. The check now applies to dedicated vLLM images
  only, the liveness probe recognises `sglang.launch_server` (it would have declared a loading
  SGLang server dead), and the log says "Avvio SGLang".
- **GPUs in mainland China are no longer offered.** From an RTX 4090 in Zhejiang, huggingface.co
  resolved to unrelated addresses, so no weights could ever be downloaded. Such offers are left out
  of the search and refused at rent, and a failed network preflight now says what to do.
- **A GPU that cannot run the chosen model can no longer be rented.** Offers searched before the
  model's requirements had loaded fell back to compute capability 7.5, and a Quadro RTX 6000
  (sm_7.5) was rented for Unlimited-OCR 2 (sm_8.0). The search now waits for the requirements, the
  offer list is cleared when the model changes, and the server refuses to rent an offer whose
  compute capability or CUDA driver is below the model's recipe, saying why.
- **Pinning a Vast instance's host key works where `ssh-keyscan` is refused.** Some hosts close
  `ssh-keyscan` connections while a real ssh client gets through (an RTX 4090 instance did), so
  *Prepare the server* failed with an HTML 502. The key is now taken from a real handshake when the
  scan returns nothing, and the endpoint answers 424 so its reason is shown.
- **A Vast.ai setup followed after a reload no longer looks stuck.** The wizard resumes following a
  setup from what the browser remembered, skipping the step that pins the instance's SSH host key:
  every log read then failed "Host key verification failed", shown as Cloudflare's HTML 502 page.
  The log read now pins an endpoint with no known key (a known key that differs still fails), and
  its errors come back as 424 so the real reason reaches the wizard.
- **A remembered Vast.ai setup on a destroyed instance is forgotten.** The wizard kept following
  the setup of yesterday's GPU (destroyed, "Connection refused") and showed *starting setup* on the
  new one, which was never prepared. Once the account's instances are listed, a remembered setup
  whose instance is gone is dropped, and one whose instance moved to another SSH endpoint follows it.
- **TeleOCR on Vast.ai now finishes "Link to Tabularium".** Its recipe runs only the vendor's
  sidecar, with no OpenAI-compatible server on the instance, but the tunnel check asked `/v1/models`
  and waited forever at "Tunnel open: checking the model…". The check now names the model and the
  provider, and for a recipe that serves only its sidecar it waits for the sidecar's `/health` to
  report `ready`. The saved profile also keeps the Vast provider, so recognition reaches the sidecar.
- **Models this server cannot run are marked so, automatically.** The server checks its own
  hardware: on a CPU without AVX2 (needed by PaddlePaddle 3), PaddleOCR-VL and Xiaomi OCR, whose
  official pipeline runs Paddle on the Tabularium machine even with a remote GPU, are greyed out in
  the model picker with the reason, no runtime install is attempted, and a recognition with one of
  them is refused before any page is queued (it used to fail every page of the document).
- **PaddleOCR-VL on a remote GPU no longer fails every page.** The official path runs the
  Paddle pipeline (layout detection and parser) on the Tabularium machine even when the model is
  served elsewhere, but its runtime was installed only when the model was downloaded or served
  locally: with a rented GPU behind a tunnel each page failed with "runtime PaddleOCR non
  disponibile". The first page now installs the runtime (once, the other pages wait for it).
- **A CPU that cannot run PaddlePaddle 3 is named, not reported as "no detail".** The PaddlePaddle
  3 x86-64 wheels need AVX2 and there is no build without it: on an older CPU (e.g. Xeon E5 v2)
  the official PaddleOCR path died with an illegal instruction and every page said "nessun
  dettaglio dal runtime". Tabularium now checks the CPU first and says so, explains an illegal
  instruction when it happens anyway, and tries the runtime install once per process instead of
  on every page.

### Added
- **Unlimited-OCR 2 reads a book as one document.** As its model card says, the pages go to the
  model together, in book order, so it uses the context across pages; blocks that continue on the
  next page (`cross_`/`append_`) are kept, and the Markdown export joins a paragraph or a table
  split by a page break (repeated table headers dropped, words hyphenated at the break rejoined).
  A request must fit the context the server serves (read from the server: 131,072 tokens with the
  vendor's recipe), so a long book goes out as the longest runs of consecutive pages that fit, with
  the vendor's budget (30% of the context for the output) and its refit when the server reports the
  prompt is too long; each page is saved as soon as its output closes, and the next request starts
  at the first unfinished page. The recognition form offers *Read as one document* only for models
  that support it (on by default), and the results say when a run was done that way.
- **Searchable PDF and Markdown exports.** A recognition's results now have an *Export* panel
  of their own: pick the format, pick the text (with your corrections, or as the model produced
  it), download. The searchable PDF puts the recognised text, invisible, over each scanned page,
  so any PDF reader can search, select and copy it where it is printed (block lines and table
  cells are placed on their boxes); it is written page by page, so a long document starts
  downloading at once. Markdown turns titles, headings, list items, formulas and tables (the
  saved grid, or the model's HTML) into Markdown, with a comment marking each page. Files are
  named after the source document (`volume.pdf`, `volume.md`, `volume-raw.md`), and the panel
  remembers the last format. No new dependency: the PDF writer and its glyphless font are part
  of Tabularium.
- **Each user runs saved models on their own API key.** A saved model (a Recognition engine and a
  model in comparisons) no longer carries the key of the administrator who saved it for everyone:
  each user adds their own key under Recognition › Model comparison › Saved models (stored
  encrypted, never shown back to anyone, administrators included), and a recognition or comparison
  uses the key of the user who starts it (a retry, of whoever retries). A model you have no key
  for cannot be picked and says where to add one; nothing falls back to someone else's key or to
  the OpenCode key of the server. Migration 26 adds `user_model_keys` and moves each saved
  model's key to the administrator who saved it. The active model (Models page) stays the
  instance's shared model, with its own key, and the page now says so.
- **The Studio follows the comparison in progress.** A page waiting in a running comparison
  shows each model's state (reading this page, queued, read) with a spinner and updates by
  itself, instead of the failure of an older, interrupted run.
- **Model comparison decisions are shared, with a history you can revert and comment.** What
  anyone settles in a comparison (*Fine as it is*, a model's reading for an area or a cell, *My
  reading is right*, a column confirmed at once, a model's table added, a model's reading adopted)
  is saved on the server with who, when, the value before and after, and an optional comment, so
  everyone on the page sees the same settled areas (they used to live in one browser). The
  comparison has a *Decision history* at its foot: *Revert* puts the previous value back (and is
  itself recorded, so it can be reverted too) unless the value changed since; anyone who can edit
  can comment on the page or reply to a decision. Updates arrive live. Migration 25 adds the
  `consensus_decisions` table.
- **Check in the Studio, always in view.** The comparison panel on the Recognition page has a
  button to the first compared page with cells still to check (or the first compared page when
  all are settled), and each page of the run an *Open ›* link: the file names were the only way
  to the Studio once the first pages were read.
- **A model out of credits stops instead of failing every page.** After 3 pages in a row with
  the same error, its remaining pages are marked failed at once with the reason (out of credits
  or invalid key?); the other model's readings are kept and *Retry* sends the rest again.
- **Model comparison: progress per model and *Use as the base* while it runs.** The Recognition
  page shows how many pages each model has read or failed, and the pages a fast model has
  already read can be written as drafts without waiting for the slower one.
- **Recognition with a saved model.** The Recognition page offers the saved models (Gemini 4
  Argon, OCRia-1…: API services with their own key) as engines, and opens on one when the active
  model is off, instead of the local OCR. Nothing is started or stopped; the active model stays
  as it is (`profile_id` on `POST …/recognition-runs`). Saving the active model as a saved model
  is folded away in the comparison panel.
- **Model comparison, page by page, on the Recognition page**: each page of the run with every
  model's state (✓ … ✕), the agreement and what is left to check (numbers, words, missing), and
  a link to open it in the Studio.
- **A table only the models read can be opened in the table editor**: *Add <model>'s table*
  adds that model's reading as a draft (your blocks stay), instead of the read-only heatmap.
- **Model comparison tells conventions from misreadings.** Each difference between two readings
  now has a kind: a *number* read differently or dropped, *different words*, a reading only one
  model has, or a *convention only*: the same print written another way (dash, dot leaders,
  spacing, ligature, small caps, upper/lower case, quotes), with the rules it needs named. Only
  real differences are coloured and counted; numbers come first in *Next* and *Next cell*, and are
  red however short. A table lists its cells by kind and by rule, and the page sums the rules it
  meets, ready to be settled once per rule.
- **Working through a table's disagreements in the table editor.** The bar counts the open cells
  by kind and has *Next cell* (Alt+N, numbers first) and *My reading is right* (Alt+V: verified,
  then the next one). The selected cell's row is framed on the scan as an estimated band. When a
  model leaves empty a number you read as the other model does, again and again in one column (a
  year dropped on every row with a blank *Reg*), the column is offered as a group to visit or
  confirm at once.
  Emptying a cell from a model that read nothing is now said as such and offered last.
- **Pause, resume and stop a recognition from anywhere.** While a session runs, the top bar shows
  its progress (*Recognition 9/557*) with **Pause**, **Resume** and **Stop**; the same buttons are
  on the Results and Recognition pages. Pause finishes the page in hand and then waits without
  calling the model; Stop asks first and keeps every page already read
  (`POST …/recognition-runs/{id}/pause|resume`).
- Administrators see when a newer release is out: *Update <version> available* in the top bar
  and the latest release, its notes and the upgrade guide in **Settings → Environment**
  (`GET /api/system/update`). The server asks GitHub at most every six hours; offline it shows
  nothing. `TABULARIUM_UPDATE_CHECK=0` turns it off.
- `scripts/upgrade_server.sh` upgrades a server run from a git checkout under systemd in one
  command: full backup first, fast-forward only (never drops local commits), dependencies and
  frontend, health check on the new version, and automatic rollback of code and database if it
  does not come up. `--check` reports whether an update is out (exit code 10).
- **Model comparison (consensus).** On the Recognition page, save the model chosen in Models as
  a saved model (with its own key), save another one, pick two or more and compare the selected
  pages. Each model's output is stored apart (migration 24): your annotations are never touched.
  In the Studio, *Model comparison* paints every block by how much the models disagree (text,
  position and class; dashed when only one model found it), lists the most disputed blocks, shows
  tables cell by cell as a heatmap and puts each model's reading side by side with a character
  diff. A model can be shown on its own. When the models segment an area differently (one
  block against several pieces) the pieces are compared together and marked *segmented
  differently* instead of missing. *Retry the failed ones* sends again only what failed.
  In the table editor (*Open the table*), the cells where the compared models disagree are
  coloured in the sheet itself, and hovering one shows each model's reading next to yours, so the
  correction happens where you edit; right click on a disputed cell offers *Use <model>:
  "<reading>"* for each model, and a disputed cell you have corrected or verified turns violet
  (the count of the ones left goes down); *Show disagreements* turns it off.
  In the Studio the comparison is no longer read-only and no longer replaces the page content:
  the heatmap lies over your own blocks, which stay editable, and every row of *Page content*
  carries the verdict of the area it reads in words (*text differs 16%*, *class*,
  *segmentation*, *only Argon*), the same words tagged on the page. Red is kept for different
  words; a different class, segmentation or position is a grey *structure choice*. The summary
  counts them apart (*1 to correct · 3 structure choices*). The selected area's detail says,
  aspect by aspect, what differs (text, position, class, or each model's blocks), shows the
  models' readings diffed against your text, warns when the models agree with each other but
  not with you, and says what each *Use <model>* will do before it is done. The areas only the
  models read are listed below the rows. A split block's text is compared word by word in any
  order: the pieces of a two-column advert, joined in reading order, had counted the
  interleaving as 57 % different text. With the comparison off, *Page content* says the page
  has one (which models, what is left) with *Show the comparison*; and a draft's badge names
  the model that wrote it (*OCRia-1 (LlamaIndex)*, the saved model's name when the comparison
  knows it) instead of a generic *OCR*. Each disputed block can be settled with *Use <model>* (the model's text
  and class into your block; when you have no block there, or it is segmented differently, the
  model's blocks take the place of yours), *Delete mine* or *Fine as it is*; settled blocks turn
  violet, the count of the ones to review goes down and the next one is selected. Keys: `1`–`6`
  use a model, `X` deletes, `A` keeps, `N` goes to the next; one Ctrl+Z undoes a change. A table
  is sent to the table editor (*Open the table*) instead of being replaced. What is settled is
  kept in the browser, per comparison and page.
  *Use as the base* turns one model's reading into the drafts of a page (in the Studio) or of
  every compared page (on the Recognition page), without sending anything to the model again:
  the comparison doubles as the recognition. Unverified drafts are replaced; a page with blocks
  you drew or verified is skipped and counted, and in the Studio you are asked whether to replace
  those too (`POST …/consensus-runs/{id}/adopt`).
  Metric in `docs/spec/71-evaluation.md`.

### Changed
- **English is the default language.** A browser that never picked a language in the menu
  now gets the English interface (it was Italian), and the server answers in English when a
  request names no language: error details, and run errors saved in the database (a stopped
  model in a comparison) shown later. A language chosen in the menu, Italian or French, is kept.

### Fixed
- **Unlimited-OCR-2 can be run on a rented Vast.ai GPU.** The model picker refused Vast.ai for
  every model without a Modal template ("no verified remote serving recipe"), although the Vast
  setup script runs the model's own serve recipe, SGLang included. Vast.ai now follows the serve
  recipe (`vast_serve_ready`), so Unlimited-OCR-2, Surya OCR 2.5, Xiaomi-OCR-0 and LightOnOCR-3
  are offered there; Modal and RunPod still say why they cannot host them. Unlimited-OCR-2 also
  asks Vast.ai for a CUDA 13 driver, which the vendor's SGLang build requires.
- Local OCR (RapidOCR) stopped reading after the first page promoted to a table: pages came back
  *finished* with no blocks and no error. Reading a table cell switches text detection off, and
  rapidocr 3.x keeps that setting on the engine for the next pages. Detection now asks for its
  steps explicitly on every call.
- Retrying a recognition run on a saved model ran the failed pages on the active model instead.
- **OCRia: a register without a box was dropped when a strip of the facing page was in the
  scan.** LlamaParse places that strip as one item from the header to the foot; the table got
  the 2/1000 band before it and was discarded (Lloyd's Daily Index 1920 p. 106 and 155). An
  item that starts less than a tenth of the page under the band's top no longer bounds it.
- Model comparison: tables are aligned row by row, so a model whose grid opens a column
  half-way down no longer turns every later cell into a disagreement (Lloyd's p. 14: 140
  "different numbers" were 3); two cells written as one (`Br *`) are the *merged cells*
  convention, not misreadings.
- OCRia-1: a table returned without a box got the width of the few items placed on the page
  (a centred running head); it now gets the page's width when those cover less than 60 %.
- A recognition started from the project page could not be stopped: it opened the Results page,
  which had no stop button.
- OCRia (LlamaIndex) lost whole tables. When LlamaParse's layout model misses a region that its
  vision model still reads, the table comes back with `bbox: null`; the parser dropped every item
  without a box. Such items now take the band between the placed items around them, so the table
  (its HTML intact) lands where it is on the page.
- LlamaIndex OCRia-1 jobs no longer fail with HTTP 422 on the default *Allowed failure ratio* of 0:
  LlamaCloud wants a ratio above 0, so 0 now leaves the setting to the vendor (one page per job: a
  failed page still fails it). The vendor-schema test checks numeric bounds too.
- An OCRia-1 key from LlamaCloud's EU region now works with the default endpoint: on a 401 the
  client tries `api.cloud.eu.llamaindex.ai` once and remembers it. A rejected key names the region.
- Prefill with LlamaIndex OCRia-1 in *official* mode no longer fails on every page with
  `unexpected keyword argument 'on_delta'`: its native runner now takes the same callbacks as the others.
- A database that ran a pre-release build of the model comparison (which used migration 23 for
  its tables) gets the `users.email_confirmed` column of the real migration 23 at upgrade.

## [0.7.0] - 2026-11-05

### Security
- Emails are stored lowercased and must be unique. With SSO on, users can no longer change their
  own email: SSO links a login to the account holding that address, so claiming a colleague's
  email before their first SSO login handed that login to the claimer. An administrator sets it.
- Deactivating a user ends their sessions; reactivating them no longer revives old tokens.
- Evaluation endpoints (`server_url`, `baseline_server_url`) go through the same endpoint check
  as compute profiles, so a project writer can no longer make the backend call private hosts.
- A benchmark target's `api_key` is no longer written to `report.json`/`report.html`, which every
  project member can read.
- Page tiles are sent `private, no-cache` instead of `public, immutable`: shared caches no longer
  keep authenticated page images, and a deskew or alignment no longer leaves stale tiles.

### Fixed
- Evaluation runs as a background job: the request starts it and the page polls
  `GET /api/projects/{id}/evaluate/status`, which returns the report when done. Exact TEDS on a
  large table takes seconds (about 9 s for 80×12), so a corpus of dense registers held the HTTP
  request open for minutes. The status is kept in `eval/eval_state.json`: a page refresh or a
  backend restart finds the last report, and a run cut by a restart is reported as interrupted.
- The Studio's "next page" never points at a page whose source file is missing.
- Input fields have a visible border at rest (3.6:1 against the sheet, up from 1.2:1; WCAG 1.4.11).
- `tsc -b` writes the compiled Vite config under `node_modules/.tmp`. Before, a stale
  `vite.config.js` next to `vite.config.ts` won, and edits to the config were silently ignored by
  `npm run dev` and Vitest.
- PaddleOCR-VL's `paragraph_title` is mapped to `Section-header`, not `Title`, as PP-DocLayout
  defines it and as GLM-OCR and DeepSeek-OCR already do. Its prefills no longer label section
  headings as the masthead.
- Gemini 4 Argon is listed as knowing only the classes its prompt offers, so no longer Caption,
  Footnote or Page-footer.
- Table detection keeps the glyphs of a crop only a few rows tall (it failed with "no glyph
  detected"). Turning leader-dot suppression off now reaches the per-row boundaries too.
- A table cell holding only a fraction (`⁹⁄₂₀`, `9/20`) is read as a number, so its sums are
  checked instead of the cell being flagged as unreadable.
- On a Blackwell GPU whose driver is older than CUDA 12.9, the Paddle runtime install stops and
  says to update the driver (PaddleOCR's Blackwell guide) instead of installing the `cu126` wheel,
  which cannot run there.
- The Paddle layout dataset uses paths relative to its folder (page images hard-linked or copied
  into `images/`), so it still works when moved to the training machine.
- Evaluation and benchmark leave out a page whose source image cannot be read, with a warning
  naming it. Before, it was scored as if the model had found nothing.
- A recognition run interrupted by a restart shows its failed pages in its counters.
- The cloud cost estimate of an instance that was stopped and resumed no longer counts the
  stopped time.
- Cancel, retry and export of a recognition run check its project without decoding every
  page's output.
- The training status reads `train.log` again only when it changed.
- Rescanning an archive no longer re-renders PDFs whose pages are all registered.
- A scan or upload commits file by file. Before, it held SQLite's write lock for its whole
  length, and autosave, page edits and run heartbeats failed with "database is locked" on a
  large archive.
- Project settings (classes, study protocol, gold set, pilot, conventions, table hint, table
  headers) are read and written in one write transaction. Two saves at once no longer erase
  each other, e.g. creating a class in two tabs.
- The end-of-run release with "stop the model" stops the cloud instance the run started on,
  even if the configuration changed during the run. A run whose worker cannot start no longer
  leaves the model "busy" until a restart.
- The benchmark state file is replaced atomically, so the page no longer loses track of a
  running benchmark.
- PaddleOCR-VL and Xiaomi-OCR no longer install their shared Paddle runtime twice at once,
  which broke it.
- Stopping a Modal app right after cancelling its deploy is accepted, and the cancelled job
  stays "stopped" instead of turning "failed".
- An existing MonkeyOCRv2 clone is moved to the pinned commit too (fetched if a shallow clone
  lacks it). A clone with local changes, or a folder that is not its own git checkout, is left as
  it is.
- A first SSO login with an accented or short name ("Nicolò Rossi", "Li") creates the account.
  Before, it failed the local username rule and could never sign in. Accents are folded and
  short names get `-sso`.
- `setup_backend.ps1` generates `TABULARIUM_VAULT_KEY` in `.env` as `setup_backend.sh` does, so a
  Windows install can save provider credentials. `run.ps1` and `run_backend.ps1` read
  `TABULARIUM_HOST`/`TABULARIUM_PORT` from `.env`.
- Settings and the compute-profile list no longer return 500 when the vault key is gone or a
  profile has a malformed credential reference: the credential shows as absent.
- The MonkeyOCRv2 clone used for serving is pinned to one upstream commit. Before, every install
  ran whatever upstream `main` was that day.
- The local MLX server holds its model only while it generates: a slow or vanished client no longer
  keeps every other request waiting, and a closed connection stops the generation at the next token.
- `nvidia-smi` printing `[N/A]` (MIG, some virtual GPUs) no longer turns `/api/system/gpu`, the
  hardware view and the training preflight into a 500: that GPU is skipped.
- A truncated last line in a run's `metrics.jsonl` no longer hides every metric of the run.
- The training stream reads the run status in a worker thread. Each 2 s poll used to block the
  event loop for every other request (nvidia-smi alone can take 8 s).
- The benchmark cache is keyed on what was measured (text on/off, table-only, table hint, classes):
  a run without text no longer answers for a later run with text.
- An evaluation whose baseline measured no page returns `order_delta: null` instead of a 500.
- At startup, the benchmark kills its orphaned local server only when the recorded PID's command line
  is one of ours. After a reboot that PID can belong to any process.
- A Modal deploy runs in its own process group, so cancelling one recovered after a restart works.
  The backend's own group is never signalled.
- Two recognition runs started at the same moment can no longer both pass the "model busy" and
  "pages busy" checks: the checks and the insert share one write transaction.
- Two `/align` requests no longer interleave the preprocessor or swap each other's diagnostics.
- The Unlimited-OCR MLX server runs one generation at a time on the shared model.
- Custom classes are compared the way the label bridge compares them: "text" or "Text_" is refused
  as the default "Text", and "Ship Name" / "ship_name" as duplicates.
- The Windows scripts stop on a failed `npm`, `pip` or `venv` command. They no longer print "ready"
  and exit 0, and `run.ps1` no longer starts the server on a failed build.
- Deskew and basic alignment no longer delete a page's blocks when the page is already straight
  and nothing would change. When they undo an earlier transform, its metadata goes too, so a stale
  transform no longer stays reported as active.
- One PDF page that fails to render (or to save) no longer rolls back the whole scan or upload: that
  PDF is skipped and listed in the report's errors, and every other file is registered.
- The MinerU MLX runtime checked for mineru-vl-utils 2.0.5 while installing 2.0.8, so it never
  looked ready. Every start wiped the venv, reinstalled it and then failed. Both now read one constant.
- PAGE and ALTO exports keep the text and the page size. ALTO writes `Page > PrintSpace > TextBlock >
  TextLine > String@CONTENT`, one `Page` per page; before, every `TextLine` was empty. PAGE writes one
  file per page under `exports/page/`, with `Metadata`, the real image size and `TextEquiv/Unicode`.
- SSO no longer signs in to an account whose email its owner typed (at registration or in the
  profile before SSO was on): only an email saved by an administrator, or created by SSO, links
  a sign-in. Migration 23 adds `users.email_confirmed`; existing accounts stay linkable.
- A large ZIP upload no longer fails on one network hiccup: a piece that does not arrive is sent
  again after a pause (about two minutes of attempts), from the byte the server says it holds
  (`GET …/zip-uploads/{id}`); the dialog says it is retrying. An 800 MB archive had failed at
  97 % on a single dropped connection.

### Added
- A cover for each collection: select one of its pages and choose *Use as the cover*; the
  collections column shows it as a thumbnail (migration 22). *Remove the cover* is in the row menu.
- *Select all* on the page wall selects every page shown (after the collection, state and search
  filters), so a whole collection can be moved at once; it turns into *Select none*.

### Changed
- ZIP import always asks which collection the pages go into: a new one named after the archive
  (editable), an existing one, or none, with the collection being viewed preselected. Before, an
  archive without several folders was imported straight into "No collection".

## [0.6.0] - 2026-11-03

### Changed
- Models: the parameter panel is organised by what you want to change — Essentials, Image,
  Text, Model pipeline, Server — and follows the model and destination chosen in the hub.
  Every value shows the official one next to it (per task for sampling, instead of
  "automatic"), differences are counted on each tab and listed in one strip, and each
  can be reset on its own. Labels are in plain language with the technical name beside
  them; only the server options of the chosen destination appear. Spec in
  `docs/MODELS_UX.md`.
- Models: a fresh install opens on choosing a model, not on a "local" destination this machine
  cannot run. Destinations that can host the model come first, the others greyed at the end with
  their reason, in plain language. "In use now" offers **Try on a page** and **Choose another
  model**; the 1-2-3 steps show only while choosing. Model parameters moved here from Settings.
  The catalog shows "models that run here" first when there are any.
- Settings: Account, Instance, Data and backup, Environment. The language lives in the user menu
  only; the email appears once. The user menu links to the user guide (**Help**).
- No folded "Guide" on every page any more; the command palette no longer repeats the language
  switch and logout of the user menu.
- Fine-tuning is one path in three steps: **Prepare the data · Train · Evaluate**. Comparing
  models (formerly *Benchmark*) is part of evaluating. Preparing the data states its defaults in
  one line, with every choice under *Parameters*; the training type joins epochs and learning
  rate under *Parameters*. Evaluation leads with three plain numbers (characters wrong in the
  text, regions found, tables with the right structure); the full metrics open under *Details*.
- Studio: one way to finish a page, **Verify and go to the next** (Ctrl/⌘+Enter), with the
  existing confirmation when drafts are still unchecked. The header says which page this is
  ("Page 2 of 5") and leads back to the pages; J/K move between pages. The page list can be
  closed and starts closed below 1440 px. Assignment and review controls appear only when the
  project has more than one member or the page is assigned. The view switch moved into the
  More menu, and the class selector shows only while drawing. The table editor's back button
  has a label.
- The Pages tab leads with the one thing the project needs next: drop images or PDFs into an
  empty project; **Recognize N pages** reads the unread pages in one click (local OCR, or the
  model when it answers) and opens the result; then **Review N pages with drafts**, then
  **Export**. Pages show as thumbnails, with the editable register one click away (Table view).
- Study protocol, pilot sample, region classes, transcription rules, table schema and the
  activity log moved to the project's **Advanced** page (project menu).
- The projects list shows owner, access and people only for shared projects, and its filters
  only once a project has been shared with you.
- The project is the container of the work. The main navigation is **Projects** and **Models**;
  inside a project, **Pages**, **Recognitions** and **Fine-tuning** are its tabs, and the project
  switcher in that bar is the only project selector (the eleven per-page selectors are gone).
  Every section lives under `/progetti/:id/…`; `/` resumes the last project. The old addresses
  (`/annotazione`, `/risultati`, `/dataset`, `/training`, …) redirect to their place in the
  project. The model status no longer sits in the global header.
- A fresh install without a GPU no longer opens on errors: the header model status appears only
  once a model has been chosen, and Recognize starts on the local OCR until a model answers.
  `/api/system/inference` reports `configured`.
- One name per concept across Italian, English and French: *project* replaces archive/corpus,
  *recognition* replaces processing/session/run/prefill, and a single fine-tuning job is a
  *training run*. Default region classes are shown translated; stored and exported names are
  unchanged.
- The app is called Tabularium everywhere (no "TabulariumLab"); the browser title is "Tabularium".
- First-run setup no longer promises recovery emails, and a setup tab left open after the
  administrator was created elsewhere returns to the login.

### Added
- Collections inside a project: named groups of pages, typically one per document type
  (`collections` table, migration 21; a page belongs to at most one, or to "no collection").
  API to create, rename and delete them, to move pages between them, per-collection page counts
  by state, and a `collection` filter on the page list. Deleting a collection requires saying
  what happens to its pages (`pages=unassign|delete`); deleting them is for the owner only and
  needs `confirm=true`. The "split by collection" strategy now groups by the real collection.
  Spec in `docs/COLLECTIONS.md`.
- ZIP import on the Pages tab (drop zone and *Add pages*): the archive goes up in 16 MB pieces
  with real progress, is inspected before anything is written, and is extracted safely — paths
  that could leave the folder, links, encrypted and nested archives are refused, size, entry
  count and compression ratio are capped (`TABULARIUM_ZIP_*`), and non-images are skipped and
  reported. A single wrapping folder is opened; with two or more folders the user chooses one
  collection per folder or everything together. The summary lists pages per collection,
  duplicates and every skipped file with its reason.
- Fine-tuning on chosen collections: *Prepare the data* trains on the whole project or on the
  collections you tick (and/or the pages without one). The dataset report, the snapshot, each
  training run and the evaluation record the scope with the collection names, and the run list
  and the evaluation show it. Recognitions can select pages by collection, and a recognition's
  export can be limited to one collection (`collection=<id>|none`).
- Collections on the Pages tab: a column beside the pages lists *All*, each collection and *No
  collection* with their counts by state, and filters the wall and the table (kept in the URL).
  Create, rename and delete from the column; deleting asks whether the pages move to *No
  collection* or are deleted too (owner only, with the name typed). Thumbnails can be selected
  and moved with *Move to…* or dragged onto a collection; files dropped while viewing a collection
  go into it.
- Models: the catalog is sorted by public OmniDocBench v1.6 score (overall), shown next to
  each model with who measured it (official leaderboard or the vendor) and a link to the
  source; models without a published score say so and come last.
- A server deployment guide: install with uv for a service user, a systemd unit, Caddy or
  nginx with TLS and WebSockets, a CDN in front, the first administrator, and `doctor`
  against the service (#34).
- `tabularium reset-password [user]`: a new password for a user locked out of the app
  (before, only `scripts/reset_password.py` in a checkout).

### Removed
- Unused `ClassPalette` component and unused interface strings.
- The separate Archive page: its thumbnail wall is now the project's Pages tab.

### Fixed
- Models, the audit's remaining items: PaddleOCR-VL runs the 1.6 pipeline on a runtime that
  has it and asks for its official 8192 tokens; dots.mocr boxes are rescaled from the
  server's resize; GLM-OCR uses three MTP tokens and reads its tables as HTML; MinerU2.5
  keeps inverted boxes and uses mineru-vl-utils 2.0.8; DeepSeek-OCR-2 keeps every box of a
  block on the vendor's 0-999 grid; LightOnOCR-3 parses like the vendor and knows section
  headers; TeleOCR prompts match the vendor's; Xiaomi-OCR-0 can retry looping regions (off
  by default, as upstream); the LlamaIndex panel says when a job no longer uses OCRia-1;
  long Modal requests follow the 303 to their result; Vast training instances start with
  a script inside Vast's 4048-character limit and list every page of instances; Gemini 4
  waits up to 15 minutes and reads a saved old model id; mlx-vlm is pinned to 0.7.1.
- Models now run with their vendors' official settings (audit in `docs/MODELS_AUDIT.md`):
  MonkeyOCRv2, PaddleOCR-VL, MinerU2.5 and Unlimited-OCR decode greedily instead of
  sampling; DeepSeek-OCR-2 pins a vLLM that contains it (0.16.0) and asks for its official
  8192 tokens; GLM-OCR uses its three official prompts and keeps titles and section headers
  from its layout; dots.mocr gets its prompt byte for byte; Unlimited-OCR's gundam/base
  mode reaches vLLM; TeleOCR loads its n-gram guard locally and on Vast.ai, and the
  no-repeat n-gram setting reaches vLLM's logits processors; LightOnOCR-3 pins the
  transformers its vLLM needs; Qwen3-VL applies its official minimum resolution;
  LlamaParse gets its own language codes (`en`, `it`, `la`…; saved codes are translated)
  and its timeout limits; Gemini 4 Argon uses the catalog id `gemini-4-argon` and an output
  budget large enough for thinking.
- An unsupported Python is no longer silent: `tabularium doctor` fails outside 3.11–3.13 and
  startup prints a warning, both with the reinstall command. The install and upgrade commands
  pin `--python 3.13`, because `uv tool install` otherwise uses a system Python 3.14 (#32).
- `tabularium doctor` is in English, like the rest of the command line, and names the data
  folder and the `.env` it checked. API errors go to clients that send no supported
  `Accept-Language` (curl, scripts) in English instead of Italian; the interface is unchanged.
- `tabularium --help` lists the commands. Under systemd or in a container the startup banner
  shows `TABULARIUM_PUBLIC_URL` when set, and no longer says "Ctrl+C".
- A brand-new database no longer gets a `pre-migration-vlegacy` backup.
- `tabularium backup` stores the vault key once (`.env`), not also as `data/.env`; the docs
  say where the archive goes without `--out`.
- The offline installation guide no longer says RapidOCR downloads its models: they ship in
  the package (#36).
- Behind Cloudflare or another CDN, the login rate limit keyed on the CDN's address. The
  configuration guide explains how to trust the CDN's ranges (`TABULARIUM_FORWARDED_ALLOW_IPS`
  accepts CIDR ranges), and `tabularium doctor` warns when an HTTPS deploy trusts only
  loopback (#35).

### Security
- The first administrator can no longer be claimed by whoever reaches a new instance first.
  Setup needs a one-time token, printed in the server log at startup and stored in
  `<data>/setup-token` (owner-only); `tabularium` opens the browser with it, and the setup
  form asks for it otherwise. The file is removed once the administrator exists (#33).

## [0.5.0] - 2026-11-02

### Added
- Surya OCR 2.5 (`surya-ocr-2.5`): the vendor's full-page path on its vLLM image
  (`vllm/vllm-openai:v0.25.1`, NVIDIA locally and on Vast.ai), with a decoder for its compact
  block format and parent/ghost merged cells. Weights are under a restricted OpenRAIL-M licence.
- Xiaomi-OCR-0 (`xiaomi-ocr-0`): the vendor's region mode, PP-DocLayoutV3 layout in the Paddle
  runtime and one task prompt per crop, on stock vLLM locally and on Vast.ai, and on Apple
  Silicon through mlx-vlm with the original weights.
- Unlimited-OCR-2 (`unlimited-ocr-2`): served with the vendor's SGLang build (new `sglang`
  serving runtime, locally on NVIDIA and on Vast.ai), its block protocol parser, and LoRA/full
  training through ms-swift main (`unlimited-ocr`, training profile `uocr2`).
- OCRia-1: the `agentic_plus` parse tier, and the vendor's watermark modes
  (`move_to_end`, `move_to_start`, `remove`).
- Safe upgrades: `tabularium backup` archives the data folder and the vault key (the database
  copied consistently, runtimes and caches left out); `tabularium restore-db` rolls the database
  back with the app stopped, setting the current one aside. The startup backs the database up
  before migrating it, refuses a database from a newer release with a message that names the way
  back, and rewrites stored paths when the data folder has moved. Releases also publish the
  container image `ghcr.io/nbadino/tabularium`. Guide: `docs/guide/upgrading.md`.

### Changed
- CI and release workflows: least-privilege permissions, concurrency, release gated on
  tests and on non-empty CHANGELOG notes; training images build only from `main`;
  Dependabot; `CITATION.cff` follows `VERSION`.
- Supply chain: every GitHub Action pinned to a commit SHA, app image base images pinned
  by digest, and `backend/constraints.txt` (universal lock) installed by the image and CI.
- Backend error messages are all in the it/en/fr catalog, enforced by a test (R11).
- `TABULARIUM_FORWARDED_ALLOW_IPS` sets the proxies trusted for `X-Forwarded-For`.
- The credentialed CORS allowance for `localhost:5173` is gone: dev goes through the Vite proxy.
- The MonkeyOCRv2 checkpoint and pixel caps are declared once in `app/models/monkeyocrv2.py`.
- SECURITY.md documents supported versions, timeline and safe deployment defaults;
  CHANGELOG has compare links that `scripts/version.py bump` keeps current.

### Fixed
- OCRia-1 parse requests used option names that LlamaCloud's current schema rejects
  (`ignore.diagonal_text`, `job_failure_conditions.fail_on_job_timeout`, …). The payload
  is now checked in tests against the vendor's OpenAPI schema; the two timeout toggles without an
  API counterpart are gone, and stored settings with retired keys still load and save.
- Saving the cost-effective tier no longer fails when the cost optimizer is switched off.
- Training start, first thumbnail and custom model deletion no longer fail with a
  NameError; pyflakes now guards the backend against undefined names.
- Restoring the oldest backup no longer prunes it first.
- `html_to_otsl` keeps rowspans in their column on short rows.
- Prefill defaults to `merge`; `replace`/`replace_all` require `confirm=true`.
- Prefill advances `annotation_revision`: an approved page loses its approval and a
  concurrent editor gets a conflict instead of overwriting the drafts.
- Prefill no longer auto-deskews a page that keeps blocks (only `replace_all` may).
- Each migration and its schema version commit together; restoring an older backup
  migrates it immediately; the transformed master no longer leaks a file handle.

### Security
- The SPA fallback no longer serves files outside `frontend/dist` (encoded `..` read any file).
- Admins cannot reset their own password; OIDC links an existing account only when the
  provider asserts `email_verified`; a server `archive_dir` is admin-only.
- A warning is logged at startup when `TABULARIUM_AUTH=off`.
- SSH training targets starting with `-` are refused (they were read as ssh options).
- OIDC: the state is bound to the browser that started the flow (login CSRF), and two
  people signing in at once no longer cancel each other's state.
- Login rate limit keyed on client + username, with a per-client failure budget; a
  missing user costs the same PBKDF2 time as a wrong password. Register and invite
  limits are per client instead of global.
- Logout ends Bearer sessions too; the live channel refuses a password still to change;
  `/api/system/info` needs login and shows server paths to admins only; scan jobs are
  read only through their own project.

## [0.4.0] - 2026-10-27

### Fixed
- Training monitoring names the current and next stage, separates phase/rental time, reports
  measured transfer counts and real ms-swift optimizer progress, and exposes the comparison
  verdict in the primary summary. Training/validation loss are separate series; token accuracy
  stays in diagnostics. The logs button follows the current phase, and monitor navigation
  survives refresh. Remote exit/manifest parsing tolerates provider banners, retrieves saved
  checkpoints even after command failure, and rejects empty artifact manifests.
- Page approval now explicitly verifies table-cell content as well as blocks, synchronizes
  annotation revisions and refreshes table editors. Readiness and approved-only export use the
  same cell verification rule; assigned-page review accepts cells on explicit reviewer approval.
- Dataset reports expose excluded tables, and automatic training checks coverage before renting
  a GPU. Full-table export no longer emits one warning per table for unused optional bands.
- Table evaluation now computes actual tree-edit TEDS with APTED; the previous row-aligned
  approximation has a separate name. RapidFuzz accelerates exact CER/WER on full tables.
- Training progress keeps polling through automatic preparation, exposes the run during dataset sync, shows model download file counts, and reports verified GPU release. Resume excludes stale merged exports and rsync temporary files; registration uses the validated merged path.
- Vast.ai automatic training retries definitive unavailable offers, avoids recently failed preparation offers, requires CUDA 12.8 for Monkey v4, and reconciles interrupted jobs on startup. Empty metric files replay the training log; Monkey legacy vLLM version detection accepts 0.11.0. Unknown recovery billing is not displayed as a fabricated total.
- Automatic training monitoring isolates provisioning from older run metrics, restores the active monitor after reload, hides empty performance sections, and keeps localized phase messages with diagnostic logs on demand.

### Added
- **P7 is closed, and the four rules are now invariants.** The API layer holds 6 SQL statements
  (all in `auth.py`), the service layer 12 in three declared exceptions (`auth`, `vault`, `audit`),
  prefill and the MLX serving dispatch name no model, and the reference model lives once as
  `DEFAULT_MODEL_ID`. Each rule is a test that fails on the pattern; the two pending lists are
  self-expiring and empty. `scripts/check.sh` green: 698 backend tests, 258 frontend tests, the
  production build.
- **The service layer is SQL-free too (P7.1 complete).** `adapters/users.py` now owns the account
  rows — creation, the partial update, the invite token, activation, the two counts — and
  `services/users.py` keeps the validation and the guards (the last admin, your own account, the
  projects of a user who must transfer them first). `app/services/` went from 145 statements in 21
  modules to 12 in 3, all three declared exceptions; `SERVICES_SQL_PENDING` is empty.
- **Readiness and approval stop writing their own SQL (P7.1).** `adapters/pages.py` gained the
  confirm-blocks step, the table grid read/write with the revision bump, the passing-review check and
  the status change; `api` and `pages` now ask the same owner for the same rows. 145 → 31 statements in
  4 modules.
- **The annotation→review handoff moves to `adapters/assignment.py` (P7.1).** The `page_work` rows
  and the page-status transition that accompanies each step (`annotated` on reassignment, `qa` on
  submission, `approved`/`review` on the verdict) are one unit; the service keeps when each is
  allowed — version match, role, readiness — and its `BEGIN IMMEDIATE`. 145 → 46 statements in 5
  modules.
- **The SSH tunnel and cloud-resource rows leave the cloud manager (P7.1).** `jobs.py` gained
  `stop_running`, `start_tunnel_job`, `touch`, `latest_running`, `latest_of_kind`, `cloud_upsert` and
  `cloud_usage` — the last one returns hours *and* rate together, because a cost without its rate is
  a number with no meaning. The manager keeps the tunnel liveness check and the rule that a failed
  start is not an explicit stop. 145 → 61 statements in 6 modules.
- **The training runs use the jobs adapter (P7.1).** `start_training_job`, `of_project`, `latest`,
  `of_kind_state`, `settle` and `mark_state` cover the twelve statements the trainer had for its
  runs. What stayed in the service is the judgement: a run is interrupted when its PID is gone, a
  remote job is only unreachable after a restart, a stopped run writes its own manifest. 145 → 71
  statements in 7 modules.
- **The custom model registry moves to an adapter (P7.1).** `adapters/custom_models.py` owns the two
  insert shapes (a registered HF model and a fine-tuned checkpoint, which carries the wider column
  set), the lookup by source run that makes a second import idempotent, and the listing. The service
  keeps the naming rules and the checkpoint merge. 145 → 84 statements in 8 modules.
- **Page registration leaves the scan service (P7.1).** `adapters/pages.py` gained the insert of an
  image page and of a PDF page (returning `None` for a duplicate, which is also where a page marked
  *missing* is reactivated — a restored file gets its annotations back), plus `set_thumb`, `set_meta`
  and the missing-path list. `scan` keeps the archive walk, the report and the PDF rendering. 145 → 92
  statements in 9 modules.
- **The serve path stops naming models (P7.4), and its job rows move out (P7.1).**
  `ServeRecipe.local_serve` declares which local runtime serves a model (`""`, `mlx-mineru`,
  `mlx-unlimited`); `serve_manager._local_runner` maps the declaration to the module for the log tail,
  the readiness step and the argv, so the three `adapter_id` branches are gone and a new model with its
  own MLX server is a declaration plus one table entry. The `jobs` rows of the serve path use
  `adapters/jobs.py`. 145 → 99 statements in 10 modules.
- **The compute profiles table has one owner (P7.1).** `adapters/compute_profiles.py` holds the
  insert, the activation switch and the health stamps; the service keeps validity, the endpoint check
  and the decision to activate. Two lessons were paid for in this move: `store.put` now takes the
  caller's connection (a second writer inside a transaction is a deadlock, not a slowdown) and
  `store.put_raw` exists because the legacy `inference_*` keys are read as raw strings — JSON-encoding
  them turned `1` into `"1"`. 145 → 103 statements in 11 modules.
- **The inference configuration has one owner (P7.1).** `adapters/inference_config.py` reads the
  legacy `inference_*` keys and the active compute profile, and writes both in one transaction —
  the half-written pair (one provider's URL with another's adapter) is the bug this area already
  paid for. The service keeps the meaning: which provider, which adapter, whether the identity
  changed. 145 → 116 statements in 12 modules.
- **The rate limiter and Modal’s job rows move out, and the limiter learns who owns its
  transaction (P7.1).** `adapters/rate_limits.py` owns the window row and `adapters/jobs.py` the
  `jobs` table. The limiter now owns its connection: a rejected login must not clear the evidence of
  the attempts that made it suspicious, so the counter cannot live inside the caller's rollback —
  and for the same reason the four call sites check the limit *before* opening their write
  transaction, or two writers deadlock on SQLite. 145 → 123 statements in 13 modules.
- **Six services lose their SQL (P7.1, second half).** `corpus`, `pilot`, `settings`, `doctor` and
  `model_registry` read through `adapters/` (`pages.all_for_project`, `store`, `users.count_*`,
  `models.clear_source_path`), and `page_meta` was only a docstring: the counter now excludes prose,
  so a module cannot stay on the pending list for saying "UPDATE" in a sentence. 145 → 134
  statements in 15 modules.
- **`app/api/` no longer speaks SQL, and the service layer is now measured (P7.1).** The two scan
  paths moved into `services/scan.py::run_scan` / `register_uploads`, which own the transaction; the
  API went 105 → 6 statements, all in `auth.py` (the declared exception for the session boundary).
  A second pair of tests does for `app/services/` what the first does for the API: 145 statements in
  21 modules, three motivated exceptions (`vault`, `auth`, `audit`) and eighteen pending entries with
  a note each — plus the self-expiring check that forces the list to shrink.
- **The admin surfaces leave the router too (P7.1).** `adapters/users.py` owns the three counts
  (owned projects, admins, session purge) — connection-aware, because a second writer inside a
  transaction deadlocks — and `adapters/system.py` the jobs list and the schema version. The API
  pending list is down to the two scan statements in `projects.py`.
- **Workflow, activity, queue, pilot sample and project deletion leave the router (P7.1).**
  `api/projects.py` is at 2 statements (from 40); the two left are the scan paths, which hand a
  connection to `services/scan.py` and therefore wait for the services pass. The deletion keeps its
  rule where it belongs: only the owner may delete, and the page thumbnails go before the rows.
- **The project list stops being an N+1 (P7.1).** `projectstore.summaries` computes page counts,
  owner name, active members and the caller's role in one statement for the whole list; before, each
  row ran four queries. Creation and listing go through the adapter too. `api/projects.py`:
  21 → 12 statements.
- **Membership and ownership are a service, not three router functions (P7.1).** The rules —
  the owner cannot also be a member, only an active account can be added, a transfer leaves the
  previous owner as an editor — live in `services/project_members.py`; the statements in
  `adapters/projects.py::MemberWriter`. `api/projects.py`: 34 → 21 statements.
- **The project settings endpoints read and write through the adapter (P7.1).** Study protocol
  (with the versioned history), gold set (which also removes the page from the pilot sample),
  conventions, table hint, known headers and the QA summary now go through
  `adapters/projects.py`; the router keeps the rules and the response shapes. `api/projects.py`:
  40 → 34 statements.
- **`api/pages.py` is SQL-free, and approvals own their transaction (P7.1).** The page reads,
  reviews, deskew and transform endpoints go through `adapters/pages.py` and
  `adapters/annotations.py`; readiness and draft confirmation now take an optional connection, and the
  approvals moved into `pagesvc.approve_page` / `approve_pages`, so the router can no longer write
  “approved” without the content it claims. `app/api/pages.py`: 22 statements → 0.
- **The page reads leave the API layer, and the real obstacle appears (P7.1).** `list_pages`,
  `sum_failures`, the page update and the lookups go through `adapters/pages.py`. The remaining
  endpoints of `api/pages.py` and `api/projects.py` hand a live connection to services
  (`compute_readiness(conn, …)`, `worksvc.configured(conn, …)`): moving the SQL alone would leave
  the router opening the connection, so the plan now records the unit-of-work interface those
  services need instead of another mechanical move.
- **Authorization and the small reads leave the API layer (P7.1).** `api/deps.py` resolves the
  project of a page or a block through `adapters/pages.py`; `api/live.py` and `api/playground.py`
  do the same for the page and the project rows. The pending list is down to four modules, and the
  self-expiring test forced removing the three that are clean. The plan also records a correction:
  P7.4 is not about provider specs — providers are already separate modules — but about the
  per-model local serving runners declared on the model.
- **`api/blocks.py` no longer speaks SQL (P7.1).** Every annotation, label and table endpoint now
  goes through `adapters/annotations.py` and `adapters/projects.py`; the file's 22 statements are
  zero, and the label lookup no longer imports a private helper from another API module. The
  architecture test gained the rule the plan asked for — no SQL in `app/api/` — with `auth.py` as the
  one recorded exception and a *self-expiring* pending list: finishing a module makes the test fail
  until its name is removed.
- **The autosave writes through an adapter (P7, thin-API item, first slice).**
  `adapters/annotations.py` owns the statements and the transaction of
  `services/blocks.py`; the service keeps the decisions — which prefill drafts survive an
  autosave, when a stale revision is a 409, that an explicit delete is the only way to remove
  a draft. `tests/test_architecture.py` now requires it to stay SQL-free, which is what the rule
  for `app/api/` will also look like once its three modules are migrated.
- **Prefill dispatches on a declared runner; one default model id (P7, items 2–3).** The adapter now
  declares `native_runner` next to `native_prefill_mode`, and `prefill.native_page_items` calls
  `VllmClient.<runner>_native_page`: the eleven `adapter_id` branches are gone, PaddleOCR-VL's
  pipeline is a client method like the others, and the matrix gained a `prefill` column
  (`official (mineru)`). Guards: the runner vocabulary, *official ⇒ runner*, the method must exist,
  and no identity comparison in `prefill.py`. The frontend’s reference model lives once, in
  `lib/constants.ts` as `DEFAULT_MODEL_ID` (twelve literals removed).
- **The remote training launch is testable, and the suite is finally all green.** `SshExecutor.launch`
  streams rsync through `_stream(command, stream, on_line)` — the progress bar needs one file at a
  time, so `Popen` stays — while the test that recovers the remote PID replaces that seam instead of
  patching half of `subprocess`. A second test pins the seam: a `TABULARIUM_FILE:` line counts, a
  directory announcement does not.
- **The consolidation work is written down as an analysis.** `docs/architecture/analysis.md` records the
  starting measurement, the phase-by-phase changes, the nine defects found on the way (including eight
  method definitions shadowed by a scripted move), the before/after numbers and the work deliberately
  left undone — so the next agent can check claims instead of trusting memory. Nested
  `backend/AGENTS.md` and `frontend/AGENTS.md` state only the local rules, and
  `python scripts/surfaces.py --write` generates the model × surface matrix.
- **TeleOCR joins the shared native transport (phase P4 complete as far as it pays).** The vendor
  pipelines now share one header builder and one POST; TeleOCR contributes its layout-mode header
  instead of a third copy of the request. The HTTP transport and the SSE loop stay in the client on
  purpose — the tests patch `requests` there, and the socket code is cohesive — which is recorded in
  the program with the reasoning.
- **The OpenAI request body is data now (phase P4).** `openai_content` and `openai_request` build
  the chat completion payload: message order, system prompt, streaming usage, and the
  `no_repeat_ngram_size` knob that travels as `extra_args` for vLLM and as `vllm_xargs` for
  MinerU2.5. The sampling dict is copied, not mutated. The client keeps the socket, the retries and
  the SSE loop.
- **A shadowed duplicate in the inference client, found and removed.** A scripted extraction had
  cut a range at the wrong marker and left a dead copy of `_generate_content`, `_chat`,
  `qwen_native_page`, `glmocr_native_page`, `mineru_native_page`, `is_cloud` and `is_modal` in the
  class. Python kept the last definition, so every test passed while 490 lines of dead, misleading
  code stayed in the file. `tests/test_architecture.py` now fails on any name defined twice in the
  same scope, and the guide tells the next person to run it after a scripted move.
- **One transport for the vendor pipelines (phase P4).** GLM-OCR and MinerU were sending the same
  request twice, with the same five header lines; `_native_vendor_headers` and
  `_native_parse_page` now own it, so a third native model adds a call instead of a copy. Behaviour is
  unchanged — the vendor headers, the timeout, the JSON error messages and the payload key stay the
  same.
- **The LlamaCloud request mapping is data too (phase P4).** `llamaindex_configuration` turns a
  validated workflow into the vendor’s parse request; the client keeps the HTTP calls. Four tests pin
  the choices that matter: tables stay HTML (Markdown loses merged cells), the job timeout is derived
  from the settings, optional blocks are sent only when enabled, and `cost_optimizer` is refused
  outside the agentic tier.
- **LlamaCloud’s response shapes leave the client too (phase P4).** `llamaindex_base_url`,
  `llamaindex_pages` and `llamaindex_versions` moved next to the Google protocol in
  `domain/inference.py`, with the default host as a constant: three API shapes and one answer, tested
  without a socket.
- **Vendor protocols start leaving the inference client (phase P4, first slice).**
  `domain/inference.py` now owns the Google `generateContent` request and response (including the
  OpenAI→Google sampling names), the streaming JSON-array scanner and the parser that survives
  truncated or category-labelled output. The client keeps the transport; the shapes are testable
  without a socket.
- **Every service that owns a concept now reads through an adapter (phase P3 complete).**
  `evaluate` moved its two project lookups to `adapters/projects.py`, joining model settings, OIDC,
  prefill, recognition and the dataset builder. `tests/test_architecture.py` enforces the boundary
  for all six and the purity of `domain/`; the only structural work left is `inference.py` (P4).
- **The dataset builder reads through an adapter (phase P3b).** `adapters/exports.py` answers
  “what is annotated” — pages with blocks, their grids, the page count — while the builder keeps the
  families, the page split, the crops and the report. The rule that an unconfirmed draft arriving
  after a page was approved is *not* gold stayed in the query, with the comment that explains the
  cost of getting it wrong.
- **Recognition sessions persist through an adapter too (phase P3b).** `adapters/runs.py` owns the
  run/item tables — availability checks, the job/run/items insert, the worker's start/finish/fail,
  per-item state, counters and reviewed blocks — so `services/recognition.py` keeps the decisions
  (probe the endpoint, choose the provider, derive the final state) and contains no SQL. The
  architecture test now enforces the boundary for it as well.
- **The framework is written down, and prefill no longer touches the database (phase P3b).**
  `docs/architecture/framework.md` states the layers, what each may import, who owns each concept,
  the six invariants and a playbook per kind of change. Prefill’s geometry now lives in
  `domain/prefill.py` with its thresholds, its project reads in `adapters/projects.py` and its
  writes in `adapters/blocks.py` — which owns the per-block commit that makes an emitted event
  true. `tests/test_architecture.py` enforces the boundary for it, so the selection can be
  tested without a page, a database or an inference server.
- **Pure logic has a place, and the dependency direction is enforced (phase P3a).** `app/domain/`
  now holds the modules that were already values-in/values-out — OTSL, the VRAM estimate, header
  repair, table similarity — and `tests/test_architecture.py` refuses FastAPI, SQLite, HTTP,
  subprocess or any application layer inside it. `app/adapters/store.py` owns the `meta` key/value
  store: model settings and the OIDC state rows no longer import the database or contain SQL, and
  `audit.record_event()` records without handing a connection to the caller.
- **Institutional login with OpenID Connect, configured by the administrator (phase P5).**
  Settings gains an “Identity and access” block — issuer, client ID, client secret (vault, write-only),
  scopes, allowed email domains, button text — and the login screen shows the provider's button only
  when it is ready. The flow is authorization code + PKCE with single-use state rows (ten minutes);
  the first login provisions the account with the instance's default role, an existing email keeps its
  account and role, and unverified emails, foreign domains or disabled accounts are refused with a
  code the page translates. Local accounts keep working.
- **Sub-path and offline installs (phase P5b).** One build can be served under `/tabularium/`:
  `TABULARIUM_BASE_PATH` drives the asset base, the API base (`lib/endpoints.ts`, replacing the
  `/api/...` strings scattered across sixteen components) and the router basename, and the
  container accepts it as a build argument. `tabularium models import <dir> --adapter <id>` installs
  a checkpoint on a host that cannot reach Hugging Face, with the same state a finished download
  leaves; `tabularium models list` reports what is there.
- **Installation hardening (phase P5a).** `tabularium doctor` checks twelve things before the
  interface is opened (data directory, disk, database integrity, schema, port, admins, vault key,
  process model, GPU, runtimes, model downloads, interface) with one verdict per line and
  `--json` for monitoring. The single-process model is enforced: `--workers 2` is refused and
  `WEB_CONCURRENCY>1` stops the app. The application ships as a container
  (`docker/app/Dockerfile`, compose file, non-root user, `/data` volume, healthcheck), built and
  smoke-tested by CI.
- **LlamaIndex OCRia-1 is a first-class remote OCR provider.** Users can store
  their own LlamaCloud key in the backend vault and configure native
  Cost-effective/Agentic routing, effort, aggressive table extraction,
  languages, camera correction, crop, watermark and Markdown options, custom
  prompt, cache policy, timeouts and failure controls. Results are normalized
  to Tabularium blocks with HTML tables preserved for the editable grid.
- **Model surface invariants and a generated manifest** (`docs/architecture/program.md`).
  Every model must declare its capabilities, serving recipe, training recipe, native label map
  and settings; a legitimate absence is declared with a reason instead of being a missing key.
  `python scripts/surfaces.py --check` proves it, `scripts/check.sh` is the single definition of
  done, and `AGENTS.md` is a 150-line contract whose verified technical facts moved to
  `docs/spec/` (read on demand) instead of a 107 KB file that agents never finished reading.
- **Model settings are declared, not branched (phase P2a).** A fifth spec surface,
  `settings=Declared(SettingsSpec(...))`, owns each model's image caps, vendor workflow
  defaults and the flags that gate generic fields (unsupported sampling parameters, n-gram
  processors, workflow changes that need a restart). `model_settings._defaults()` reads the
  spec and no longer compares adapter ids; the Paddle/Unlimited/LlamaCloud workflow
  vocabularies moved to `app/models/types.py` so defaults and validators share one source.
  `tests/test_settings_ownership.py` keeps the chain from coming back. The vendor workflow is
  now a declared field schema (`WorkflowField`: kind, bounds, enum values, option hints,
  cross-field requirements): defaults, validation and the API payload derive from it, the eight
  hand-written vendor validators are one generic function, and `model_settings` contains no
  `adapter_id` comparison. The settings API also returns the schema, and the panel is generated
  from it (`WorkflowFields`): the seven hand-written per-model JSX panels are gone, so a new
  model's settings need no frontend change. The settings API now
  reports `mlx_available` and `generation_unsupported`, so the panel derives which MLX and
  sampling fields to show from the payload instead of keeping its own per-model lists.
- **One model, one file (phase P1).** `app/models/` owns every model's data: one module per
  model, each declaring `Declared(value)` or `NotApplicable(reason)` for serving, training, native
  labels and cloud template. All four surfaces are required, so an incomplete model is a
  `TypeError` at import. `serve_recipes`, `train_recipes`, `model_labels` and `model_registry` now
  derive their dictionaries from the specs and hold no per-model literal; the dataset families,
  data views, VRAM architectures and vendor training prompts moved to `app/models/types.py`
  because the training blocks are written in terms of them. Adding a model touches one spec module
  plus its adapter, and `scripts/surfaces.py --check` proves nothing else is missing.
- Automatic MonkeyOCRv2 post-training compares base and merged weights on the same rented GPU
  before downloading or releasing it. Frozen held-out samples, paired predictions, input hashes,
  CER/WER/layout deltas, changed-output counts, training sample/step context and comparison progress are saved; logs remain optional. A recovery
  command supports checkpoints whose original instance is already gone.
- **Fine-tuning follows each vendor's own recipe.** The training center now dispatches per model:
  ms-swift (MonkeyOCRv2's bundled fork, Qwen3-VL, Unlimited-OCR, DeepSeek-OCR-2, dots.ocr),
  LLaMA-Factory (GLM-OCR), PaddleFormers (PaddleOCR-VL). Recipes carry official ids, prompts,
  hyperparameters, flags and the documentation URL; the generator refuses what it cannot run
  (MinerU2.5 stays `planned`), and `docs/training-official-docs.md` keeps the vendor commands
  verbatim.
- **Data views per toolchain** (`services/training_views.py`): `ms-swift-jsonl`,
  `paddleformers-messages`, `llamafactory-sharegpt`. Each run writes `dataset/view.json` with the
  families, prompts and counts it used.
- Per-toolchain LoRA merge on checkpoint registration (`swift export`, `llamafactory-cli export`,
  `paddleformers-cli export`).
- The VRAM estimate uses the selected model's geometry; unknown models are not blocked on a guess.
- **MonkeyOCRv2 verified on a real GPU**: a generated script ran 1 LoRA step on an RTX A5000
  (`train_loss 0.866`, `checkpoint-1`) and `swift export --merge_lora` produced a loadable merged
  checkpoint. The full executor path was verified too (rsync, remote launch, log, 38 downloaded
  artifacts with checksums). Remote scripts now use `$RUN_DIR` for dataset/checkpoints, the SSH
  executor creates the remote run directory before rsync, and the provisioning installs
  `torchvision`/`deepspeed` and the fork's missing `dataset_info.json`.
- **All trainable recipes smoke-tested on Vast.ai** (A100 40 GB and RTX 3090 24 GB, all under
  $0.42/h): Qwen3-VL, Unlimited-OCR, DeepSeek-OCR-2, dots.ocr, GLM-OCR and PaddleOCR-VL each ran
  1–3 LoRA steps from Tabularium's generated script and exported a merged checkpoint. Results,
  commands and failures are in `docs/guide/training.md`.
- **Per-recipe environment pins** (`TrainRecipe.environment`): the measured transformers/toolchain
  versions are part of the recipe and returned by `GET /api/system/train-recipes`. Two models can
  need incompatible transformers, so "one environment per toolchain" was wrong and is now
  documented.
- **Remote runs carry their crops**: the data view materialises the referenced images under
  `dataset/images/` and writes the host-side paths when `images_prefix` is set, so a run no longer
  references local absolute paths that do not exist on the GPU host.
- `TABULARIUM_LLAMAFACTORY_DIR` and `TABULARIUM_PADDLEFORMERS_DIR` for the new toolchains.
- **Prebuilt training images for the profiles** (`ghcr.io/nbadino/tabularium-train-{qwen,legacy,glm,paddle}`, plus `tabularium-train-monkey:monkey-v3`; dots.ocr still uses runtime provisioning):
  environment-only for Qwen/legacy/dots/GLM/Paddle (weights from HuggingFace at first run),
  MonkeyOCRv2 also has its weights baked in. Built and published by GitHub Actions; the automatic
  Vast path boots the image and never runs pip. Runtime provisioning remains the fallback.
- **One-click training for non-developers** (`POST /training/auto`): insert an hourly budget,
  press *Rent and train*; Tabularium picks the best Vast.ai GPU within that ceiling (VRAM, compute
  capability, reliability, then price), installs the recipe-specific environment with
  `scripts/cloud/setup_train_env.sh` (`monkey`, `qwen`, `legacy`, `dots`, `glm`, `paddle`), waits for
  `ready.json` and starts training. The job persists phases and logs, survives a page reload, and
  destroys the instance if rental, provisioning or training fails, and after registration.
- **Training dashboard**: KPI cards, loss and GPU history charts, model-download progress, evaluation metrics and run comparison. Training, automatic-provisioning and checkpoint-preparation logs are available on demand from dedicated buttons; status, progress and failures stay visible without exposing raw command output by default.
- **Post-training panel with real numbers**: final train/eval loss, steps, duration and peak VRAM
  from the run log; the **local checkpoint path and size**; links to serving and evaluation.
- **Checkpoint preparation starts automatically when training ends** (`auto_prepare`, on by
  default, disableable under Advanced); the manual button remains for a blocked or resumed plan.
- **Checkpoint preparation as a background job** (`POST/GET /training/prepare-checkpoint`): for a
  remote run the LoRA merge runs on the GPU host and the merged model is downloaded into the run;
  a local run merges locally; the panel shows the plan (remote/local/register), the phase and the
  log. A failed preparation no longer returns a bare shell error after a blocking request.
- **Cleaner training monitor**: keep one compact run summary, remove duplicate post-run metrics and make all raw logs opt-in. Failed automatic jobs show a concise status while retaining detailed logs behind *Show logs*.
- **Run history** (`GET /training/runs`, `GET /training/status?run_id=`): every run of the project
  can be selected, inspected and resumed, instead of only the latest.
- **Environment pins in the training form** (`TrainRecipe.environment`) and a **toolchain-aware rent
  guard**: automatic Vast provisioning is offered only for MonkeyOCRv2/ms-swift, because installing
  the wrong environment is worse than asking for the SSH fields.

### Changed
- The table workspace now has a compact two-level header: back, undo/redo, block verification
  and one save-state control stay visible, while row/column operations and grid details move under
  *Structure*. Crop/full-page switching uses icons in the scan header; the generic dialog close
  control is icon-only instead of printing “Esc”.
- Model setup steps now use plain text navigation and lightweight status markers; removed the
  duplicate recognition action from the completed local checklist.
- Reconciled stale local startup progress with the verified active endpoint when running
  process, adapter and loopback port match. Startup logs remain available after readiness and
  never open automatically. Localized MinerU workflow descriptions and parameter labels while
  retaining official field identifiers in tooltips. Invalid invitations now provide a return
  path; onboarding forms have dedicated spacing and registration exposes the password minimum.
- Streamlined archive and project navigation with full-collection page search and incremental
  rendering (80 archive thumbnails / 50 registry rows initially), retaining bulk operations.
  Results use a compact selector for all saved runs, with loading feedback. Benchmark initially
  shows ready pages and exposes the remaining pages on request; it blocks launching without
  ready pages or model targets. Model settings start with the active inference model when listed.
  New-user creation is disclosed on request. Loading no longer masquerades as an empty registry.
- Corrected Archive's fine-tuning next step when checkpoint preparation is incomplete, and
  prevented reading unassigned team workflow state from visually demoting an approved page.
- Simplified shared work surfaces: removed panel frames and colored heading plates, softened
  navigation, and constrained standard pages to a readable width while keeping document editors
  full width. Training shows available metrics without individual boxes, puts charts before
  evaluation details and hides empty historical GPU panels. Run comparison, recognition history,
  generated files and checkpoint paths open on request. Removed duplicate tool links from Models
  and the temporary-model shortcut from Recognize.
- Browser journey review: recognition results retain their original detected counts after later
  corrections, Playground carries the selected page into recognition, and contextual navigation
  retains the selected run. Studio shows session context once and distinguishes table-block
  verification from verified cells.
- Training now separates Runs and results from New training, starts with the model's official
  recipe, and shows manual GPU configuration on demand. Removed generic Quick/Balanced/Quality
  presets and chat-style rental copy; the measured MonkeyOCRv2 8 GB configuration is in Advanced.
  Finished-run duration stops at its end time, local CUDA capability stays separate from remote
  telemetry, and checkpoint preparation precedes model setup and evaluation.
- Dataset warnings show guidance before optional sample details and offer a direct next step.
  Datasets without validation pages declare this; post-training evaluation requires held-out pages.
- The primary navigation now groups work into Archive, Recognize, Annotate, Fine-tuning and Models.
  Results, benchmark and Playground stay one contextual tab away in their respective workflows.
- The training form is recipe-driven: choosing a model applies its official defaults and allowed
  train types; presets no longer override the learning rate.
- Training progress now separates run status from the selected executor; raw logs open only on
  demand, and the dashboard avoids duplicate post-run metrics. Evaluation's unavailable-model
  actions now use their localized labels and guidance.
- The preflight checks the chosen toolchain instead of always MonkeyOCRv2.
- The ms-swift model cache is **shared and persistent** (`$HOME/.cache/modelscope` remote,
  `<data>/cache/modelscope` local, `model_cache` override) instead of a directory inside the run,
  which re-downloaded tens of GB per run and vanished with a remote `/tmp`; `use_hf` selects
  HuggingFace over ModelScope.
- dots.ocr uses `eager` attention (transformers rejects FlashAttention2 for its vision tower) and
  caps images at 1 MP; Unlimited-OCR/DeepSeek-OCR-2 keep their 8192-token length, below which the
  image-token count crashes the loss.
- Dataset page: removed the per-model "prepare training" buttons; training preparation belongs to
  the Training Center. Removed `alternative_training.py`, `paddle_training.py` and the ERNIEKit VLM
  export (`vlm_*`) — superseded by the recipe views.
- The bundled domain profile is now `shipping-registers-1900s`, in English and without corpus
  names. Projects that saved the old id keep working: it maps to the new one.
- `AGENTS.md` (product spec and agent rules) is now in English and up to date: Univer table
  workspace, current repository structure and schema, distribution with uv, releases, the
  English-only rule for new code, docs and commits.

### Fixed
- **Provisioning no longer touches the system pip/wheel.** The onstart upgraded pip/wheel with
  the image's Debian Python before creating the venv; Debian's `wheel` has no RECORD and the
  upgrade aborted the install (`Cannot uninstall wheel ... installed by debian`). The venv is now
  created first and all package installation happens inside it.
- **GLM-OCR dataset images are relative to the run's dataset directory** (`images/<file>`), as
  LLaMA-Factory documents; the canonical absolute crop paths were not the documented layout. The
  GLM view always materialises the pixels, local or remote.
- **Approved-only datasets skip tables with unverified prefill cells** instead of training on the
  model's own unverified text; the report names the skipped table and the unverified count.
- Remote paths starting with `$HOME` (the ones the Vast rent flow returns for the venv and the
  training repo) were quoted literally, so `cd` and `dirname` looked for a directory named
  `$HOME`; generated training and merge scripts now expand the variable and still quote spaces.
- **Apple `swift` was mistaken for ms-swift** on macOS (`shutil.which("swift")`), so a local merge
  tried to run `Xcode`'s compiler and failed with a shell error. The probe now accepts only a
  Python console script; the panel says the toolchain is missing instead.
- A failed checkpoint preparation rendered the raw `ApiError: API POST …` and left the button
  enabled; it is now a titled notice with the job log, and the job itself never blocks the request.
- `scripts/cloud/setup_cloud_train.sh` installs torch from the index matching the host driver
  before the pinned recipe dependencies, and **skips it when the venv already has that CUDA** so a
  re-provisioning does not download ~800 MB again. It disables a shadowing `cuda-compat` library
  when a real driver is present.
- The provisioning script creates the empty `swift/llm/dataset/data/dataset_info.json` that the
  MonkeyOCRv2 ms-swift fork omits but imports at startup; without it `swift sft` failed in
  `register_dataset_info` with `JSONDecodeError` (local JSONL datasets need no entry).

## [0.3.0] - 2026-10-18

### Added
- **Install with one command**: `uv tool install tabularium`, then `tabularium`.
  uv provides a compatible Python, the interface is prebuilt, and the command
  opens the browser. Data lives in `~/Tabularium` (or `--data`), outside the
  package, and the credential encryption key is created on first start. Options:
  `--port`, `--host`, `--data`, `--no-browser`, `--version`.
- Releases also ship the wheel, checked by installing and starting it in CI.

## [0.2.0] - 2026-10-18

### Added
- **Releases with the interface prebuilt.** Installing from a GitHub release needs
  Python only: no Node.js, no git. Archives come with SHA-256 checksums.
- **Documentation site** at <https://nbadino.github.io/tabularium/>, in English:
  installation, configuration, supported models, local inference, cloud GPUs,
  fine-tuning, teams, troubleshooting and development.
- **Annotator / reviewer workflow.** Each page can be assigned to a distinct annotator
  and reviewer, with personal "to annotate" and "to review" queues, submission,
  change requests and approval checked by the server. An edit after approval
  invalidates it.
- **Team features.** A Share dialog for people and permissions (edit or read only),
  a read-only project view, ownership transfer and an activity feed. Admins can
  invite people by link; invited users choose their own password, and accounts
  created or reset by an admin must change it at first login. Users can edit their
  own profile.
- **Live presence** in the studio: see who else is on the page and who is editing,
  and load their changes without reloading. Unsaved work is never discarded.
- **Multi-model benchmark** on a dedicated page: pick models and approved pages, and
  compare layout (IoU 0.5 / 0.75), reading order, table structure and CER/WER side
  by side. Local models are started and stopped one at a time without touching the
  active inference profile; results appear as each model finishes, and a
  tables-only mode ignores layout and labels. Reports are written to disk, never to
  the database. Pages can be approved in bulk.
- **Training recipes per model**: every open-weight model declares its toolchain,
  official documentation, training types, data format and maturity. Wired through
  ms-swift: MonkeyOCRv2, Qwen3-VL, Unlimited-OCR, DeepSeek-OCR-2, GLM-OCR,
  MinerU2.5, dots.ocr. A setup script prepares a GPU host for training, and on
  Vast.ai renting an instance can prepare it automatically.
- **Gemini 4 Argon** through the OpenCode gateway, as an external endpoint: one
  END2END generation returns header, issue number, date and the table in OTSL, so
  it works in Recognize and in the Playground.
- **Unlimited-OCR on Apple Silicon** through MLX (`mlx-vlm` ≥ 0.6.4), with `bf16`
  and `8bit` variants, an anti-loop guard and a dedicated MLX server.
- **Native folder picker**: Browse opens the system folder dialog when the server
  runs on your computer, and falls back to the web browser otherwise.
- Table schema hints per project, passed to models that accept them.
- A single version for backend and frontend, managed by `scripts/version.py`.

### Changed
- README rewritten for researchers; detailed guides moved to the documentation site.
  Italian-only guides were replaced by English ones.
- Studio: views always reachable, Recognize always visible, secondary commands under
  Options; changing page or project waits for canvas and drafts to be saved. The
  table workspace now runs on Univer.
- Models hub: choosing "This Mac" for a model with several MLX variants asks which
  quantization to use; the choice can also be changed later in Settings → Models.
- Studio, Results and Projects: clearer page status at a glance; the transcription
  view no longer traps you without a way back.

### Fixed
- MLX variants and memory: the "runs on this Mac" verdict only looked at the default
  variant, so on an 8 GB Mac Unlimited-OCR was reported as not fitting even though
  the 8-bit variant does. Each variant now declares its own size, and without a
  saved choice the largest one that fits is used.
- Unlimited-OCR on 8 GB Macs: MLX's buffer cache held on to freed memory and the GPU
  timed out on the first page. Up to 12 GB the server now starts with the cache
  off and clears it after each page.
- Recognition with a local model: if the server dies mid-page, the session restarts
  it on the same port and retries that page once, instead of failing it and every
  page after it.
- Approved pages and model drafts: re-running recognition on an approved page added
  unconfirmed drafts that evaluation and export treated as ground truth. On approved
  pages only confirmed blocks now count.
- The backend setup script no longer warns that OCR is missing when it is installed.

## [0.1.0] - 2026-09-01

### Added
- Recognition, annotation, dataset export, training and evaluation workflow.

[Unreleased]: https://github.com/nbadino/tabularium/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/nbadino/tabularium/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/nbadino/tabularium/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/nbadino/tabularium/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/nbadino/tabularium/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/nbadino/tabularium/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/nbadino/tabularium/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/nbadino/tabularium/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/nbadino/tabularium/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/nbadino/tabularium/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/nbadino/tabularium/releases/tag/v0.1.0
