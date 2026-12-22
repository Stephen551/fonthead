# ADR 0106 — One mark band height limit for the list and the font build

**Status:** Accepted
**Date:** 2026-12-22
**Builds on:** [ADR 0074](0074-charset-owned-detached-accents.md), [ADR 0102](0102-low-flat-band.md)

## Context

A row of accent marks can be detected as a band of its own. Two functions join such a band to the letters it belongs to: `groupMarkBands` for the list the visitor sees, and `mergeAccentBands` for the row count check and the font build. If they count rows differently, the maker pauses.

Each had its own copy of the height limit, 0.55 of the letter row. On the two Comic Sans accent sheets one band of marks measures 0.556, so both functions left it as a row of its own and every later row was named one place off. ADR 0102 found that raising only the list's copy made a sheet start pausing.

## Decision

- `MARK_BAND_MAX_HEIGHT_RATIO` is one exported constant in `src/lib/accents.ts`, used by both functions, and is now 0.6. The owner approved the number.
- The height limit is the only limit the two share. Their gap limits differ on purpose and are unchanged: 0.35 of the row below in `groupMarkBands`, 0.65 of the letter row in `mergeAccentBands`, which also knows which rows expect marks.

## Results

Rows, cells and both row counts were compared before and after on all committed sheets. Only two changed:

| Sheet | Rows drawn | Grouped rows for the list | Rows in the font build |
|---|---:|---:|---:|
| `accents-test-rounded-comic-x` | 9 | 10 before, 9 after | 12 before, 9 after |
| `accents-test-rounded-comic-y` | 4 | 5 before, 4 after | 7 before, 4 after |

**Scores (right / blank / wrong)**

| | Before | After |
|---|---:|---:|
| `accents-test-rounded-comic-x` | 0 / 0 / 116 | 62 / 54 / 0 |
| `accents-test-rounded-comic-y` | 0 / 0 / 54 | 0 / 0 / 54 |
| All 59 committed sheets | 4,027 / 698 / 481 | 4,089 / 752 / 365 |

The `-y` sheet has only accented rows, so no row on it is recognised. The list still shows the position guess, and the maker still pauses with a warning (ADR 0096).

`npm run test:corpus` passes with the same three sheets pausing as before.

## Consequences

- A sheet whose accents are up to 0.6 of the height of their letters now gets the right number of rows.
- The next band above the limit on a committed sheet, one that sits close to the row below it and must stay separate, is at 0.757 (`smooth-script-sheet`).
- The accented letters themselves stay blank. Naming them is a separate decision (ADR 0103).
