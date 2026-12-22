# Usability review with Mobbin — 17 October 2026

Second iteration of [UX_WORKFLOW_AUDIT.md](UX_WORKFLOW_AUDIT.md). The references
were found through Mobbin MCP and examined in the images of the screens
and flows, keeping Tabularium's visual system.

## References and application

| Mobbin reference | Observation on the screens | Application in Tabularium |
| --- | --- | --- |
| [Jasper — Projects](https://mobbin.com/screens/df7e838c-7b55-42bd-bc44-937643112f63) | List, search and create button are separate from the form. | Projects opens the list with search by name and "New project" in the header. |
| [GitLab — Projects](https://mobbin.com/screens/62ceb090-e212-467b-9952-5896f14a14c4) | The New project command is visible next to the title; search filters the list below. | Search with a no-match state and a command to clear the filter. |
| [Copilot — Project creation](https://mobbin.com/flows/9a1d4ac4-e160-4bc7-8a70-d4b02ed82403) | Creation opens in a dedicated window and ends in the project. | Dialog also reachable from `/progetti?nuovo=1`, returning to the created project. Import comes afterwards, as Tabularium's API already provides. |
| [Asana — File import](https://mobbin.com/flows/24044b8f-3b0c-461c-9b9b-5cc91142148f) | Import presents one precise task with a short explanation and an explicit action. | On the project page the import instructions stay readable; duplicates in the empty state are reduced. |
| [Cohere — Chat model creation](https://mobbin.com/flows/cf96b131-307d-45e9-8932-ab9a34272b54) | The overview introduces the activity before the technical steps; the flow separates data, review and configuration. | Fine-tuning opens an overview with next step, state and access to the tools. |
| [Cohere — Model status](https://mobbin.com/screens/dd89e83a-58b4-4483-9b75-b41581b17c6b) | Status, data and performance are visible in the model's context. | Every tool in the overview states the available state of the project. No metrics or progress are invented. |

## Changes

1. **Projects: the list first.** The permanent form took space away from people who
   wanted to go back to work. It now appears on request, with search in the list and
   explicit recovery when there are no matches.
2. **Fine-tuning: orientation before configuration.** New route
   `/fine-tuning`, with subsections Overview / Dataset / Training /
   Evaluation. The next action depends on the state read from the server:
   import, review, dataset, configuration, monitoring or evaluation.
   The tools stay reachable even when they are not the suggested step.
3. **Missing states and errors kept apart.** The overview waits for the responses;
   a network error shows an error and a reload attempt, instead of
   declaring that the project has no data or runs.
4. **Readable descriptions.** `PageHeader` wraps: it no longer truncates the purpose
   of the screen to one line with a tooltip. Title and action can wrap.
5. **Project actions.** Deletion moved to "Other actions", keeping
   the existing confirmation. For projects with pages, the difference between
   persistent recognition, annotation and optional fine-tuning is explained.
6. **Models: consistent entry points.** The link to fine-tuning leads to the
   overview; the temporary trial stays a separate activity.
7. **Keyboard.** Modals keep the focus while being filled in, without
   restarting the focus trap at every new callback from the parent. The Name field
   receives the focus on opening; Escape reads the current callback and returns
   the focus to the opening command. Going back to Projects from the rail does not reopen an
   old creation dialog.

## Checks

- Browser, real instance, read-only: project search, empty filter, new
  dialog, continuous typing, Escape, overview of the project without gold.
- Browser, isolated instance with synthetic data: creation from the dialog and arrival
  in the project; overview for an empty project, a project to review and a dataset
  already built; navigation to dataset and tools; Italian, English and
  French with correct counts.
- Frontend: typecheck and build completed; **35 files, 207 Vitest tests passed**.
  Regressions added for search/creation, modal focus, next step,
  loading error and return to the list.
- No backend change in this iteration. The limits of the initial audit
  on GPU training, VLM evaluation and collaboration remain as documented.
- The synthetic project created for testing is in the temporary root
  `/tmp/tabularium-ux-audit`, separate from the user's data.

## Screens of the implementation

![Fine-tuning overview](screenshots/mobbin-finetuning-overview.jpg)

![Project list](screenshots/mobbin-projects-list.jpg)

![Project creation](screenshots/mobbin-project-create.jpg)
