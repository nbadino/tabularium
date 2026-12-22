---
target: frontend annotation and tables
total_score: 18
max_score: 40
na_heuristics: 
p0_count: 1
p1_count: 4
timestamp: 2026-08-27T11-16-54Z
slug: frontend-src-pages
---
# Critique — annotation and tables

**Mode:** Operate  
**Provenance:** dual-agent assessment; A examined UX and source without seeing B, B ran detector and browser without seeing A.  
**Target:** `/home/cappannonno/tabularium/frontend/src/pages` and the annotation studio.

## Verdict

The product uses very specific and correct concepts — OTSL, phantom columns, original crop, merged cells, prefill and reading order — but the heart of the interaction is still a CRUD editor that forces the user to compare photograph, grid and sliders mentally. The Studio's dark multicolour shell is also inconsistent with the light, square, single-red-signal system declared in `DESIGN.md`. The problem is not mainly aesthetic: irreversible operations and unverified states can contaminate the ground truth.

## Nielsen

| # | Heuristic | Score |
|---|---|---:|
| 1 | Visibility of system status | 2/4 |
| 2 | Match with the real world | 3/4 |
| 3 | Control and freedom | 1/4 |
| 4 | Consistency and standards | 1/4 |
| 5 | Error prevention | 1/4 |
| 6 | Recognition rather than recall | 2/4 |
| 7 | Flexibility and efficiency | 2/4 |
| 8 | Aesthetic and minimalist design | 2/4 |
| 9 | Error recovery | 2/4 |
| 10 | Help and documentation | 2/4 |
| **Total** | **Poor** | **18/40** |

## Cognitive load

Six failures out of eight: high. Toolbar and panels present too many simultaneous decisions; geometry, content and verification are not sequenced; weak boundaries are counted but not located; the sliders require remembering which line of the photograph is being corrected.

## Browser and detector evidence

The mechanical detector returned zero findings, but it does not model state transitions or destructive operations. In Chromium, at 1440×1000, a real 56×12 table showed about 8×8 cells; at 900×700 about 6×7, with double scrolling and no sticky coordinates. The temporary server and test files were removed; no Impeccable overlay was injected.

## Priority issues

1. **P0 — Approved state exportable by bypassing readiness.** The select called the generic PATCH for `approved/exported` too, bypassing `/approve`; the backend wrote the state without invariants. Backend fix applied during the audit.
2. **P1 — Destructive cell merge.** It keeps only the text of the top-left cell and discards the other contents, without diff, confirmation or undo.
3. **P1 — Destructive editor closing.** Escape, backdrop or Cancel discard even a long 56×12 session without a dirty guard.
4. **P1 — Uncertainty not located.** The detector's support becomes only "N weak boundaries"; it does not point to lines or cells and does not record accept/reject/verified.
5. **P1 — Geometry disconnected from the evidence.** The sliders are not overlaid on the photograph and could produce crossed lines; the backend discarded vlines/hlines on save. Backend persistence and monotonicity fixed during the audit.
6. **P2 — Density without context.** Sticky indices, current cell coordinates and synchronization with the photographic row are missing; at laptop width the canvas stays too narrow.
7. **P2 — Incomplete keyboard path.** Merge/range selection and geometry stay mouse-only.

## Persona red flags

- The expert annotator can neither undo a merge/detection nor jump to the next uncertain cell.
- The methodical validator has no diff, audit trail or proof that every warning has been resolved.
- The keyboard/screen reader user cannot correct ranges and bounding boxes precisely.

## Minor observations

- Phantom columns are shown but are not easy to mark/unmark.
- The entry to the table editor is duplicated between the Inspector and a separate button.
- The technical OTSL is not accompanied by a human summary of cells, merges and anomalies.
- The detector/model version and prefill configuration are not a visible part of the audit trail.

## Questions to Consider

- Should the UI priority be the safety of changes or direct manipulation of the boundaries on the photo?
- Should a table be approvable by the user, or only derive from backend invariants plus an optional motivated override?
- Do we want to keep the spreadsheet editor or turn it into a queue of anomalies located on the photograph?
