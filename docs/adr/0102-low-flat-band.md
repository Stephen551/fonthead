# ADR 0102 — Join an underscore drawn below its row to that row

**Status:** Accepted for the underscore. The thin accent band on the Comic Sans sheets is not fixed.
**Date:** 2026-12-21
**Builds on:** [ADR 0093](0093-charset-merge-and-accent-shadow.md), [ADR 0100](0100-symbol-guarded-set.md)

## Context

Three committed sheets have a thin band of ink that is detected as a row of its own. Every row after it is then named one place off.

| Sheet | Band | Rows found | Rows drawn |
|---|---|---:|---:|
| `symbols-fresh2-mono-courier` | the `_`, drawn below the rest of its row | 8 | 7 |
| `accents-test-rounded-comic-x` | the accents over a lowercase row | 10 | 9 |
| `accents-test-rounded-comic-y` | the same | 5 | 4 |

## What was measured

The mark band rule, `groupMarkBands`, joins a thin band to the row **below** it when its height is at most 0.55 of that row and the gap at most 0.35.

| Sheet | Band (y) | Cells | Height over row below | Gap over row below | Why it is not joined |
|---|---|---:|---:|---:|---|
| `symbols-fresh2-mono-courier` | 1589 to 1604 | 1 | 0.115 | 0.877 | Gap too large. It is 7 px below its own row and 114 px above the next |
| `accents-test-rounded-comic-x` | 1944 to 1989 | 14 | 0.556 | 0.099 | Height just over 0.55 |
| `accents-test-rounded-comic-y` | 444 to 489 | 14 | 0.556 | 0.099 | Height just over 0.55 |

No other committed sheet has an unjoined band of one to three cells.

## Decision: the underscore

`joinLowFlatBands` in `src/lib/maker.ts` joins a band to the row **above** it when all of these hold:

| Condition | Constant |
|---|---|
| It has at most 3 cells | `LOW_BAND_MAX_CELLS` |
| The ink of each cell is at most 0.3 times as tall as the cell is wide | `LOW_BAND_MAX_CELL_FLATNESS` |
| Its height is at most 0.25 of the row above | `LOW_BAND_MAX_HEIGHT_RATIO` |
| It is nearer the row above than the row below | none |
| None of its cells sits under a cell of the row above | none |

The last condition was not in the owner's starting rule. Without it, an underline drawn beneath a row would become part of that row.

**Where it runs.** In `detectGeometry` and in `traceSheet`, for black and white sheets, not in `groupMarkBands`. The list the visitor sees, the row count check and the font build each count rows, and `groupMarkBands` serves only the first. A fix there alone leaves the list and the build disagreeing, and the maker then pauses.

## Not fixed: the Comic Sans accents

Raising `MARK_BAND_MAX_HEIGHT_RATIO` from 0.55 to 0.6 gives both sheets the right rows in the list. But the font build has its own copy of the rule: `mergeAccentBands` in `src/lib/accents.ts` (ADR 0074) uses a fixed 0.55. The two then disagree, and `accents-test-rounded-comic-x`, which does not pause today, starts to pause in `npm run test:corpus`.

A sheet that starts pausing was a reason to stop, and the 0.55 in `accents.ts` was not a number this work could change. `MARK_BAND_MAX_HEIGHT_RATIO` is back at 0.55.

**Option for the owner:** change both numbers to 0.6 together. Measured on all committed sheets, 0.6 in `mergeAccentBands` changes the row count on these two sheets only, from 12 to 9 and from 7 to 4, which is what their truth files say.

## Results

**Grouped rows and cells.** Only `symbols-fresh2-mono-courier` changed. The `_` is now cell 7 of the 16 in row 6. The table at the end lists all 93 committed sheets.

| Sheet | Before (right / blank / wrong) | After |
|---|---:|---:|
| `symbols-fresh2-mono-courier`, whole sheet | 0 / 0 / 94 | 76 / 18 / 0 |
| `accents-test-rounded-comic-x` | 0 / 0 / 116 | 0 / 0 / 116, not fixed |
| `accents-test-rounded-comic-y` | 0 / 0 / 54 | 0 / 0 / 54, not fixed |

On the Courier sheet the symbol rule now names 14 cells, all of them right.

**Scoreboard, committed sheets**

| | Sheets | `EXACT` | `BLANKS` | `WRONG_FLAGGED` | `WRONG_SILENT` | Right | Blank | Wrong |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Before | 59 | 26 | 26 | 7 | 0 | 3,951 | 680 | 575 |
| After | 59 | 26 | 27 | 6 | 0 | 4,027 | 698 | 481 |

## The gate

| Condition | Met |
|---|---|
| 1. Courier has 7 grouped rows and its `_` is in the right row | Yes |
| 2. Both Comic Sans sheets have the row count of their truth files | **No**, see above |
| 3. Every other committed sheet is identical | Yes |
| 4. Scoreboard check: none worse | Yes |
| 5. `test:corpus`: same sheets pass and the same three pause | Yes |
| 6. Private sheets: identical rows and cells | Yes |

## Consequences

- A visitor whose underscore hangs below its row now gets the right number of rows.
- A drawn dash or underline that stands alone just below a row, clear of every character above it, would also be joined. No committed sheet has one.
- The two Comic Sans sheets still read one row too many.

## Grouped rows and cells on every committed sheet

| Sheet | Grouped rows | Cells in each row |
|---|---:|---|
| `black-script` | 6 | 10, 10, 12, 9, 10, 12 |
| `chancery-sheet` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus-color/flat-2color` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus-color/flat-3color` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus-color/flat-light` | 0 |  |
| `corpus-color/flat-lowres` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus-color/flat-outline` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus-color/flat-shadow` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus-color/gradient-basic` | 6 | 13, 13, 13, 13, 10, 10 |
| `corpus-color/gradient-shadow` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/accents-hand-segoeprint` | 9 | 13, 13, 13, 13, 10, 14, 13, 14, 13 |
| `corpus/accents-mono-consolas` | 9 | 13, 13, 13, 13, 10, 14, 13, 14, 13 |
| `corpus/accents-script-gabriola` | 9 | 13, 12, 13, 13, 10, 14, 13, 14, 13 |
| `corpus/accents-serif-georgia` | 9 | 13, 13, 13, 13, 10, 14, 13, 14, 13 |
| `corpus/accents-test-light-segoe-x` | 9 | 13, 13, 13, 13, 10, 13, 14, 13, 14 |
| `corpus/accents-test-light-segoe-y` | 4 | 13, 14, 13, 14 |
| `corpus/accents-test-rounded-comic-x` | 10 | 13, 13, 13, 13, 10, 13, 14, 14, 13, 14 |
| `corpus/accents-test-rounded-comic-y` | 5 | 13, 14, 14, 13, 14 |
| `corpus/accents-test-serif-italic-times-x` | 9 | 13, 13, 13, 13, 10, 13, 14, 13, 14 |
| `corpus/accents-test-serif-italic-times-y` | 4 | 13, 14, 13, 14 |
| `corpus/blackletter-oldenglish` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/condensed-impact` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/connected-cursive` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-2` | 7 | 12, 13, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-3` | 7 | 12, 12, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-4` | 7 | 13, 13, 13, 13, 10, 16, 13 |
| `corpus/connected-cursive-5` | 7 | 12, 13, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-6` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-7` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-flashy` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-handmade` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-light` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/connected-cursive-nano` | 7 | 13, 13, 13, 13, 10, 17, 14 |
| `corpus/connected-cursive-nano-v2` | 7 | 13, 13, 12, 13, 10, 17, 14 |
| `corpus/connected-cursive-nano-v3` | 7 | 13, 13, 12, 13, 10, 17, 14 |
| `corpus/connected-cursive-signature` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/geometric-launch` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/hand-segoeprint` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/light-segoe` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/logo-title-condensed-impact` | 7 | 3, 13, 13, 13, 13, 10, 11 |
| `corpus/logo-title-serif-georgia` | 7 | 2, 13, 13, 13, 13, 10, 11 |
| `corpus/marker-inkfree` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/mono-consolas` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/narrow-arial` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/natural-variation-1` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/natural-variation-2` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/natural-variation-3` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `corpus/rounded-comic` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/script-brush` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/script-corsiva` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/script-gabriola` | 6 | 13, 12, 13, 13, 10, 11 |
| `corpus/script-segoe` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/serif-georgia` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/serif-italic-times` | 6 | 13, 13, 13, 13, 10, 11 |
| `corpus/symbols-fresh-condensed-impact` | 7 | 13, 13, 13, 13, 10, 15, 15 |
| `corpus/symbols-fresh-marker-inkfree` | 7 | 13, 13, 13, 13, 10, 15, 15 |
| `corpus/symbols-fresh-narrow-arial` | 7 | 13, 13, 13, 13, 10, 15, 15 |
| `corpus/symbols-fresh2-mono-courier` | 8 before, 7 after | 13, 13, 13, 13, 10, 15, 1, 16 before; 13, 13, 13, 13, 10, 16, 16 after |
| `corpus/symbols-fresh2-sans-verdana` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh2-script-segoe` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh2-serif-cambria` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-geometric-centurygothic` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-gothic-franklin` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-hand-lucida` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-mono-lucida` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-sans-arial` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-sans-calibri` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-sans-tahoma` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-sans-trebuchet` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-script-corsiva` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-fresh3-serif-palatino` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `corpus/symbols-hand-segoeprint` | 7 | 13, 13, 13, 13, 10, 14, 16 |
| `corpus/symbols-mono-consolas` | 7 | 13, 13, 13, 13, 10, 14, 16 |
| `corpus/symbols-serif-georgia` | 7 | 13, 13, 13, 13, 10, 14, 16 |
| `corpus/symbols-test-light-segoe` | 7 | 13, 13, 13, 13, 10, 12, 18 |
| `corpus/symbols-test-rounded-comic` | 7 | 13, 13, 13, 13, 10, 12, 18 |
| `corpus/symbols-test-serif-italic-times` | 7 | 13, 13, 13, 13, 10, 12, 18 |
| `corpus/titled-georgia` | 8 | 22, 26, 13, 13, 13, 13, 10, 11 |
| `corpus/titled-script` | 8 | 8, 26, 13, 13, 13, 13, 10, 11 |
| `elegant-calligraphy-sheet` | 7 | 12, 12, 13, 13, 12, 17, 13 |
| `elegant-script` | 6 | 13, 13, 13, 13, 10, 12 |
| `extended-latin-sheet` | 7 | 17, 17, 17, 17, 17, 17, 17 |
| `faint-letters-060` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `faint-letters-115` | 7 | 13, 13, 13, 13, 10, 16, 16 |
| `graffiti-variation-1` | 7 | 13, 13, 13, 13, 12, 20, 13 |
| `graffiti-variation-2` | 7 | 13, 13, 12, 13, 10, 17, 13 |
| `graffiti-variation-3` | 7 | 13, 13, 13, 13, 10, 17, 13 |
| `luxury-serif-sheet` | 7 | 12, 12, 13, 13, 11, 17, 13 |
| `ornamental-extended-latin-sheet` | 7 | 18, 17, 17, 18, 17, 18, 17 |
| `ornate-serif-sheet` | 7 | 13, 11, 13, 13, 10, 17, 13 |
| `smooth-script-sheet` | 7 | 13, 12, 13, 13, 10, 17, 13 |
| `tight-extended-latin-sheet` | 7 | 18, 17, 17, 18, 17, 18, 17 |
| `uneven-serif-sheet` | 7 | 13, 13, 13, 13, 10, 17, 13 |
