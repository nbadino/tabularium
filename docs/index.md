---
title: Tabularium
hide:
  - navigation
  - toc
---

<div class="tb-home">
  <div class="tb-hero">
    <div class="tb-lamp" aria-hidden="true"></div>

    <nav aria-label="Page sections">
      <a href="#plan">The plan</a>
      <a href="#example">Example</a>
      <a href="#capabilities">Capabilities</a>
      <a href="#structure">Structure</a>
      <a href="#get-started">Get started</a>
    </nav>

    <button type="button" class="tb-mark" aria-label="Replay the logo animation">
      <svg class="tb-hero-svg is-playing" viewBox="2 2 28 28" aria-hidden="true">
        <path class="tb-whole" d="M2 2h28v8.6H2zM2 12.4h8.4v7.7H2zM21.6 12.4H30v7.7h-8.4zM2 21.9h8.4V30H2zM21.6 21.9H30V30h-8.4zM12.2 12.4h7.6V30h-7.6z" />
        <g class="tb-blueprint" aria-hidden="true">
          <rect class="tb-bp-box" style="--bp-i:0; stroke:#5c4033" x="2" y="2" width="28" height="8.6" />
          <rect class="tb-bp-box" style="--bp-i:1; stroke:#4b5d16" x="2" y="12.4" width="8.4" height="17.6" />
          <rect class="tb-bp-box" style="--bp-i:2; stroke:#1f6b5e" x="12.2" y="12.4" width="7.6" height="17.6" />
          <rect class="tb-bp-box" style="--bp-i:3; stroke:#7a5a12" x="21.6" y="12.4" width="8.4" height="17.6" />
          <line class="tb-bp-line" style="--bp-i:0" x1="4" y1="5.2" x2="28" y2="5.2" />
          <line class="tb-bp-line" style="--bp-i:1" x1="4" y1="7.8" x2="21" y2="7.8" />
          <line class="tb-bp-line" style="--bp-i:2" x1="3.6" y1="16.2" x2="8.8" y2="16.2" />
          <line class="tb-bp-line" style="--bp-i:3" x1="13.6" y1="20.1" x2="18.4" y2="20.1" />
          <line class="tb-bp-line" style="--bp-i:4" x1="23" y1="25.8" x2="28.4" y2="25.8" />
        </g>
        <g class="tb-parts">
          <rect class="tb-cell" style="--i:0" x="2" y="2" width="8.4" height="8.6" />
          <rect class="tb-cell" style="--i:1" x="12.2" y="2" width="7.6" height="8.6" />
          <rect class="tb-cell" style="--i:2" x="21.6" y="2" width="8.4" height="8.6" />
          <rect class="tb-cell" style="--i:3" x="2" y="12.4" width="8.4" height="7.7" />
          <rect class="tb-cell" style="--i:4" x="12.2" y="12.4" width="7.6" height="7.7" />
          <rect class="tb-cell" style="--i:5" x="21.6" y="12.4" width="8.4" height="7.7" />
          <rect class="tb-cell" style="--i:6" x="2" y="21.9" width="8.4" height="8.1" />
          <rect class="tb-cell" style="--i:7" x="12.2" y="21.9" width="7.6" height="8.1" />
          <rect class="tb-cell" style="--i:8" x="21.6" y="21.9" width="8.4" height="8.1" />
          <rect class="tb-join-left" x="9.6" y="2" width="3.4" height="8.6" />
          <rect class="tb-join-right" x="19" y="2" width="3.4" height="8.6" />
          <rect class="tb-join-down" x="12.2" y="19.3" width="7.6" height="3.4" />
        </g>
      </svg>
    </button>

    <div class="tb-title">
      <h1>Tabularium</h1>
      <p>State-of-the-art OCR and fine-tuning for historical documents, made simple for researchers.</p>
      <div class="tb-cta">
        <a class="tb-btn tb-btn--primary" href="guide/installation/">Install Tabularium <span class="tb-btn-arrow" aria-hidden="true">&rarr;</span></a>
        <a class="tb-btn" href="models/">Supported models</a>
        <a class="tb-btn" href="https://github.com/nbadino/tabularium" target="_blank" rel="noreferrer">GitHub</a>
      </div>
    </div>
  </div>

  <section class="tb-w tb-project" aria-labelledby="tb-project-heading">
    <h2 id="tb-project-heading">The project</h2>
    <div>
      <p>Tabularium is an open-source application you install on your own server. It recognizes the text and tables of scanned pages with open-weight models. You correct the results in the same interface and can fine-tune a model on the corrected pages without writing a line of code.</p>
      <p>The name comes from the <em>Tabularium</em> of ancient Rome, the public archive that housed the state’s <em>tabulae</em>: its records and its tables.</p>
      <dl class="tb-project-facts">
        <div>
          <dt>17+ open-weight models</dt>
          <dd>Local CUDA, MLX, ONNX, and hosted APIs</dd>
        </div>
        <div>
          <dt>Local-first SQLite</dt>
          <dd>Your scans stay on your server</dd>
        </div>
        <div>
          <dt>Zero-code fine-tuning</dt>
          <dd>LoRA and full official recipes</dd>
        </div>
      </dl>
    </div>
  </section>

  <section class="tb-plan" id="plan" aria-labelledby="tb-plan-heading">
    <div class="tb-w">
      <h2 id="tb-plan-heading">The plan</h2>
      <p class="tb-lead">Each cell of the logo is a step. Both paths share the reviewed pages and can be followed independently.</p>
      <div class="tb-plan-body">
        <div class="tb-map" aria-hidden="true">
          <div data-cell="pages" style="grid-area: pages">Pages</div>
          <div data-cell="read" style="grid-area: read">Recognize</div>
          <div data-cell="review" style="grid-area: review" data-lit="">Review</div>
          <div data-cell="train" style="grid-area: train" data-off="">Train</div>
          <div data-cell="export" style="grid-area: export">Export</div>
          <div data-cell="evaluate" style="grid-area: evaluate" data-off="">Evaluate</div>
        </div>
        <div>
          <div class="tb-seg" role="group" aria-label="Workflow path">
            <button type="button" data-path="read" aria-pressed="true">Read an archive</button>
            <button type="button" data-path="train" aria-pressed="false">Fine-tune a model</button>
          </div>
          <ol class="tb-steps">
            <li><button type="button" data-cell="pages"><b>Import the pages</b><span>Images, PDFs, ZIP archives, IIIF manifests, or PAGE/ALTO/METS XML. Folders become collections.</span></button></li>
            <li><button type="button" data-cell="read"><b>Recognize</b><span>The chosen model reads the selected pages. Sessions run in the background and survive closing the browser.</span></button></li>
            <li><button type="button" data-cell="review" class="is-active" aria-current="step"><b>Review</b><span>Polygons, reading order, text, merged cells, and RTL scripts. Results stay drafts until verified.</span></button></li>
            <li><button type="button" data-cell="export"><b>Export or deposit</b><span>Searchable PDF, Markdown, text, CSV, JSON, assembled tables, or Zenodo Frictionless packages.</span></button></li>
          </ol>
        </div>
      </div>
    </div>
  </section>

  <section class="tb-example" id="example" aria-labelledby="tb-example-heading">
    <div class="tb-w">
      <h2 id="tb-example-heading">Example</h2>
      <p class="tb-lead">This table records the value of the sea-borne trade of Aden in pounds (1912–13 <em>Annual Statement of Sea-borne Trade</em>). The second digit of the first total is smudged in print and can read as 2 or 3; the sums confirm the 2. Edit any cell to recompute all 15 column sums live.</p>
      <div class="tb-sheet-frame">
        <div class="tb-sheet-bar">
          <span>Aden sea-borne trade, 1912–13</span>
          <span class="tb-sheet-bar__right">
            <span>15 column sums verified live</span>
            <button type="button" class="tb-replay-btn" data-aden-replay>Replay</button>
          </span>
        </div>
        <div class="tb-sheet" role="region" aria-label="Scan and editable transcription" tabindex="0">
          <div>
            <div class="tb-scan">
              <img src="assets/aden-trade.jpg" width="1740" height="735" alt="Printed table on yellowed paper: imports and exports of Aden from 1908-09 to 1912-13, merchandise, treasure and totals">
              <i hidden aria-hidden="true"></i>
              <span class="tb-read-line" aria-hidden="true" hidden></span>
            </div>
            <table>
              <colgroup>
                <col style="width: 17%">
                <col style="width: 21.4%">
                <col span="5">
              </colgroup>
              <thead>
                <tr>
                  <td colspan="2"></td>
                  <th scope="col">1908-09</th>
                  <th scope="col">1909-10</th>
                  <th scope="col">1910-11</th>
                  <th scope="col">1911-12</th>
                  <th scope="col">1912-13</th>
                </tr>
              </thead>
              <tbody data-aden-body></tbody>
            </table>
          </div>
        </div>
      </div>
      <div class="tb-sums">
        <p role="status" data-sums-status>
          <b data-sums-head>15 of 15 sums match</b>
          <span data-sums-detail>Totals are recalculated for every column as you edit.</span>
        </p>
        <button type="button" class="tb-btn tb-btn--sm" data-aden-reset hidden>Reset</button>
      </div>
    </div>
  </section>

  <section class="tb-capabilities" id="capabilities" aria-labelledby="tb-capabilities-heading">
    <div class="tb-w">
      <h2 id="tb-capabilities-heading">Capabilities</h2>
      <p class="tb-lead">One quiet workspace from raw scans to verified corpora, reproducible deposits, and custom checkpoints.</p>
      <ul class="tb-cap-grid">
        <li>
          <b>Local, cloud, and hosted inference</b>
          <p>Run models on NVIDIA or Apple Silicon hardware, rent GPUs on Vast.ai, RunPod, or Modal, connect over SSH, or use hosted OCR APIs with your own encrypted key. Persistent sessions keep running if you close the browser.</p>
        </li>
        <li>
          <b>Annotation Studio</b>
          <p>Edit layout boxes and polygons, reading order, right-to-left scripts, and multi-select regions alongside the scan. Keyboard-first navigation, undo/redo, live team presence, and transcription rules stay in view.</p>
        </li>
        <li>
          <b>Tables and arithmetic checks</b>
          <p>A spreadsheet workspace built for dense, borderless historical tables: drifting columns, merged cells, phantom-column handling, provenance tracking, and live column-sum verification.</p>
        </li>
        <li>
          <b>Search and review-by-doubt queue</b>
          <p>Full-text search across every page and table in your archive, paired with a review queue that puts first the pages where sums do not add up or two models read something different.</p>
        </li>
        <li>
          <b>Assembled tables and Zenodo deposits</b>
          <p>Stitch multi-page tables into continuous series and export searchable PDFs, Markdown, CSV, JSON, or Frictionless Data packages ready for Zenodo archival deposit.</p>
        </li>
        <li>
          <b>IIIF and standard XML import</b>
          <p>Pull folios directly from library IIIF manifests or ingest existing PAGE, ALTO, and METS XML archives alongside images, multi-page PDFs, and structured ZIP folders.</p>
        </li>
        <li>
          <b>Python and R API tokens</b>
          <p>Automate uploads, recognition runs, verification status, and dataset exports from research notebooks using scoped, hashed personal API tokens.</p>
        </li>
        <li>
          <b>Fine-tuning and benchmarks</b>
          <p>Export datasets in each model’s exact format, run LoRA or full training with official recipes and VRAM checks, and evaluate checkpoints on held-out pages with IoU, reading order, TEDS, CER, and WER.</p>
        </li>
        <li>
          <b>Multi-user research teams</b>
          <p>Role-based access (admin, editor, viewer), invite links, per-project sharing, annotator-to-reviewer workflows, and a multilingual interface in English, Italian, and French.</p>
        </li>
      </ul>
    </div>
  </section>

  <section class="tb-w" id="structure" aria-labelledby="tb-structure-heading">
    <h2 id="tb-structure-heading">Structure</h2>
    <p class="tb-lead">Annotations are stored in a format that does not depend on any model. You can switch models without losing your corrections.</p>
    <div class="tb-arch">
      <div>
        <h3>Your server</h3>
        <ul>
          <li>
            <b>Web interface</b>
            Shared projects and team review in English, French, or Italian
          </li>
          <li>
            <b>Tabularium service</b>
            Page preparation, model control, and training monitoring
          </li>
          <li>
            <b>SQLite database and files</b>
            Scans, blocks, tables, and verified corrections
          </li>
        </ul>
      </div>
      <div class="tb-link" aria-hidden="true">
        <div>
          Pages to read
          <svg viewBox="0 0 100 9" preserveAspectRatio="none">
            <path d="M0 4.5H100M93 .8 100 4.5 93 8.2" fill="none" stroke="currentColor" vector-effect="non-scaling-stroke" />
          </svg>
        </div>
        <div>
          Draft to check
          <svg viewBox="0 0 100 9" preserveAspectRatio="none">
            <path d="M100 4.5H0M7 .8 0 4.5 7 8.2" fill="none" stroke="currentColor" vector-effect="non-scaling-stroke" />
          </svg>
        </div>
      </div>
      <div class="tb-out">
        <h3>Model execution</h3>
        <ul>
          <li>
            <b>This machine</b>
            NVIDIA card or Apple Silicon
          </li>
          <li>
            <b>A rented GPU</b>
            Vast.ai, RunPod, Modal
          </li>
          <li>
            <b>Your compute server</b>
            Any host reachable over SSH
          </li>
          <li>
            <b>A hosted API</b>
            With your own key
          </li>
        </ul>
      </div>
    </div>
  </section>

  <section class="tb-start" id="get-started" aria-labelledby="tb-start-heading">
    <div class="tb-w">
      <h2 id="tb-start-heading">Get started</h2>
      <p class="tb-lead">Start locally in minutes, or connect a remote GPU when your corpus grows.</p>
      <div class="tb-start-grid">
        <a class="tb-start-card" href="guide/installation/">
          <b>Install Tabularium</b>
          <span>Set up locally with no GPU required.</span>
        </a>
        <a class="tb-start-card" href="models/">
          <b>Supported models</b>
          <span>What runs where, and official recipe status.</span>
        </a>
        <a class="tb-start-card" href="guide/cloud-gpus/">
          <b>Cloud GPUs</b>
          <span>Vast.ai, RunPod, Modal, and SSH hosts.</span>
        </a>
        <a class="tb-start-card" href="guide/training/">
          <b>Fine-tune a model</b>
          <span>LoRA and full training recipes per model.</span>
        </a>
        <a class="tb-start-card" href="guide/iiif/">
          <b>Import via IIIF</b>
          <span>Bring in folios directly from library manifests.</span>
        </a>
        <a class="tb-start-card" href="guide/deposit/">
          <b>Prepare a deposit</b>
          <span>Package verified tables for Zenodo.</span>
        </a>
        <a class="tb-start-card" href="guide/api/">
          <b>Python and R API</b>
          <span>Script archives and exports with API tokens.</span>
        </a>
        <a class="tb-start-card" href="guide/collaboration/">
          <b>Teams and review</b>
          <span>Roles, sharing, and live studio collaboration.</span>
        </a>
      </div>
    </div>
  </section>

  <section class="tb-end" aria-labelledby="tb-principles-heading">
    <div class="tb-w">
      <h2 id="tb-principles-heading">Principles</h2>
      <dl>
        <div>
          <dt>Model-independent data</dt>
          <dd>Coordinates are stored in pixels of the scan. They are converted to the model’s format at export.</dd>
        </div>
        <div>
          <dt>Human verification</dt>
          <dd>A model’s proposal is used for training only after a person confirms it.</dd>
        </div>
        <div>
          <dt>Confirmed deletion</dt>
          <dd>Every operation that can remove work asks for confirmation.</dd>
        </div>
        <div>
          <dt>Official recipes</dt>
          <dd>Prompts, coordinates, and training scripts follow each model’s original repository.</dd>
        </div>
      </dl>
      <footer>
        <span class="tb-end-mark" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 32 32" aria-hidden="true">
            <path d="M2 2h28v8.6H2zM2 12.4h8.4v7.7H2zM21.6 12.4H30v7.7h-8.4zM2 21.9h8.4V30H2zM21.6 21.9H30V30h-8.4zM12.2 12.4h7.6V30h-7.6z" />
          </svg>
        </span>
        <a href="guide/installation/">Documentation</a>
        <a href="https://github.com/nbadino/tabularium" target="_blank" rel="noreferrer">GitHub</a>
        <a href="https://github.com/nbadino/tabularium/blob/main/CITATION.cff" target="_blank" rel="noreferrer">Cite</a>
      </footer>
    </div>
  </section>
</div>
