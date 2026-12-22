# Team UX and lighter screens

Check of 18 October 2026. Scenario chosen by the user: internal team with administrator,
annotators and reviewers on shared projects. The follow-up request also gives priority to
removing texts, duplicated titles and waits in navigation.

## Problems observed and changes

| Problem | Change made |
|---|---|
| It is not clear who owns a project or why it is visible | List with owner, effective access, active people and own/shared filters |
| Choosing a person immediately gave them editor access | Choose the person, choose the permission, explicit Add button; read-only by default |
| The global role can differ from the one on the project | Capabilities computed by the backend in the project response; nothing inferred from the global role alone |
| A reader entered the editor | Separate reading view of scans, text and merged cells; no editor or autosave mounted |
| A direct URL opens the table out of context | Context resolved by a server-protected GET of the block; the query determines neither the permission nor the block's page |
| General explanations repeated above every activity | Compact PageHeader and explanations under Guide, closed by default |
| Fine-tuning repeated the navigation, the next step and three descriptions | One next action, three rows with state and link; subsections visible on entering each tool |
| Menus and pages seemed to wait their turn | Removed 700 ms of opening, item entrances with 150–550 ms delays and 450 ms of closing; no global animation on page change or modules appearing on scroll |
| Every page asked for data it does not use | Training avoids a second status and the recognition list; Dataset avoids the second dataset load and the recognitions; Evaluation avoids the recognitions |

No permission cache or early loading of the editors was added. Permission reads
stay up to date from the server; the large Univer bundle is still loaded on demand.
The build still reports its weight: this iteration does not prove an improvement in sheet
times on large archives or in provider latency.

## Effective access

| Access to the project | View | Annotate / correct / approve | Manage access / delete |
|---|---|---|---|
| Owner | yes | yes | yes |
| Editor, shown as Can edit | yes | yes | no |
| Viewer, shown as Read only | yes | no | no |
| Instance administrator | yes, on every project | yes | yes |

The global role also governs instance functions, such as creating projects or managing users.
It does not replace the member permission. `ProjectOut.access` holds role, source, `can_edit` and
`can_manage`. `members_count` counts the active people assigned, including the owner,
not all the implicit administrators. The dialog states the administrators' access.
An older backend that does not return the capabilities does not open the editor for members that cannot be verified.

A reviewer who corrects or approves has editor access. The next iteration introduces
assignments and a separation between annotator and approver on assigned pages:
see [Studio and review](UX_STUDIO_REVIEW.md). The reading view stays a reading surface.

## Mobbin references consulted

- [MagicPath — sharing](https://mobbin.com/flows/8268ffe0-4c03-475a-bfe4-0b14f4dbcbd8):
  selection of people and role before the explicit invitation.
- [Descript — projects and sharing](https://mobbin.com/flows/5ec6803a-22d6-4379-af57-e10a46c47b4c):
  Owned by me / Shared with me distinction and confirmation of sharing.
- [Height — workspace](https://mobbin.com/screens/6d955cd7-83eb-4b39-987c-65d3dd4196c9) and
  [Wrike — team](https://mobbin.com/screens/a34c0ecc-afaa-48fc-8230-8a1e436188cb):
  team context close to the work. No widget dashboard is introduced without need.

## Checks

Browser on an isolated authenticated instance, with synthetic pages and accounts:

- owner: own/shared list, shared filter, people dialog, choice without writing,
  explicit addition and count update;
- reader: sees only the shared project, no New project command, import and approval
  disabled in the detail, no deletion;
- Studio: scan and saved table readable without an editor;
- URL `/tabella/2?page=999&project=999`: read-only and link to the block's real page.

Automated tests for differing global/project access, no exposure to outsiders,
block context, selection/confirmation of sharing, reader/editor choice,
wrong query, merged cells, safe text rendering and closed/open Guide.
The live channel is covered by the backend tests; no simultaneous browser session
of two editors was run. The real data was not modified.

![Reading view](screenshots/team-reader.jpg)
![Compact fine-tuning](screenshots/team-finetuning.jpg)
![People and access](screenshots/team-sharing.jpg)

## Next product work

Update: points 1 and 2 are implemented in [Studio and review](UX_STUDIO_REVIEW.md),
which also includes simultaneous tests with two editors and sheet optimisations.
The following list keeps the priorities that emerged in this first analysis.

1. Assign pages to people and make a personal work queue visible.
2. Separate annotation, review request and approval, deciding whether to prevent self-approval.
3. Define the behaviour for two editors on the same page: presence, conflict, recovery.
   Optimistic revisions remain the existing protection; it is not a collaborative CRDT editor.
4. Extend the presentation of permissions to the dataset, training, benchmark and recognition commands:
   the backend already protects them, but the reader UX of these surfaces still needs work.
5. Measure initial loading and sheet opening on a large corpus and reduce the editor's
   bundle where possible. Removing decorative waits does not replace profiling.
