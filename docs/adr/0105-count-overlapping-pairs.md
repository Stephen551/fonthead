# ADR 0105 — Count cells that hold two overlapping drawings, and leave them whole

**Status:** Accepted as a count only. The rule failed its blind test and is not switched on, so nothing changes for visitors.
**Date:** 2026-12-21
**Builds on:** [ADR 0101](0101-symbol-rows-for-visitors.md)

## Context

On one uploaded sheet a row holds 12 drawings and the maker finds 11 cells. Two slanted drawings stand so close that they share columns, so no straight vertical cut separates them. Every name after them in the row then sits one cell off.

No committed sheet showed this, so there was nothing to measure a fix against.

## Decision

1. Add a generated sheet that shows it, `overlap-italic-parens`.
2. Add the split rule as a count only: `src/lib/cell-split.ts`, listed by `e2e-corpus/cell-split-count.spec.ts`. The maker does not call it.
3. Do not switch it on. The owner changed condition 4 to allow a changed count where the split cell holds two drawings, and asked for a blind false-split test on four fresh sheets first. That test gave 2 false splits against a limit of 0.

## The sheet

Georgia Italic at weight 400, the five standard rows, then `.,:;!()'"-` and `|*//[]?+`. In `()` and `//` the second drawing is pulled back until it shares 20 percent of the narrower drawing's width. `node scripts/gen-corpus.mjs --overlap-only` makes this sheet and no other.

The second pair is `//`. A `/` beside a `\` leans the other way: in all 27 faces checked, italic at weights 400 and 700, the two touch before they share a column, in either order. Two slashes use only the characters asked for and do overlap.

On unchanged code each pair is cut as one cell:

| Row | Drawings | Cells found |
|---|---:|---:|
| 6 | 10 | 9 |
| 7 | 8 | 7 |

The scoreboard gives this sheet 68 right, 7 blank and 5 wrong, and the maker builds it with blanks. All 5 come from row 6 and row 7 being one cell short: three names in row 6 sit on the right drawing but one place before the truth file's position, and the last place of each row is missing. The cell that holds `()` is named `(`.

**What a visitor gets today.** In the font built from this sheet, typing `(` gives both parentheses. The font build itself can separate the pairs: with a list of the right length, it cuts `(`, `)` and the two slashes into four clean glyphs. Only the cells the maker detects first are wrong.

**A limit of this sheet.** The maker does not accept a list that uses a character twice, so the sheet's true list, with two slashes, cannot be typed in as it stands. The build above used `/` and `\` for the two.

## The rule

A cell is split in two when its ink is exactly two connected pieces (diagonal pixels count as connected) and:

| Condition | Starting number | After the one adjustment |
|---|---:|---:|
| Each piece spans at least this share of the cell's ink height | 0.60 | 0.65 |
| The pieces share less than this much of the narrower piece's width | 0.35 | 0.35 |
| The cell is at least this many times the median cell width of its row | 1.5 | 1.75 |

The adjustment removes the three false splits. The `%` has a piece at 0.61 of the height, and the two `™` cells are 1.65 and 1.71 times the median width.

## Every cell the rule would split

A split of a cell that holds one character is false. `™` is one character. Each cell was looked at.

| Sheet | Row | Cell | Holds | Piece heights | Overlap | Width over median | At the starting numbers | After the adjustment |
|---|---:|---:|---|---|---:|---:|---|---|
| `black-script` | 1 | 6 | `FG` | 0.86 / 0.97 | 0.03 | 1.83 | right | split |
| `black-script` | 2 | 1 | `NO` | 1.00 / 0.97 | 0.00 | 2.08 | right | split |
| `black-script` | 2 | 9 | `WX` | 0.97 / 0.99 | 0.02 | 1.93 | right | split |
| `black-script` | 2 | 10 | `YZ` | 1.00 / 0.88 | 0.00 | 1.54 | right | kept whole |
| `corpus/accents-script-gabriola` | 2 | 4 | `QR` | 1.00 / 0.73 | 0.00 | 3.23 | right | split |
| `corpus/connected-cursive-2` | 1 | 11 | `KL` | 0.95 / 1.00 | 0.00 | 2.19 | right | split |
| `corpus/connected-cursive-3` | 1 | 6 | `FG` | 0.74 / 1.00 | 0.00 | 2.03 | right | split |
| `corpus/connected-cursive-3` | 2 | 10 | `WX` | 1.00 / 1.00 | 0.00 | 2.36 | right | split |
| `corpus/connected-cursive-5` | 1 | 11 | `KL` | 0.97 / 0.99 | 0.00 | 1.66 | right | kept whole |
| `corpus/overlap-italic-parens` | 6 | 6 | `()` | 1.00 / 1.00 | 0.19 | 2.72 | right | split |
| `corpus/overlap-italic-parens` | 7 | 3 | `//` | 1.00 / 1.00 | 0.19 | 2.26 | right | split |
| `corpus/script-gabriola` | 2 | 4 | `QR` | 1.00 / 0.73 | 0.00 | 3.23 | right | split |
| `corpus/symbols-fresh-marker-inkfree` | 7 | 13 | `%` | 0.90 / 0.61 | 0.03 | 3.03 | **false** | kept whole |
| `corpus/titled-georgia` | 1 | 6 | `dw` (title) | 1.00 / 0.63 | 0.00 | 2.46 | right | kept whole |
| `corpus/titled-georgia` | 1 | 20 | `ab` (title) | 0.66 / 1.00 | 0.00 | 1.92 | right | split |
| `corpus/titled-georgia` | 2 | 5 | `rs` (caption) | 0.97 / 1.00 | 0.00 | 1.63 | right | kept whole |
| `corpus/titled-georgia` | 2 | 12 | `rs` (caption) | 0.97 / 1.00 | 0.00 | 1.63 | right | kept whole |
| `corpus/titled-script` | 2 | 5 | `rs` (caption) | 0.97 / 1.00 | 0.00 | 1.63 | right | kept whole |
| `corpus/titled-script` | 2 | 12 | `rs` (caption) | 0.97 / 1.00 | 0.00 | 1.63 | right | kept whole |
| `elegant-calligraphy-sheet` | 1 | 6 | `FG` | 0.73 / 1.00 | 0.01 | 2.13 | right | split |
| `extended-latin-sheet` | 8 | 17 | `™` | 1.00 / 1.00 | 0.00 | 1.71 | **false** | kept whole |
| `luxury-serif-sheet` | 1 | 11 | `KL` | 1.00 / 0.86 | 0.00 | 2.41 | right | split |
| `luxury-serif-sheet` | 2 | 11 | `XY` | 1.00 / 0.90 | 0.00 | 2.35 | right | split |
| `ornamental-extended-latin-sheet` | 9 | 17 | `™` | 1.00 / 1.00 | 0.00 | 1.65 | **false** | kept whole |
| `ornate-serif-sheet` | 2 | 9 | `WX` | 0.94 / 0.99 | 0.07 | 2.40 | right | split |
| `smooth-script-sheet` | 2 | 10 | `WX` | 1.00 / 0.98 | 0.00 | 2.85 | right | split |

At the starting numbers there are 26 splits, 3 of them false. After the adjustment there are 16, none false: 14 on existing sheets and the 2 new pairs.

`detectGeometry` reads every sheet here as a black and white sheet, the color ones included. The rule was not tried on the color engine's own cells.

## The gate before the blind test

| Condition | Met |
|---|---|
| 1. On the new sheet both pairs are split and each half is the right drawing | Yes |
| 2. No false split on any committed sheet | Yes, after the adjustment |
| 3. No false split on private sheets, and the overlap there is split correctly | Yes |
| 4. Every existing sheet's cell counts are identical | **No**: 14 cells on 10 sheets would be cut in two |
| 5. Scoreboard none worse and `test:corpus` passes with the rule on | Not reached |

Condition 4 fails because of splits that are right. `FG`, `WX` or `KL` in a tight script is the same fault as the one this rule was written for. No setting of the three numbers aimed at false splits removes them, and tuning the rule to skip right splits on known sheets would only fit it to those sheets.

## The blind false-split test

The owner then changed condition 4: a cell count may change where the split cell holds two drawings by its truth file. Before the rule could be switched on, it had to give 0 false splits on four sheets in faces no other sheet uses. The sheets were committed first, the count was run once, and the three numbers were not changed afterwards.

Each sheet is the five standard rows, then `%"=:;!?÷™` and `MWmw&@#$`, drawn with no overlap, so any split is false. `node scripts/gen-corpus.mjs --split-fresh-only` makes them.

| Sheet | Face | Kind | False splits |
|---|---|---|---:|
| `split-fresh-stencil` | Stencil | broken strokes | 0 |
| `split-fresh-inline-colonna` | Colonna MT | broken strokes | **1** |
| `split-fresh-heavy-cooper` | Cooper Black | heavy display | **1** |
| `split-fresh-script-magneto` | Magneto | wide script | 0 |

Colonna MT is an inline face, not a stencil: only one stencil face is installed, and the owner approved Colonna MT as the second. Stencil has no lowercase, so its lowercase cells show capitals.

| Sheet | Row | Cell | Holds | Piece heights | Overlap | Width over median |
|---|---:|---:|---|---|---:|---:|
| `split-fresh-inline-colonna` | 6 | 9 | `™` | 1.00 / 1.00 | 0.00 | 2.74 |
| `split-fresh-heavy-cooper` | 6 | 9 | `™` | 1.00 / 1.00 | 0.00 | 2.01 |

Both are the `T` and the `M` of `™`. The other two `™` cells are kept whole only because their ink is not two pieces: the stencil one is six pieces and the Magneto one is a single piece. No letter with broken strokes was split. By these three measures a `™` looks the same as two letters cut as one, and at 2.74 it is wider than both pairs on the overlap sheet (2.72 and 2.26), so a width limit that kept it whole would keep them whole too. Raising the width from 1.5 to 1.75 had only removed the two `™` cells already seen.

**The gate is not met, so the rule stays off.** Condition 5 was not run. Without the rule, all four sheets already read with the right cell count in every row.

Two of the four sheets fail a typography gate in `corpus.spec.ts`. The rule is not switched on, so it is not the cause:

| Sheet | Gate | Pair | Measured | Limit | Cause |
|---|---|---|---:|---:|---|
| `split-fresh-inline-colonna` | capOverhang | `Tu` | 147 | 60 | The `u` stops 9 units below the arm of the `T`, so the kerning guard sees only the stem and allows the full 250 unit pull |
| `split-fresh-script-magneto` | crosser | `VA` | 285 | 260 | The long lead-in stroke of `A` runs across `V`; no kerning is applied |

The owner approved adding both to `KNOWN_TYPOGRAPHY_FAILURES`. No limit changed, and each entry fails the test if its sheet starts passing. Colonna MT has the same cause as Lucida Console ([ADR 0104](0104-tucked-pair-kerning.md)), so the two are to be fixed together. The check tried there acts only when less than 10 units of air are left. Colonna's `Tu` keeps 20.6, so that check would not have caught it.

## Options that were put to the owner

The owner chose the first, with the blind test above.


1. **Change condition 4** to allow a changed count where the cell was looked at and holds two drawings, then run condition 5. The table above is the list to approve.
2. **Leave it off.** A row that is one cell short stays short, and the visitor corrects the list by hand.

## Consequences

- Nothing in the maker changes. Cell counts on every sheet are what they were.
- `test:corpus` has one more test for the count. It fails if the rule would split a cell that nobody has looked at. The two false splits are listed in it as false.
