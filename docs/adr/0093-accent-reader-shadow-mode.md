# ADR 0093 — Name accented letters by mark-shape decomposition in shadow mode

**Status:** Accepted
**Date:** 2026-12-16
**Builds on:** [ADR 0090](0090-charset-naming-scoreboard.md), [ADR 0091](0091-sheet-reader-shadow-mode.md), [ADR 0092](0092-switch-sheet-reader-on.md)

## Context

ADR 0092 switched on the in-browser PP-OCRv5 Latin sheet reader for untrusted mono uploads. While it names standard letter, digit, and known punctuation rows and removes title/caption rows, it leaves accented Latin rows as blank boxes (`□`) because whole-line OCR frequently confuses diacritics when reading accented characters at once.

An accented letter consists of a base letter plus a separate diacritic mark that the maker already sees as distinct connected shapes. Rather than switching a new accent-naming pass on directly for visitors, this ADR records a shadow-only implementation and an honest measurement split between a tuning set and a held-out test set.

**Nothing a visitor sees or downloads changes under this ADR.**

## Decision

1. **Method (`src/lib/accent-reader-plan.ts`, `src/lib/accent-reader.ts`).**
   - **Row gate:** Run only on rows left `unnamed` by `classifyRows`, and only when at least half of the row's maker cells contain an above mark.
   - **Per-cell decomposition:** Extract each maker cell across the full height of the grouped row (using horizontal midpoint slices between adjacent cells so wide marks above narrow stems such as `ï` and `Î` are not clipped). Binarize the row with clamped Otsu thresholding (`[80, 210]`) and find 8-connected shapes (`area >= 4`).
     - The **body** is the tallest shape whose bottom edge is below 60% of the row height.
     - Any other shape whose vertical center is above `body.y0 + 0.10 * body.h` and whose height is under `0.60 * body.h` is an **above mark**.
   - **Bare-letter read:** Copy the cell with above marks painted out (plus a 1px halo outside kept body pixels), center it on a white strip with a side margin of `0.9 * rowH`, and run the existing loaded PP-OCRv5 model (`readCanvasStrip`). Accept only a single ASCII letter with score `>= 0.5` (preserving `l`, `I`, `1`, `|` at `>= 0.5` for the lowercase dotless-`i` rule when `body.h < 0.82 * maxBodyH`).
   - **Mark shape classification (`classifyMark`):** Ignore mark shapes smaller than `4` pixels or under `4%` of mark ink. Evaluate the 11 ordered rules (two-shape diaeresis, enclosed-hole ring, solid square dot, wide flat macron, positive-curvature circumflex, negative-curvature caron/breve left `unknown`, high-quadratic-scatter tilde, and slanted acute/grave).
   - **Composition (`composeAccent`):** Combine ASCII base + Unicode combining mark and normalize to NFC; accept only a single code point in `U+00C0..U+024F`.
   - **Whole-cell fallback (no above mark):** Read the full cell centered on the strip and keep the result only if it is a single code point in `U+00C0..U+024F` with score `>= 0.8` (plain ASCII letters are never kept).
   - **Row-level case and deduplication:** Set row case from the majority of accepted bare letters and apply it across the row; replace any character appearing more than once in the row or already present in another charset line with `□`.

2. **Two separate sets (tuning vs. test).**
   - **Tuning set (4 new committed fixtures):** Generated via `scripts/gen-corpus.mjs` from four faces already in `FACES` after verifying full glyph coverage (`0` missing glyphs across all 54 accented characters):
     - `e2e/fixtures/corpus/accents-serif-georgia.png` (`Georgia`)
     - `e2e/fixtures/corpus/accents-script-gabriola.png` (`Gabriola`)
     - `e2e/fixtures/corpus/accents-hand-segoeprint.png` (`Segoe Print`)
     - `e2e/fixtures/corpus/accents-mono-consolas.png` (`Consolas`)
     Each sheet has the five standard letter/digit rows from `ROWS` plus four accented rows (54 accented cells per sheet, 216 total).
   - **Test set (held-out, never tuned on):** Committed `extended-latin-sheet` and `tight-extended-latin-sheet` (plus any local gitignored private sheets, whose names and scores are never recorded in committed files).
   - **Why separate:** Rules adjusted on the sheets they are scored on overstate accuracy. Threshold tuning is restricted strictly to the tuning set; the test set is run once after tuning stops and reported unchanged.

3. **Final constants (`src/lib/accent-reader-plan.ts`).**

   The tuning set achieved `152 right / 64 blank / 0 wrong` on the first run with the starting constants, so tuning stopped with **no constant changed**:

   | Constant | Starting value | Final value |
   |---|---:|---:|
   | `MARK_MIN_SHAPE_PIXELS` | `4` | `4` |
   | `MARK_MIN_SHAPE_INK_FRAC` | `0.04` | `0.04` |
   | `MARK_DIAERESIS_TOP_DIFF_FRAC` | `0.6` | `0.6` |
   | `MARK_DIAERESIS_AREA_RATIO` | `2.5` | `2.5` |
   | `MARK_DIAERESIS_MAX_ASPECT` | `1.6` | `1.6` |
   | `MARK_RING_HOLE_FRAC` | `0.06` | `0.06` |
   | `MARK_DOT_MAX_ASPECT` | `1.35` | `1.35` |
   | `MARK_DOT_MIN_FILL` | `0.6` | `0.6` |
   | `MARK_MACRON_MIN_ASPECT` | `2.2` | `2.2` |
   | `MARK_MACRON_MAX_SLOPE` | `0.12` | `0.12` |
   | `MARK_MACRON_MAX_RESIDUAL` | `0.1` | `0.1` |
   | `MARK_CURVE_MIN_Q` | `0.22` | `0.22` |
   | `MARK_CURVE_TO_SLOPE_RATIO` | `0.9` | `0.9` |
   | `MARK_TILDE_MIN_ASPECT` | `1.6` | `1.6` |
   | `MARK_TILDE_MIN_RESIDUAL` | `0.07` | `0.07` |
   | `MARK_SLANT_MIN_SLOPE` | `0.1` | `0.1` |

4. **Shadow results (committed sheets).**

   **Tuning set (4 committed sheets, 16 accent rows, 216 accented cells):**
   - `COMBINED` today: `0 right / 216 blank / 0 wrong`
   - `COMBINED + accent pass`: `152 right / 64 blank / 0 wrong` (`accents-hand-segoeprint`: `43/11/0`, `accents-mono-consolas`: `39/15/0`, `accents-script-gabriola`: `28/26/0`, `accents-serif-georgia`: `42/12/0`)
   - Wrong cells: **0**.

   **Committed test set (2 committed sheets, 12 accent rows, 204 accented cells):**
   - `extended-latin-sheet`: `COMBINED` `0/0/102` → `WITH_PASS` `49/51/2` (whole sheet `WRONG_FLAGGED(0/0/119)` → `WRONG_FLAGGED(49/68/2)`)
   - `tight-extended-latin-sheet`: `COMBINED` `0/38/84` → `WITH_PASS` `51/37/26` (whole sheet `WRONG_FLAGGED(0/55/84)` → `WRONG_FLAGGED(51/54/26)`)
   - Committed test subtotal: `0/38/186` → `100 right / 88 blank / 28 wrong`.
   - **Whole-sheet regressions (`COMBINED+ACCENTS` worse than `COMBINED`):** `0` across all sheets.

   **All wrong cells on committed test sheets (28):**
   - `extended-latin-sheet` (2 cells, both row-case flips on row 5 where uppercase `Ô`/`Ö` had not been placed on row 2 so cross-row dedup did not catch them):
     - `row=5 col=15 expected=ô got=Ô bare=O mark=circumflex`
     - `row=5 col=17 expected=ö got=Ö bare=O mark=diaeresis`
   - `tight-extended-latin-sheet` (26 cells, all on row 2 `ÊËĒĖĘÌÍÎÏĪŁÑÒÓÔÕÖ`): fewer than half of row 2's cells had detached above marks, so the accent pass left row 2 `unnamed`, and `mergePlanWithGuess` then filled that `unnamed` row from `guessLines[1]` (`abcdefghijklmnopqrstuvwxyz`, 26 letters: `col=1..17` `Ê..Ö` → `a..q` plus `col=18..26` `<none>` → `r..z`, all `bare=- mark=-`).
   - Zero wrong cells came from `classifyMark` misidentifying a mark shape.

## Consequences

- Visitor behavior and network downloads are completely unchanged: `accent-reader.ts` is dynamically imported only inside the `fh-test-reader-shadow` path in `src/components/Maker.tsx`.
- The held-out test set exposed two real failure modes that would have been invisible on the tuning set alone:
  1. `mergePlanWithGuess` backfilling an `unnamed` accented row with an ASCII alphabet guess line (`abcdefghijklmnopqrstuvwxyz`) when other rows in the sheet become `known`.
  2. Majority bare-letter case flipping a lowercase accented row to uppercase when symmetric letters (`O`, `E`, `I`) outvote distinct lowercase shapes and the corresponding uppercase letter was left blank on an earlier row.
- Both must be addressed before switching the accent pass on in a future ADR.

## Evidence

- `test/accent-reader-plan.test.ts`: 12 passed (all `composeAccent` and `classifyMark` cases).
- `npm run score:charset -- --check`: passes (`exit 0`) with zero regressions; `git diff master -- src/components/Maker.tsx` is confined to the shadow-flag path.
- `npm run score:charset:reader`: full 29-sheet shadow run (including timing: accent pass median ~0.9s on tuning sheets, slowest 1.66s on `extended-latin-sheet`).
- `npm test`, `npm run check` (`0 errors`, `0 warnings`), and `npm run build` all pass; `src/middleware.ts` is unchanged.
