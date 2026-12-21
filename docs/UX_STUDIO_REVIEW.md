# Studio: usability, assignments and review

Check of 18 October 2026. Scenario: internal team with administrator, annotators and reviewers.
This iteration completes the assignments and the hand-over to review postponed in the
[workspace](UX_TEAM_WORKSPACE.md) analysis, and works on the existing table editor.

## Workflow

The project owner or an administrator assigns a page to an annotator and to a
distinct reviewer. Both must already be able to edit the project: assigning a task
does not grant access. The page list offers the filters **To annotate** and **To review**.
The command in the header changes with the work: **Assign page**, **Send to reviewer**,
**Review**, or the current state.

The annotator saves and submits; the reviewer can approve or ask for corrections with a
required note. After the corrections a new submission is needed. The server records the
authenticated user, prevents self-approval and checks both the assignment version and the
annotation revision. The old endpoints for single approval, bulk approval and recording
reviews do not bypass this path on assigned pages. A change made after
approval sends the assigned page back among those to review.

Pages without an assignment keep the previous approval path. No global
"reviewer" role was added: the task on the page adds to the editor permission.
An assignment does not block editing by the project's other editors.

## Inventory and changes

| Function | Behaviour and change |
|---|---|
| Project and pages | Context from the URL respected at once; the first available personal task opens; changing page and project waits for canvas and draft saves |
| Personal queue | Filters for assigned annotations and pending reviews, person visible next to the page; assignment per single page |
| Studio views | All, Canvas only and Transcription only always reachable from the header; Canvas only really hides the content panel |
| Workspace | Three resizable columns; widths adapted to the available space; one row of repeated commands on the canvas removed |
| Drawing and navigation | Select, rectangle, polygon and pan; P/H shortcuts connected to the tools; canvas commands disabled when the view is hidden or busy with prefill |
| Content and order | Compact count, class, verification and transcription in the panel; renumbering, rules, classes and table schema gathered in Options |
| Drafts | Writes queued, keeping the last change; confirming, changing class and discarding synchronise the revision; a save error prevents internal page/project navigation |
| Recognition | Visible button; engine choice in the dialog before running, also on an empty page; Add / Replace drafts / Replace all modes kept |
| Tables | Sheet and scan side by side; text editing, verification, merges, rows/columns, column operations, OTSL and arithmetic checks remain available |
| Sheet responsiveness | Selection and scroll do not serialize the workbook; artificial mount delay and row-by-row reveal removed; duplicated native structural commands hidden |
| Saving tables | Closing and returning to the Studio wait for the save; the separate window recovers the block's real context; the Studio's PATCH/PUT/DELETE send the expected revision |
| Collaboration | Review hand-over state updated by the live channel; concurrent saves rejected with a conflict; no automatic merging of changes |
| Rectification and geometric detection | Existing paths kept; no extension of the deprecated detector or change to the pixel/master contracts |

The old autosave could mark a modified page as clean while a request was still
in flight, or swallow an error and allow navigation. It now distinguishes the version
of the local changes, keeps the dirty state and propagates the failure. External writes
(table, class, confirmation and draft transcription) are serialized with the canvas.
The remote-change notice does not stay visible when the event corresponds to the save just
confirmed by the server.

## Mobbin references

Consulted through Mobbin MCP, with previews actually viewed:

- [Ditto — status and assignment in the document's context](https://mobbin.com/screens/e05f7c4f-20a9-4a25-ab85-84897a3f1b6d): review action and person next to the work.
- [Framer — canvas with side panels](https://mobbin.com/screens/f4ea8508-4311-4c84-a9a6-a2b89eee8454): local tools, central canvas, inspector and persistent navigation.

These references guide the hierarchy and position of commands; the annotation flow stays
specific to Tabularium.

## Checks performed

Browser on an isolated authenticated local instance, synthetic data, two simultaneous sessions:

- assignment to two distinct people; submission; request for corrections with a note; change of
  the title; new submission; reviewer's approval; live updates in the other session;
- entering and leaving Canvas only / Transcription only; P/H shortcuts;
- correcting a draft and changing page immediately, returning with the text kept, confirming
  the draft and seeing it appear on the canvas;
- opening the Recognize dialog with engine and replacement mode; opening the rules;
- synthetic 150 × 8 sheet: editing B2, losing verification only on the edited cell,
  autosave, closing and reopening with the value kept; inserting a row and undoing.

The 1,200-cell sheet is a synthetic stress test: the demo scan next to it is a
small table and is not the ground truth of that sheet.

Automated tests: 230 frontend and 76 targeted backend passed; typecheck and build passed.
They cover, among other things, permissions, migration, stale versions and rollback, blocking of
alternative approval paths, submission after flush, required note, saves in progress, draft
retries and selection of the sheet's mutations. The grid functions have tests for structure,
merges and provenance. Not every combination of the tools was repeated in the browser.

![Studio with review completed](screenshots/studio-completed.jpg)
![Hand-over to the reviewer](screenshots/studio-review.jpg)
![Approval recorded](screenshots/studio-approved.jpg)
![Synthetic 1,200-cell sheet](screenshots/studio-table.jpg)

## Limits and next work

- Assignments per page, without bulk distribution or a personal queue across projects.
- Optimistic revisions, without CRDT, page lock or automatic merge. Recovering from a
  conflict may require choosing between local work and the version on the server.
- Changing page/project internally waits for the save; closing the browser and other
  global exits keep the emergency save, without a guarantee when the network is down.
- The Univer bundle is still large (about 1.68 MB gzip): removing useless work during use
  does not prove an improvement in initial loading on every machine. No performance
  benchmark on a large real archive was completed.
- Recognition with GPU/provider, neural rectification and training were not run during these
  tests; no new conclusion on model quality. No real annotation was modified.

## Follow-up — 23 October 2026: table editor header

The top of the editor was reduced to two levels. The first holds the return to the
Studio, the short title with the block id and the block verification; the second holds the selected
range, verified cells, any failed sums, *Structure*, undo/redo and a single
save control. Grid size, header rows, separation and column
actions are behind *Structure*. The crop/full-page switch is an icon control in the
header of the scan; closing windows no longer prints the word "Esc". The long
explanation of verification stays available as an accessible description and tooltip, without
taking a permanent row.

Mobbin references viewed for the hierarchy:

- [Supabase — Table Editor](https://mobbin.com/screens/498fe53a-4528-4853-a523-5bfc8cb3cd56): a
  single header for context and actions, with the table as the main surface.
- [Rows — spreadsheet workspace](https://mobbin.com/screens/bdd4f832-894d-426a-836d-d06ae0592060):
  sheet controls that are compact and secondary to the data.
- [Braintrust — dataset table](https://mobbin.com/screens/d85127c1-51dc-449e-8ba6-fe6c19d1efc2):
  state and tools in a dense bar, without duplicating the counts in the body.
- [OpenAI Platform — data table](https://mobbin.com/screens/4abaa3f1-e023-44bc-9b4c-63214e7e7f0a):
  navigation on the left, actions on the right and a compact view switch.

Checked in the browser on the local instance, both in the Studio window and in
`/tabella/:blockId`: loading the 71 × 9 grid, *Structure* menu, switching to the full page,
undo/redo disabled without history, saving in the clean state. Typecheck, build and 244 frontend
tests passed.
