# Workflow audit — 17 October 2026

Check carried out in the browser on the existing instance (`127.0.0.1:8787`) and on
an isolated instance (`127.0.0.1:8788`, data in `/tmp/tabularium-ux-audit`).
Creations, imports, recognition and corrections used only a synthetic
scan; the user's projects were viewed without modifying them.

## Problems fixed

- Fine-tuning hidden at the bottom of the Models configuration: it now has a global
  entry and three persistent subsections, Dataset → Training → Evaluation.
- No clear way to create another project when an archive already exists:
  Projects is in the rail and New project is also reachable from Recognize and Archive.
- Creation tied to an absolute path on the server even for people who want to upload
  from the browser: now you choose the source, a name is enough in the browser path,
  and you enter the newly created project at once. It becomes the active project.
- Import hard to tell from scanning: single images/PDFs and folders from the
  computer have explicit buttons; scanning the server folder appears
  only when the project has one. Activity, protocol and pilot are folded.
- Playground without an obvious purpose: renamed Try a model, with an explanation
  of the temporary result and a link to Recognize to save and review it.
- Local incompatibility warning while the MLX model answers: removed;
  the verdict also uses the model's local compatibility. Readable names and
  destination without duplicates in the Recognize summary.
- Training that declares the dataset missing but sends you to the Studio: it sends you to the dataset.
- Prerequisites derived from completing the whole archive: they now depend on the
  single activity. An approved sample is enough to prepare the data and evaluate a
  baseline; a useful dataset is enough to move to training.
- An empty dataset considered ready: excluded from `datasetUsable` and declared
  as a prerequisite to resolve, even when the export files exist.
- OCR trial showing errors from the switched-off VLM: the warnings follow the chosen engine.
  Changing page also clears the text and overlay of the previous trial.

## Browser checks

| Path | Outcome and limit of the check |
| --- | --- |
| Project → import from the browser | Created without a server folder, uploaded a PNG, registered one page with a preview. |
| Project → server folder | Created with a synthetic folder, registered one page from the folder. |
| Project → Recognize | The new project is already selected. |
| Recognize → Results | Local OCR completed: five blocks on the synthetic page. |
| Results → export | Downloaded and read the original TXT; the five recognized lines are present. |
| Results → Studio | Corrected and verified five blocks, reordered them, approved the synthetic page. |
| Studio → table | Opened the working view of an existing table, 67 × 12, without editing it. |
| Annotations → dataset | Generated one layout sample and five text samples from the approved page. |
| Fine-tuning → Train | Checked entry, subsections, GPU choice and block for an empty dataset with the right link. No GPU run started. |
| Fine-tuning → Evaluate | Checked the block without gold and the link to the Studio; no VLM evaluation run. |
| Models → configuration | Inspected active model, destination and checklist; no change of model or provider. |
| Models → Try a model | Ran an OCR trial: five temporary blocks; checked the entry to persistent recognition. |
| Archive | Inspected corpus, filters, page wall and links to the activities. |
| Account → Settings | Inspected entry, areas, profile and access to Users; no change to credentials, permissions or accounts. |
| Languages | Checked project creation in Italian, English and French; Italian restored. |

## Automated checks

- Frontend: typecheck and build completed; 32 Vitest files, 200 tests passed.
- Backend: projects, authentication, dataset and i18n catalog, 52 tests passed.
- Regressions added for a project without a folder + upload + preview, empty
  dataset, partial sample, baseline before training and active parent section.
- `git diff --check` without errors.
- The build still reports the large chunks of the Univer sheet and the dictionaries:
  they do not prevent the build; they were not changed in this work.

## Limits and remaining observations

Creation without a folder needs the updated backend: the process already
listening on 8787 must be restarted. The frontend build is already up to date; the new API was
tested on the isolated instance. No servers were rented and no
training or VLM evaluation was started; these paths need a check with a chosen GPU and
model. Setup/login/invitation/password were not walked through again in the browser:
the existing instance was already authenticated; the auth suite passed.

During quick corrections on the isolated instance with authentication disabled
a live notice attributed to "local" appeared after one's own change. The data
was saved and approval succeeded; the race between the REST response and the WebSocket
echo in collaborative work remains to be checked separately. Live
collaboration was not changed in this work.

## Screens

![Project creation](screenshots/ux-project-create.jpg)

![Fine-tuning](screenshots/ux-finetuning.jpg)

![Try a model](screenshots/ux-try-model.jpg)

## Follow-up — 21 October 2026

See [browser use-case verification](UX_USE_CASE_VERIFICATION.md) for the subsequent browser audit, synthetic recognition-to-dataset walkthrough, implementation changes, screenshots and explicit verification limits.


## Follow-up — 23 October 2026: live training visibility

The live monitor exposes current/next stage, separate phase and rental durations,
dataset composition, real optimizer progress, trainer ETA and latest recorded
activity. File transfer progress uses measured completed files and bytes; provider
container substeps are named without fabricated percentages. Steps are shown once,
instant GPU memory is no longer called a peak, and empty quality panels are hidden.
A run reaching its last step is distinguished from a usable, evaluated checkpoint.
See [the trial record](APPROVAL_EXPORT_REPAIR_20261023.md) for real outcomes and limits.
