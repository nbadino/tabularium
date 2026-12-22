---
target: frontend pages (M1 + studio)
total_score: 23
max_score: 40
na_heuristics: 
p0_count: 2
p1_count: 3
timestamp: 2026-08-26T17-23-25Z
slug: frontend-src-pages
---
# Critique — frontend/src/pages (Tabularium, M1 surface + M2 studio)

Method: dual-agent (A: design review · B: detector CLI evidence). Browser not available; evidence B from the detector with fixture validation. Detector: 0 findings on 20 files (regex-engine scope; DOM/computed-style rules not evaluated).

## Design Health Score: 23/40 (Acceptable)

| # | Heuristic | Score | Key Issue |
|---|-----------|-------|-----------|
| 1 | Visibility of System Status | 3 | Autosave + training polling + GPU readout good; scan without progress, report lost on navigation |
| 2 | Match System / Real World | 3 | Right domain vocabulary; raw `String(e)` exceptions and English enums in the Italian UI |
| 3 | User Control and Freedom | 2 | Backspace→delete committed by the 700ms autosave; no server undo, no beforeunload, no Stop confirmation |
| 4 | Consistency and Standards | 3 | Uniform patterns; primary color split (sky/emerald), page state in two idioms |
| 5 | Error Prevention | 1 | Frictionless delete-block, free-text paths, rebuild silently overwrites; only window.confirm |
| 6 | Recognition Rather Than Recall | 3 | Printed shortcuts, polygon hint, checklist; palette `short` codes without real hotkeys |
| 7 | Flexibility and Efficiency | 2 | Undo/hotkeys/autosave present; no metadata bulk edit, no next/prev page, click-by-click reorder |
| 8 | Aesthetic and Minimalist Design | 2 | ~16 training fields without disclosure; studio rail with 5 panels; Dashboard wastes cells on sysinfo |
| 9 | Error Recovery | 1 | Every catch = `String(e)` in a red box; no remedy, no autosave retry, truncated scan errors |
| 10 | Help and Documentation | 2 | "Guided" conventions checklist; zero onboarding towards "create project" |

## Design Specificity Verdict

Interchangeable dark-Tailwind admin template: `index.css` is one line, every surface is slate-950/900/800 + sky-600, nav icons are stock Unicode glyphs. Domain character only in the copy (shipping, casualties, OTSL). Nothing evokes the historical newspaper. Dashboard = sysinfo dump + internal milestone roadmap; sidebar footer "Milestone M0" (Layout.tsx:54). Detector: genuinely clean within regex scope, but the deficit is one of absence (character, hierarchy, protection) — not measurable by the detector.

## Overall Impression

The mechanics are right (debounced autosave, client undo, checklist, JSONL previews); safety and language fail where the product promises protection. Single biggest opportunity: put the newspaper at the centre of the home page.

## What's Working

1. Reliable studio data model (700ms autosave with id reconciliation, undo/redo with keyboard binding — AnnotationPage.tsx:263-294).
2. "Guided, not magic" carried out: polygon hint, reading order arrows, checklist, ms-swift JSONL previews (DatasetPage.tsx:189-205).
3. Consistent form language and empty states that point to the action (ProjectsPage.tsx:111-115).

## Priority Issues

1. **[P0] Annotation deletion is one key away from unrecoverable** (StudioCanvas.tsx:192-208 + autosave AnnotationPage.tsx:272-276). Fix: Delete+selection, undo toast with grace window, `beforeunload` on dirty. → `/impeccable harden`
2. **[P0] Project deletion protected only by window.confirm** (ProjectDetailPage.tsx:154-163). Fix: modal with typed confirm + content summary. → `/impeccable harden`
3. **[P1] No first-run onboarding** (DashboardPage.tsx:41-66, footer Layout.tsx:54). Fix: stateful next-step card; footer → app version. → `/impeccable onboard`
4. **[P1] Errors = raw exceptions without recovery** (everywhere). Fix: error mapping `{message, hint}`, autosave retry. → `/impeccable clarify`
5. **[P1] Studio inaccessible from the keyboard** (LayersPanel.tsx:71-95 hover-only, canvas without DOM, border-only focus, table modal without Escape/trap). Fix: focus-within, focus ring token, keyboard-operable LayersPanel. → `/impeccable audit`
6. **[P2] Training: 16 hyperparameters without disclosure + split primary action** (TrainingPage.tsx:237-365). Fix: Preset + "Advanced", single primary color, Stop confirmation, distinct terminal states. → `/impeccable distill`

## Persona Red Flags

- **Alex (power annotator):** ~1000 discrete edits for 200 pages (no bulk/copy-previous); no next/prev page; palette `short` codes promise missing hotkeys; Backspace deletes while typing.
- **Jordan (first-time archivist):** absolute path by hand without picker/validation; landing on sysinfo for maintainers; 2/7 placeholder nav items; checklist without explanations; no "you are doing well" signal before Dataset.
- **Sam (keyboard/screen reader):** canvas blocks without DOM, hover-only layer actions, color-only page state (AnnotationPage.tsx:382-386), functional 10px text, focus = border tint. Cannot annotate.

## Minor Observations

Raw English enums in the selects; alt = rel_path; scan report in lost React state; `output_dir: undefined as unknown as string` (TrainingPage.tsx:35); loss chart without axes, LR not plotted; redundant manual "Save"; no zoom indicator; no 404 route; h-64 thumbnail letterboxed on broadsheet.

## Questions to Consider

- Why is the newspaper not the home page? A wall of pages tinted by state would solve identity + onboarding together.
- If the conventions are the pedagogy, why passive checkboxes instead of live validation?
- What is the page state for if nothing reacts to it? "Next unannotated" should be the studio's default.
