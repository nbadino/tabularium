# Design

<!-- impeccable:design-schema 1 -->

The visual system of Tabularium, recorded from the code as built, not from intentions.
Mode: **Operate**. Source of truth: `frontend/src/index.css` and `frontend/src/app/`. If this
file and the code disagree, the code wins: fix this file in the same commit.

## Thesis

**Quiet work surfaces.** Sections are separated by whitespace and plain headings; containers are
reserved for documents, data grids, dialogs and warnings that need an action. The interface stays
dense where the work is dense, because the real user makes about 1,000 discrete edits over 200
pages and needs to see a lot at once.

**Hierarchy:** every work area has an accessible name; avoid duplicated tabs and titles.
Containers that only do layout need no header. No action appears only on hover, and no button
relies on its icon alone (one declared exception: the narrow Studio bar, below).

The first version (August 2026) was a mosaic of ruled modules with red and black tabs. That
grammar is gone from the code; class names such as `.mod-tab` survive, their look does not.

## Surface

Light, for a material reason: the content is ink on paper (scans of newspapers and statistical
volumes, often yellowed) and reads best on a paper ground. There is no dark theme: a choice, not
an omission. The neutrals are **warm**, leaning brown rather than cold grey, so they do not clash
with yellowed scans.

| Role | Token | Value |
|---|---|---|
| Sheet | `--color-sheet` | `#ffffff` |
| Fill (active tab, hovered row, logs) | `--color-fill` | `#f6f4f2` |
| Second fill (disabled, skeletons) | `--color-fill-2` | `#edeae6` |
| Rule | `--color-rule` | `#e5e3e1` |
| Strong rule (major divisions) | `--color-rule-strong` | `#d7d4d1` |
| Field border at rest (3.6:1 on the sheet) | `--color-rule-field` | `#857f7a` |
| Ink | `--color-ink` | `#111111` |
| Secondary ink | `--color-ink-2` | `#55504c` |
| Tertiary ink | `--color-ink-3` | `#68625e` |
| Light table (ground under a scan) | `--color-table` | `#e4e0da` |

No decorative gradients (one declared exception: the About page, below). Rules are 1px: the page is a printed sheet, not a surface with objects
on top. The light table carries a faint checker pattern, drawn in CSS.

**Measured corners, square data.** Controls and containers are rounded on one scale
(`--radius-sm` 4px for small buttons, `--radius-md` 6px for buttons and fields, `--radius-lg`
10px for menus and dialogs) and status badges are pills. **Data** keeps square corners: the scan,
table cells, the spreadsheet, ruled rows. There a corner is precision.

**Shadow means "above the page".** `.float-layer` (menus, dialogs, the zoom bar and notices over
the canvas) has a soft shadow: the plane sits over the page and can be closed. The app header
gets a faint one only while content scrolls under it. Nothing else has a shadow.

## The signal

`--color-sig` `#a3000e` marks **what is live**: the primary action, the current selection, the
mark under the active global tab, selected text, the text caret and the focus ring. Links and
destructive actions use the same red, and errors sit on its wash. The project's own tabs, the
fine-tuning steps and the steps of the Models page mark the active item in ink, not in red.

There is a single, deep red: 8.2:1 on white and for white on top of it, so it holds at small
sizes. The tokens stay separate because the roles are:

- `--color-sig-plate`: solid plates with white text.
- `--color-sig-text`: red on white at small sizes.
- `--color-sig-hover` `#86000b`: the primary button on hover. It darkens, because lightening
  would bring back a bright red.
- `--color-sig-wash` `#fdecec`: ground of the live row or cell, and of an error.

Warning and confirmation have their own channels: `--color-warn` `#8a5a00` on
`--color-warn-wash`, `--color-ok` `#0a6c3d` on `--color-ok-wash`. Alarms also carry the
`IconAlert` triangle, so shape tells them apart before colour does.

**Accessibility rule:** no state is communicated by colour alone. Every state is a word in a
`.badge`; colour reinforces it (`app/ui.tsx` → `Badge`, `lib/vocab.ts` → `STATUS_TONE`).

## The mark

A table whose header row and middle column are merged cells, which read as a **T**
(`app/Logo.tsx`): the structure Tabularium recovers from a page. One colour, ink on paper or white
on ink, never red (red is the signal) and never recoloured, outlined or tilted. It is legible down
to 16px. The wordmark "Tabularium" (Archivo 600) stands next to it in the header and on the
sign-in page; the mark alone is only the tab icon (`public/favicon.svg`, same path, checked by
`Logo.test.tsx`).

## Classes on the scan

Class boxes (`services/labeling.py`) are **period inks**: earths, browns and greens, such as umber
`#5c4033` for Title, moss `#4b5d16` for Text, verdigris `#1f6b5e` for Table and dark ochre
`#7a5a12` for Section-header. They belong to the same warm family as the paper and sit on it like
pen notes; blues and violets, tried on real scans, clashed. The earlier yellows, white and pink
dropped to 1.1–2.0:1 on yellowed paper: every class is now between 4.3 and 7.3:1 (measured on
`#e9dcb0`), above the 3:1 required for outlines.

No class is red or pink: on the canvas, red belongs to the **selection** (outline, resize frame,
tab) and to the arrows of the reading flow, so the selected box is visible at once. The outline is
solid and the fill faint (~8%, ~5% for drafts) so the print underneath stays readable. The inks
are close to each other, so every box carries the **class name** in a tab.

## Typography

One compact grotesque at small sizes with tight leading, plus a machine voice. Both are
**self-hosted** in `public/fonts/`: the app is local-first and must not depend on the network.

- **Archivo (UI)**: variable 400–700. `--font-ui`.
- **Chivo Mono (machine)**: 400–600, with `font-feature-settings: 'zero' 1`. `--font-mono`. Only
  for what the machine produces or measures: paths, coordinates, JSONL, OTSL, logs, run ids,
  pixel sizes. Never as a "technical" costume.

Tabular figures are global (`font-variant-numeric: tabular-nums`): columns of numbers line up.

| Role | Size | Weight |
|---|---|---|
| Home title (`.home-title`), the only display size outside the About page | 28–44px, `tracking -0.035em` | 600 |
| Project title | 26px, `tracking -0.035em` | 700 |
| Page title (`PageHeader`) | 24px, `tracking -0.03em` | 700 |
| Section heading (`.mod-tab`) | 14px | 600 |
| Body | 13px | 400 |
| Dense text, tables, buttons | 12px | 400–600 |
| Label (`.lbl`), badge, small button | 11px | 600 |

The floor is 11px (`--text-2xs`), for labels only; text that carries information is 12–13px.
The 11px floor and CSS `--color-*` token definitions are enforced by
`frontend/src/designTokens.test.ts`. **Known debt:** standard 11–13px sizes use the named scale
tokens (`text-2xs`, `text-xs`, `text-sm`), except in `TableSeriesPage.tsx`; a small set of larger
display/heading `text-[14px]`–`text-[28px]` sizes (and one `text-[11.5px]`) remain written by hand.

## Sections

`.mod` + `.mod-head` + `.mod-tab` (+ `.mod-head-aux`) + `.mod-body` is a section with a plain
heading and no frame. A 16-field form, a metrics table and a Studio panel are the same object at
different densities. `Collapsible` is the same section with a folding body: the advanced training
hyperparameters live there, not in the main form.

Shared components are in `frontend/src/app/ui.tsx`: `Module`, `PageHeader`, `Collapsible`,
`ErrorNotice`, `WarnNotice`, `Notice`, `Badge`, `Progress`, `Modal`, `Field`, `Menu`, `Select`.

`Menu` is the shape of **rare** actions: a named button ("More ▾", the user name) that opens on
click, never on hover, and spells its commands out. What every page needs stays in view. States
follow the same principle: a problem is a badge, what is fine is a quiet ✓ with the detail in its
title, and a verified block shrinks to one row.

`Notice` is the outcome of an action in one line: one feedback channel per area. What breaks uses
`ErrorNotice`, which also says what to do next; raw exceptions never reach the screen
(`lib/errors.ts`).

`Progress` is a line that fills, never alone: the measure is written next to it
(`123 MB of ~1.8 GB`). Without a reliable total the bar is indeterminate. It never invents a
"step N of M" when the steps depend on what is really missing. The same discipline applies to
states: a live process is not a ready server, and until the endpoint answers the UI says
"loading", not "serving".

## Navigation

A persistent header, not a sidebar (`app/Layout.tsx`):

1. **One row**: the mark and name, the global sections (**Projects**, **Models** and **About**),
   active runs, search (⌘K / Ctrl+K), the language (IT / EN / FR) and the account menu, which holds
   users and settings, help and sign-out.
2. **Project bar**, inside a project: the project selector and **Pages / Recognition /
   To review / Search / Tables / Fine-tuning**.
3. **Fine-tuning steps**, inside that section: **Prepare the data → Train → Evaluate quality**.

**Projects is the home** (`pages/ProjectsPage.tsx`; `/` leads there). It opens on the work to go
back to: the page last opened in this browser, or else the project worked on most recently, with
its scan as the only picture. Below, each project says what is left to do (approved, to check, not
read) and what is being recognized now. Search appears from seven projects. Before the first
project the home is a drop zone; the files are sent once the project has a name.

The project is the container of the work and lives in the URL (`/projects/:id/…`), so there is one
project selector. Old routes redirect (`app/legacyRoutes.ts`). The Fine-tuning overview shows the
next step from the project's state; it does not advance by clicks and does not mistake a read
error for missing data. Evaluation can also measure a base model before any training. Comparing
models belongs to evaluation. The left column stays free for **context** (pages), never for
global links.

Changing from local to a remote provider does not change the workflow: page selection, progress,
results, review and export keep the same components, states and words.

On the Models page **configuration is a path in three steps (model, where, configure), not a
library with seven buttons per row.** "In use now" is always on top, then the three steps; the
completed ones show the choice made. The catalog offers neither downloads nor ports, because they
depend on where the model will run, which is not decided yet. Destinations say before the click
whether they accept *that* model (and if not, why), what they imply and what you will need; the
first workable one is marked as recommended.

**Where local runs is a property of machine + model, not of the operating system.** Every catalog
row carries the verdict for *this* machine, with the reason when it is remote only. A model with
no local path does not offer its download: weights that cannot be served are a dead end.

**Model parameters** are tabs by purpose (essentials, image, text, model pipeline, server). Each
value shows the official one next to it; what differs is highlighted, can be restored, is counted
on its tab and is listed under the tabs, so a difference never hides in a closed tab
([MODELS_UX](docs/MODELS_UX.md)).

The "configure" step is a **checklist**: numbered items, each with a written state and one action,
dimmed until the previous one is done (`app/models/Checklist.tsx`). Local: weights, server, check.
Vast.ai: account, GPU, server, connection. The state of every item comes from what is true now
(account, instance, remote log, tunnel), never from what was clicked, so a refresh loses nothing.

Settings has four areas (account, instance, data and backups, environment) as tabs, with the
choice kept in the URL (`?s=`). Model and provider are not duplicated there.

## Studio

The Studio header (`studio/components/StudioHeader.tsx`) holds the way back to the pages, the view
(all, canvas only, transcription only), which page this is, undo/redo and one closing action,
"Verify and go to the next" (Ctrl/Cmd+Enter). J and K change page when not typing.

The right rail is **one area**: the page content. Model output arrives live at the top, blocks are
corrected row by row below, and the reading order is handled from the rows themselves. When a run
ends its output box closes and leaves one row to reopen. Transcription rules are reference
material behind their own button.

That list is also the DOM equivalent of the canvas: blocks drawn on Konva do not exist in the DOM,
so they must live here as real rows, reachable by keyboard (arrows, Alt+arrows to reorder, Delete)
and readable by a screen reader.

In the bar above the canvas (`.studio-bar`) every control is 28px high. When the column is narrow
the bar measures itself and removes things in steps (`lib/fitRow.ts`, levels in `index.css`): page
name, key letters, the undo label, the names of inactive tools, then all names, then it tightens
the class and the gaps. Measuring instead of fixing breakpoints holds for the three languages.
**Declared exception** to "no icon-only button": in a narrow bar inactive tools keep only their
icon first, and every name stays available on hover and to screen readers. The save state sits
still in the top right corner of the sheet, because in the bar its changing words moved the
other controls.

## The path

The primary path is **select pages → recognize → check the results → correct or export**. Bulk
sessions belong to the backend, are saved page by page and continue if the browser leaves the
screen. When generation is over, inference can be switched off: results and corrections no longer
depend on the GPU.

No path is mandatory: recognizing alone, annotating by hand, and fine-tuning (dataset → training →
evaluation) are independent. Someone who only wants to recognize and export never crosses the
fine-tuning screens. When a prerequisite is missing, a page says so in one line with the link that
unblocks it.

The Projects list is where people come back to work: search and *New project* are at the top.
Creation lives in a dialog, also reachable at `?nuovo=1`. Deleting is a rare action in the
project's menu, with its confirmation.

## The About page

`/about` (`pages/about/`) is the one page that presents instead of working. It keeps the tokens, the
fonts and the ink mark, and declares its exceptions, all scoped to `.about` in `about.css`:

- **Size**: body 16px, section titles 30–46px, the name 40–64px.
- **Light**: the mark, the lit step of the plan and the scan sit on a light table that is switched
  on, a soft warm gradient. No other page has one.
- **Motion**: the mark enters once in 2.7s (lines of text, then cells, then the merges that make the
  T) and replays on click; the light behind it breathes slowly. The plan lights its steps in one
  pass and stops. All of it is off under `prefers-reduced-motion`.

The plan has the proportions of the mark. Text names the operation; no slogans.

## Icons

Drawn, never Unicode glyphs: `frontend/src/app/icons.tsx`. One stroke family (16 grid,
`stroke-width 1.5`, square caps, miter joins), so the marks belong with the 1px rules. Always
`aria-hidden`: the accessible name is on the control.

## Motion

Minimal and functional, with one curve, `cubic-bezier(0.16, 1, 0.3, 1)`. Under
`prefers-reduced-motion` content appears when ready and transitions are reset. Transitions always
name their properties, never `all`.

- **In-place change** (`.swap`, 140ms): a `clip-path` uncovers the content from the left.
- **Streaming** (`.stream-in`, 220ms): each piece of model output enters without moving what you
  are reading. `.caret` is the only thing that blinks, and only while the stream is open.
- **Entrances** (up to 200ms): `.enter`, list rows in sequence (`.cascade`, 18ms apart, all
  together from the tenth), images with `data-fade` once they load or fail. While data is on its
  way its **shape** is shown (`SkeletonLines`, `PageSkeleton`), not the word "Loading…".
- **Response**: a pressed button yields to 97% (100ms). Dialogs grow from 97% and close at once. A
  `Collapsible` folds in 140ms.
- **Shape changes**: a verified row that closes, or rows that change place, move to the new
  position (FLIP, 260ms, `lib/motion.ts`).
- **No waiting**: menus show every item on click. Changing page has no entrance animation or
  forced scroll, and nothing is revealed on scroll.

**The table view loads in one gesture**: a skeleton with the shape of the view until data arrives,
then the sheet as soon as the Univer canvas is ready. Selecting and scrolling do not rebuild the
`TableGrid`; only data mutations serialize the workbook. Structural commands are Tabularium's,
which keep merged cells and provenance; the duplicated native ones are hidden.

**Command palette**: a wide, low bar at the top centre with a short list below, each row saying
what it is (section, project, page, action). ⌘K or Ctrl+K from any screen
(`app/CommandPalette.tsx`). It replaces nothing: every command stays reachable by mouse.

## Browser surfaces

Themed from the palette, not left to defaults: `::selection`, `caret-color`, `accent-color`,
`scrollbar-color` and the WebKit scrollbars, underline offset. One focus ring:
`outline: 2px solid var(--color-sig)` plus a 1px `box-shadow` of the sheet, visible both on white
and inside a solid red plate.

## Language

The interface is in English, Italian and French (`src/i18n`), and English is the default. No raw
enum reaches the screen: it goes through `lib/vocab.ts`. Errors are never raw exceptions:
`lib/errors.ts` turns them into `{title, message, hint}` (what happened and **what to do now**)
with the technical text folded behind a "technical detail".

## Declared risk

Density without hierarchy becomes noise. What keeps it readable is one clear title per screen, one
main action and a disciplined red. The red is where the system slips most easily: several solid
red buttons on the same screen compete with each other and with errors.

The review of screens and flows from Mobbin is in
[UX_MOBBIN_REVIEW](docs/UX_MOBBIN_REVIEW.md).
