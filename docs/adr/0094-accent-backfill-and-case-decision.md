# ADR 0094 — Fix backfill length check and accent row-case decision

**Status:** Accepted
**Date:** 2026-12-16
**Builds on:** [ADR 0092](0092-switch-sheet-reader-on.md), [ADR 0093](0093-accent-reader-shadow-mode.md)

## Context

ADR 0093's shadow run of the accent reader reported 28 wrong cells on the held-out sheets. None came from `classifyMark`; all 28 came from two bugs:

1. **Backfill with a guess of the wrong length (26 wrong, live code):** In `mergePlanWithGuess` (`src/lib/sheet-reader-plan.ts`), rule 3 backfilled an `unnamed` row from today's position guess whenever that guess was plain letters or digits with no character collisions, without checking whether the guess's length fit the row's cell count. On `tight-extended-latin-sheet`, row 2 (17 cells) stayed `unnamed` after the accent pass, and rule 3 substituted the 26-letter guess `abcdefghijklmnopqrstuvwxyz`.
2. **Row case decided by an unguarded majority vote (2 wrong, shadow code):** On `extended-latin-sheet` row 5 (`êëēėęìíîïīłñòóôõö`), all five distinct-case letters read cleanly as lowercase (`e, e, e, e, n` at scores `0.898–0.985`), while five look-alike `o` cells read as uppercase `O` (`0.505–0.631`). That produced a 5–5 tie (`upper=5, lower=5`) which the tie-breaker resolved to `upper`. Cross-row dedup blanked the collisions with row 2, leaving `ô` → `Ô` and `ö` → `Ö`.

## Decision

### Part A — Live backfill length check (`src/lib/sheet-reader-plan.ts`)

In `mergePlanWithGuess`, rule 3 now also requires:

```ts
const rowCells = Array.from(cls.line).filter((ch) => ch === UNASSIGNED_CHAR).length;
if (Math.abs(Array.from(guessLine).length - rowCells) > tolerance(guessLine)) continue;
```

This is the only live change in this ADR. Existing tests (including P2) pass unedited, and P6–P7 lock in the new rule.

### Part B — Two-evidence row-case decision (`src/lib/accent-reader-plan.ts`, `src/lib/accent-reader.ts`, shadow-only)

Replaced the simple majority vote in the shadow accent pass with `decideRowCase`, combining two independent pieces of evidence:

1. **Height (`CASE_HEIGHT_MIN_RATIO = 1.2`):** Available only when `classifyRows` named at least one capital letter row (`^[A-Z]+$`) and at least one lowercase letter row (`^[a-z]+$`) as `known`, and `capMedianBodyH >= lowMedianBodyH * 1.2`. When available, the accent row's `rowMedianBodyH` picks `upper` if nearer to `capH`, or `lower` if nearer to `lowH`.
2. **Distinct-letter vote (`CASE_VOTE_MIN_COUNT = 3`, `CASE_VOTE_MIN_AGREE = 0.75`):** Counts only bare letters whose cases look distinct (`a b d e f g h i j l m n q r t`), ignoring look-alikes (`c k o p s u v w x y z`). Available only with at least 3 votes and at least 75% agreement.

| Height | Vote | Row case |
|---|---|---|
| available | available, agrees | that case |
| available | available, disagrees | `undecided` |
| available | not available | height's case |
| not available | available | vote's case |
| not available | not available | `undecided` |

When a row is `undecided`, every cell in that row becomes `□`.

**Tuning record:** None of the three starting constants (`1.2`, `3`, `0.75`) was changed. On the tuning set, `capH / lowH` was `1.134` (`accents-hand-segoeprint`) and `1.147` (`accents-serif-georgia`) because `gen-corpus.mjs` shrinks rows containing wide `M`/`W`; lowering `1.2` would have misclassified lowercase row 9 (`rowH = 77` vs `capH = 78`, `lowH = 68`) as uppercase. Keeping `1.2` preserved zero wrong cells across the tuning set.

### Part C — Fresh test set (`scripts/gen-corpus.mjs`, committed before shadow scoring)

Added six fresh committed test sheets (`accents-test-*`) using three faces from `FACES` not used in the tuning set (`serif-italic-times`, `rounded-comic`, `light-segoe`, each verified 0/54 missing glyphs in TTF `cmap`), in two layouts:

- **Layout X** (`*-x`): five standard rows + four accent rows with lowercase before capitals (`ó..ç`, `á..ï`, `Ó..Ç`, `Á..Ï`).
- **Layout Y** (`*-y`): only those four accent rows (no standard rows, testing the no-height-evidence path).

The six sheets and their baseline entries in `e2e-corpus/charset-baseline.json` were committed (`2d47e7f`) before running the shadow scoreboard on them once; no rule or constant was changed afterwards.

## Shadow Results (Committed Sheets)

| Set | Sheets | Accent rows | `COMBINED` (r/b/w) | `WITH_PASS` (r/b/w) | Wrong cells |
|---|---:|---:|---|---|---:|
| Tuning set (`accents-*`) | 4 | 16 | `0/216/0` | `109/107/0` | 0 |
| Committed regression set (`extended-latin-sheet`, `tight-extended-latin-sheet`) | 2 | 12 | `0/38/186` | `100/107/0` | 0 |
| Fresh test set — Layout X (`accents-test-*-x`) | 3 | 12 | `0/108/54` | `65/42/55` | 55 |
| Fresh test set — Layout Y (`accents-test-*-y`) | 3 | 12 | `0/0/162` | `41/66/55` | 55 |
| Fresh test set — Total | 6 | 24 | `0/108/216` | `106/108/110` | 110 |

Per-sheet committed breakdown:
- Tuning: `accents-hand-segoeprint` `19/35/0`, `accents-mono-consolas` `39/15/0`, `accents-script-gabriola` `28/26/0`, `accents-serif-georgia` `23/31/0`.
- Committed regression: `extended-latin-sheet` `49/53/0` (`BLANKS(49/70/0)`), `tight-extended-latin-sheet` `51/54/0` (`BLANKS(51/71/0)`).
- Fresh test:
  - `accents-test-light-segoe-x`: `43/11/0` (`BLANKS(105/11/0)`)
  - `accents-test-light-segoe-y`: `19/35/0` (`BLANKS(19/35/0)`, up from `WRONG_SILENT(0/0/54)`)
  - `accents-test-rounded-comic-x`: `0/0/54` (`10` grouped rows vs `9` truth rows; row-count mismatch already present in `TODAY`)
  - `accents-test-rounded-comic-y`: `0/0/54` (`5` grouped rows vs `4` truth rows; `groupMarkBands` left one mark band unmerged)
  - `accents-test-serif-italic-times-x`: `22/31/1` (`BLANKS(62/54/0)` → `WRONG_FLAGGED(84/31/1)`, regression)
  - `accents-test-serif-italic-times-y`: `22/31/1` (`WRONG_SILENT(0/0/54)` → `WRONG_FLAGGED(22/31/1)`)

**All wrong cells on committed sets (110, all in fresh test set):**
- 108 cells from row-count mismatch on `accents-test-rounded-comic-x` (54 cells, `10 vs 9`) and `accents-test-rounded-comic-y` (54 cells, `5 vs 4`).
- 2 individual character errors (the same glyph on both layouts):
  - `corpus/accents-test-serif-italic-times-x row=7 col=11 expected=í got=ĺ bare=l mark=acute`
  - `corpus/accents-test-serif-italic-times-y row=2 col=11 expected=í got=ĺ bare=l mark=acute`

## Consequences

- Part A prevents `mergePlanWithGuess` from backfilling an `unnamed` row with a wrong-length guess in live builds, while leaving all 29 prior scoreboard sheets unchanged (`npm run score:charset -- --check` passes).
- Part B eliminated all 28 prior wrong cells on the regression set (`0` wrong on both tuning and regression sets) without touching `classifyMark`.
- The fresh test set uncovered two issues to address before switching the accent pass on:
  1. **Dotless `i` vs `l` on all-x-height rows (`í` → `ĺ`):** On `áàâãäåéèêëíìîï`, every letter is x-height, so `maxBodyH` in the row is x-height and Rule 5 (`bodyH < 0.82 * maxBodyH`) cannot distinguish a dotless `i` read as `l` from a true tall `l`, allowing `l + acute` to compose as `ĺ` (U+013A) and regressing `accents-test-serif-italic-times-x` from `BLANKS` to `WRONG_FLAGGED`.
  2. **Detached mark-band grouping on `Comic Sans MS`:** One accent band stayed unmerged in `groupMarkBands`, causing a row-count mismatch (`10 vs 9` and `5 vs 4`).

## Evidence

- Part A commit `d5712c2`: `test/sheet-reader-plan.test.ts` (22 passed, no existing expectations edited), `npm run score:charset -- --check` passed (`exit 0`, zero regressions).
- Part B commit `3231032`: `test/accent-reader-plan.test.ts` (19 passed, including all 7 `decideRowCase` tests).
- Part C commit `2d47e7f` (`2026-12-16T14:03:16-05:00`) preceded the single shadow run (`2026-12-16T14:03:29-05:00` to `14:08:50-05:00`).
- `npm test`, `npm run check`, and `npm run build` all pass; `src/middleware.ts` is unchanged.
