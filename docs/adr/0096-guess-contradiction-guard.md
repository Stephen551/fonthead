# ADR 0096 — Pause builds when the sheet reader contradicts the position guess

**Status:** Accepted
**Date:** 2026-12-16
**Builds on:** [ADR 0090](0090-charset-naming-scoreboard.md), [ADR 0092](0092-switch-sheet-reader-on.md), [ADR 0094](0094-accent-backfill-and-case-decision.md), [ADR 0095](0095-build-with-blanks-and-counters.md)

## Context

When an accents-only sheet such as `corpus/accents-test-light-segoe-y.png` (four rows of accented letters) is dropped in the main upload slot, `detectGeometry` detects seven bands (four letter rows plus three detached mark bands). That seven-band count matches the standard seven-row template, so `guessCharsetFromRows` assigns `A–M`, `N–Z`, `a–m`, `n–z`, `0–9`, and two symbol rows with no `□` blanks. Because the cell counts do not fit the template, the in-browser sheet reader runs, recognises no known or words rows, and `mergePlanWithGuess` falls back to `{ use: 'guess' }`. With zero `□` blanks and zero repeats, the maker silently built a wrong font with no warning (`WRONG_SILENT`).

In that fallback state, the maker already holds two pieces of evidence from the reader that the position guess does not match the sheet:

1. `groupMarkBands` joined detached mark bands onto their letter rows, so the reader saw fewer grouped rows than the guess assumed.
2. When row counts match, the reader's confident row readings disagree with the guessed letter and digit rows.

## Decision

### 1. Pure guard function (`guessContradicted` in `src/lib/sheet-reader-plan.ts`)

Add `guessContradicted({ detectedRowCount, groupedRows, readings, guessLines })`, returning `{ contradicted: true, reason: 'marks' | 'readings' }` or `{ contradicted: false, reason: null }`. The first rule that applies wins:

1. **Rule 1 (`marks` — marks treated as rows):** `groupedRows.length < detectedRowCount` and no guess line contains a character between `U+00C0` and `U+024F` (after NFC normalization).
2. **Rule 2 (`readings` — readings disagree):** Applies only when `groupedRows.length === detectedRowCount`. Consider every row whose guess line is only ASCII letters or only digits (`isLettersOrDigitsOnly`). A row disagrees when all three hold:
   - `reading.score >= GUESS_GUARD_MIN_SCORE` (`0.8`)
   - Normalized reading length (spaces stripped) `>= groupedRows[i].cells * GUESS_GUARD_MIN_LENGTH_RATIO` (`0.6`)
   - Case-insensitive similarity to the guess line (using the same edit-distance similarity as `classifyRows`) `< GUESS_GUARD_MAX_SIMILARITY` (`0.3`)

   If at least `GUESS_GUARD_MIN_ROWS` (`2`) rows were checked and at least `GUESS_GUARD_MIN_DISAGREE_RATIO` (`0.5`) of them disagree, return `{ contradicted: true, reason: 'readings' }`.
3. **Otherwise:** `{ contradicted: false, reason: null }`.

Fixed constants (do not tune without re-measuring against the full scoreboard):

| Constant | Value |
|---|---|
| `GUESS_GUARD_MIN_SCORE` | `0.8` |
| `GUESS_GUARD_MIN_LENGTH_RATIO` | `0.6` |
| `GUESS_GUARD_MAX_SIMILARITY` | `0.3` |
| `GUESS_GUARD_MIN_ROWS` | `2` |
| `GUESS_GUARD_MIN_DISAGREE_RATIO` | `0.5` |

### 2. Pause-only UX in `src/components/Maker.tsx`

- **Scope:** Runs only in `onFile` for mono uploads with no saved preset and no active variation or accents supplement slot, when the sheet reader ran and `mergePlanWithGuess` returned `{ use: 'guess' }`. If the reader did not run (trusted guess, color build, preset sheet, or reader fetch failure/timeout) or its result was applied, the guard does not fire.
- **Pause, not block:** When the guard fires:
  - Automatic build on upload holds (`phase` returns to `'idle'`).
  - The alert area under `#maker-charset` (`role="alert"`) shows:
    `This sheet does not look like the rows Fonthead guessed. Check the list against your sheet, then build.`
    (When `mappingProblems` already has a blocking error such as `Replace each □…`, that mapping error remains displayed in the single alert element.)
  - The message is **not** added to `mappingProblems`. The `build with this mapping` button remains enabled (unless `mappingProblems` itself disables it), and publishing rules that depend on `mappingProblems` are unchanged.
  - The alert clears as soon as the visitor edits the charset list or starts a build.
- **Rationale:** A guard can false-positive on highly stylized or unusual lettering whose position guess is actually right. Pausing without disabling the button gives the visitor a clear warning while keeping them one click away from building.

## Scoreboard impact (34 committed sheets)

| State | `EXACT` | `BLANKS` | `WRONG_FLAGGED` | `WRONG_SILENT` | `correct` | `blank` | `wrong` |
|---|---:|---:|---:|---:|---:|---:|---:|
| Before (`master` at `7ac37af`) | 22 | 6 | 3 | 3 | 2056 | 379 | 481 |
| After (`fix/guess-contradiction-guard`) | 22 | 6 | 6 | 0 | 2056 | 379 | 481 |

Sheets where the guard fired across all 34 committed sheets:

- `corpus/accents-test-light-segoe-y` (`marks`) — `WRONG_SILENT` → `WRONG_FLAGGED`
- `corpus/accents-test-rounded-comic-y` (`marks`) — `WRONG_SILENT` → `WRONG_FLAGGED`
- `corpus/accents-test-serif-italic-times-y` (`marks`) — `WRONG_SILENT` → `WRONG_FLAGGED`
- `extended-latin-sheet` (`marks`, already held on blanks; shows `Replace each □…`)
- `tight-extended-latin-sheet` (`readings`, already held on blanks; shows `Replace each □…`)

Zero `EXACT` or `BLANKS` sheets triggered the guard.

## Evidence

- `test/sheet-reader-plan.test.ts`: 29 passed (all existing tests unedited + G1–G7).
- `e2e/guess-guard.spec.ts`: 4 passed (`accents-test-light-segoe-y` pauses with enabled button and builds on click; `mono-consolas` builds with no alert; `black-script` builds with no alert; blocked `/reader/` matches `master` with no alert).
- `npm run score:charset -- --check` against `master` baseline passed (`exit 0`, 3 improved, 0 worse) before updating `e2e-corpus/charset-baseline.json`.
- `npm test`, `npm run check` (`0 errors`, `0 warnings`), and `npm run build` all pass; `src/middleware.ts` is unchanged.

## Follow up

- `e2e-corpus/corpus.spec.ts` now presses build for the three listed `accents-test-*-y` sheets and prints their measurements without applying the typographic gates. `accents-test-light-segoe-y` never passed the rhythm gate (165 against a limit of 130 since it was added in pull request 21); once this guard held the sheet on upload, the test timed out before measuring it, which hid that.
