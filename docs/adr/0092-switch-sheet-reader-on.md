# ADR 0092 — Switch the in-browser sheet reader on for untrusted mono guesses

**Status:** Accepted
**Date:** 2026-12-16
**Builds on:** [ADR 0090](0090-charset-naming-scoreboard.md), [ADR 0091](0091-sheet-reader-shadow-mode.md)

## Context

ADR 0091 measured PaddlePaddle's self-hosted `latin_PP-OCRv5_mobile_rec` reader in shadow mode alongside today's shape-based guess (`guessCharsetFromRows`). That measurement established two facts:

1. Running the reader unconditionally would regress known `EXACT` sheets (notably `graffiti-variation-1..3`). Gating it behind `evaluateGuessTrust` protects every sheet that already works today and keeps trusted uploads from downloading any reader assets.
2. Three targeted rule improvements were needed before turning the reader on for visitors:
   - On connected scripts like `black-script`, the reader read every row cleanly (`>= 0.9` similarity), but whitespace cell counts drifted past `tolerance()`, turning known letter rows into blanks.
   - When the reader leaves a row unnamed (e.g., an unusual hand) on a sheet without title rows, a non-colliding letter or digit position guess from `guessCharsetDetail` is better than blanks, whereas a reader that recognizes nothing (`all unnamed`) should fall back to today's guess.
   - When the reader leaves an accented row as all `□`, `mergeAccentBands` previously folded detached mark bands only for lines already containing accented characters, causing a false row-count mismatch alert until the visitor finished typing accents.

## Decision

1. **Settled scope.**

   | Decision | Reason |
   |---|---|
   | Run the reader only on single-color (mono) uploads with no saved preset in use and where `evaluateGuessTrust` returns `trusted: false`. | Only untrusted mono uploads benefit. Color builds, armed presets, the accents slot, variation slots, and trusted sheets stay untouched and never fetch `/reader/`. |
   | Remove non-character (`words`) rows by painting them out of a working copy of the image rather than adding a skip marker to charset syntax. | Tracing, the row overlay, and `sheetRowCount` align rows independently; painting out non-character bands keeps all three in sync with no engine change. |
   | Fall back silently to today's guess if the reader fails, times out, returns nothing useful, or fails the post-paint row-count check. | Character naming must never get worse on any known sheet (ADR 0090). |
   | Keep everything self-hosted in-browser with no CSP change and no new dependency. | Same privacy and CSP posture as ADR 0091. |

2. **Three rule changes (proved in shadow mode before switch-on).**
   - **High-similarity cell-count waiver (`src/lib/sheet-reader-plan.ts`):** Added `KNOWN_ROW_CELL_CHECK_WAIVED_AT = 0.9`. In `classifyRows`, a qualifying candidate with similarity `>= 0.9` waives the `tolerance()` cell-count check; candidates in `[0.75, 0.9)` still require cell count within `tolerance()`. All existing constants (`0.55`, `0.35`, `0.75`, `6`, `3`) remain unchanged.
   - **Row-by-row merge (`mergePlanWithGuess` in `src/lib/sheet-reader-plan.ts`):** If no row is `known` and no row is `words`, return `{ use: 'guess' }`. Otherwise take the reader's `known` and `unnamed` lines plus `wordsRows` indexes; when `wordsRows` is empty and `groupedRowCount === detectedRowCount`, fill any `unnamed` row from today's guess line only if that guess line is letters-only or digits-only, contains no `□`, and uses no character already placed in the result.
   - **Blank-row accent band absorption (`mergeAccentBands` in `src/lib/accents.ts`):** A line made up exclusively of `□` may absorb a thin detached mark band above it under the existing height (`<= 0.55h`) and gap (`<= 0.65h`) limits. It cannot absorb bands below it, and lines mixing `□` with other characters are unchanged.

3. **Live integration, horizontal crop trimming, paint-out, and fallbacks (`src/components/Maker.tsx`, `src/lib/sheet-reader.ts`).**
   - While loading and reading an untrusted mono upload, the build status reads `Reading your sheet…`.
   - Each grouped row is cropped to its detected horizontal cell span (`[x0, x1]` with horizontal padding `max(12px, 0.25 * rowH)`) in addition to vertical padding (`max(6px, 0.12 * rowH)`), preventing narrow centered captions from collapsing inside wide white margins.
   - When `mergePlanWithGuess` returns `wordsRows`, `paintOutWordsRows` creates a PNG working copy of the sheet and paints each `words` row across the full image width from `y0 - pad` to `y1 + pad` (clamped so it cannot enter a neighboring character row) using the median RGB color of the pixel row halfway to the nearest neighbor row.
   - **Safety check:** `detectGeometry` is re-run on the working copy. If the new row count is not exactly `originalDetectedRows - wordsBandCount`, the reader's result and working copy are discarded and `onFile` continues with today's guess and the original image.
   - **Notice & publish:** When the reader's result is applied, the mapping notice reads:
     `Fonthead read your sheet and named the rows it recognised. Check the list against your sheet.`
     When `n > 0` rows were painted out, it appends:
     ` It left out ${n} row${n === 1 ? '' : 's'} of text that ${n === 1 ? 'is' : 'are'} not characters.`
     When a font built from a painted working copy is published, the traced working copy is saved as the source sheet.
   - **Timeout and error fallback:** The entire reader load, inference, and paint-out pipeline is bounded by a single `45,000 ms` total timeout. Any load failure, runtime exception, or timeout falls back silently to today's guess with no error shown.
   - The `fh-test-reader-shadow` test hook remains functional.

4. **Committed scoreboard before and after (24 committed sheets).**

   Two new titled fixtures (`corpus/titled-georgia` and `corpus/titled-script`, generated by `scripts/gen-corpus.mjs` with title + caption + 6 standard rows) were added alongside the existing 22 committed sheets:

   | Metric (committed sheets) | Before (22 sheets, ADR 0090) | Before (+2 titled = 24 sheets) | After switch-on (24 sheets) |
   |---|---:|---:|---:|
   | `EXACT` | 18 | 18 | 22 |
   | `BLANKS` | 0 | 0 | 0 |
   | `WRONG_FLAGGED` | 2 | 4 | 2 |
   | `WRONG_SILENT` | 2 | 2 | 0 |
   | Correct cells | 1,514 | 1,514 | 1,684 |
   | Blank cells | 55 | 55 | 55 |
   | Wrong cells | 227 | 373 | 203 |

   Committed sheets improved:
   - `black-script`: `WRONG_SILENT (62/0/12)` → `EXACT (74/0/0)`
   - `elegant-script`: `WRONG_SILENT (62/0/12)` → `EXACT (74/0/0)`
   - `corpus/titled-georgia`: `WRONG_FLAGGED (0/0/73)` → `EXACT (73/0/0)`
   - `corpus/titled-script`: `WRONG_FLAGGED (0/0/73)` → `EXACT (73/0/0)`
   - Zero sheets regressed; all 18 previously `EXACT` sheets remained `EXACT` without fetching `/reader/`.

## Consequences

- Visitors uploading untrusted mono sheets (such as 12-mark scripts or sheets with titles and captions) now get automatic row naming and title removal without changing anything for trusted sheets, presets, color sheets, variation slots, or the accents slot.
- On weak networks or blocked `/reader/` requests, visitors fall back cleanly to shape-based guessing and still build a font.
- `e2e-corpus/charset-baseline.json` is updated to the new 24-sheet baseline (`EXACT=22`, `WRONG_FLAGGED=2`, `WRONG_SILENT=0`), locking in these gains against future regressions.

## Evidence

- Part A proved in shadow mode (`2b1283b`) before Part B began: `black-script` and `elegant-script` reached `EXACT(74/0/0)`, `0` sheets regressed, and `npm run score:charset -- --check` passed (`exit 0`) with `e2e-corpus/charset-baseline.json` unchanged.
- `test/sheet-reader-plan.test.ts` (20 tests covering Cases A–M, `groupMarkBands`, `mergePlanWithGuess` P1–P5, `guessCharsetDetail`) and `test/accents.test.ts` (8 tests including all-`□` `mergeAccentBands` cases) pass; full `npm test` passes.
- `e2e/sheet-reader.spec.ts` (4 browser tests): `titled-georgia` leaves out header rows and builds `EXACT`; `black-script` names `MARK_PRESET_ROWS` and builds; aborted `/reader/**` requests fall back to `guessCharsetFromRows` and build; trusted `corpus/mono-consolas` makes zero `/reader/` requests.
- `npm run score:charset -- --check` passed against `master`'s baseline before rewriting `e2e-corpus/charset-baseline.json`.
