# ADR 0089 — Charset guesses never repeat bank symbols and use □ for overflow cells

**Status:** Accepted
**Date:** 2026-12-15

## Context

Between 2026-12-06 and 2026-12-15, at least three visitors uploaded alphabet sheets that did not come from a Fonthead prompt and had more symbol cells than `PUNCT_BANK` holds (32 symbols). When `guessCharsetFromRows` in `src/lib/maker.ts` ran out of symbols in `PUNCT_BANK`, it wrapped around to the start of the bank in two places:

1. Inside the punctuation loop: when `PUNCT_BANK` was exhausted, it filled the row with `PUNCT_BANK.slice(0, ...)`.
2. After the loop: `while (lines.length < n) lines.push(PUNCT_BANK.slice(0, 8))`.

A third issue sat in the same loop: when fewer bank symbols remained than a row had cells, the guessed line came back shorter than the row's cell count.

Immediately after the guess, `mappingProblems` in `src/lib/maker-checks.ts` rejected the maker's own output with `"Each character needs its own key. Repeated: ..."`. Visitors saw a repeat error for symbols they had never typed and had no clear action to take.

## Decision

1. **Use each bank symbol at most once; fill overflow cells with `□` (`UNASSIGNED_CHAR`).**
   In `guessCharsetFromRows` (`src/lib/maker.ts`):
   - Remove both wraparound fallbacks (`PUNCT_BANK.slice(0, ...)` and `PUNCT_BANK.slice(0, 8)`).
   - For each remaining punctuation row, emit `Math.max(cellsPerRow[i], 1)` characters: any remaining symbols from `PUNCT_BANK` in order, padded to the row's cell count with `□`.
   - Fill any missing trailing rows after the loop with `□`, one per cell (`Math.max(cellsPerRow[lines.length], 1)`).
   - Keep `PUNCT_BANK` order and contents unchanged, and keep all already-passing shapes (the standard 7-row template branch, the single default punctuation row branch, and every `shortRowCharset` result) unchanged.

   `mappingProblems` already exempts `□` from the repeat check and holds the build with `"Replace each □ with the character shown in that cell."`. Telling a visitor which cells could not be named is honest and actionable; guessing a duplicate symbol and reporting a repeat error is not.

2. **Make the two user-facing messages plain.**
   - In `mappingProblems` (`src/lib/maker-checks.ts`), replace `"Each character needs its own key. Repeated: ..."` with:
     `These characters are in your list more than once: ${[...repeated].join(' ')}. Each character can be used once, so remove the extras.`
     All validation rules in `mappingProblems` remain unchanged; only this wording changes.
   - In `onFile` (`src/components/Maker.tsx`), add a notice branch checked before the short-row and default notices: when the guessed charset contains `□` and `shortRowCharset(cellsPerRow)` is null, display:
     `Some characters on this sheet could not be named. Replace each □ in the list with the character drawn in that spot, then build.`

3. **Leave the variation-sheet path unchanged.**
   `variationRowPlan` (`src/lib/maker-checks.ts`) only matches rows equal to validated base lines (which never contain `□`), so overflow `□` rows never create false shared-row matches or alter which variation sheets are accepted or skipped.

## Consequences

- **Admin failure log wording change:** The admin failure log stores failure message text verbatim. Repeat failures recorded after this ships will appear under the new wording (`"These characters are in your list more than once: ..."`) while historical records retain `"Each character needs its own key. Repeated: ..."`. Any filtering or trend comparison across the deploy boundary should account for both strings.
- Visitors uploading non-prompt sheets with extra rows or symbol cells no longer hit a self-inflicted repeat error; the maker holds the build and points directly to the `□` cells to fill in.
- Title detection, OCR, and model-based letter recognition remain out of scope and can be layered on later without altering this invariant.

## Evidence

- `src/lib/maker.ts`, `src/lib/maker-checks.ts`, `src/components/Maker.tsx`
- Unit tests in `test/charset.test.ts`:
  - Reported 12-row sheet shape (`[8, 60, 13, 13, 13, 13, 10, 15, 17, 16, 18, 13]`) produces only the `□` replacement prompt.
  - 8-row shape without title rows (`[13, 13, 13, 13, 10, 17, 18, 13]`) emits all 32 bank symbols once, pads row 7 with 3 `□`, and fills row 8 with 13 `□`.
  - Seeded invariant test across 2,000 random row shapes (1–14 rows, 1–40 cells) confirms exact row count, zero non-`□` duplicates, and zero repeat problems in `mappingProblems`.
- Existing unit tests in `test/variation-rows.test.ts` pass unchanged; `test/maker-checks.test.ts` updated for the new repeat message wording.
- Browser test in `e2e/charset.spec.ts` feeds a synthetic 8-row `[13, 13, 13, 13, 10, 17, 18, 13]` sheet and verifies the charset alert contains `"Replace each □"`, does not contain `"more than once"`, and `#maker-charset` ends with 13 `□`.
