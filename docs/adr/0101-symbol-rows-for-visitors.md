# ADR 0101 — Close two holes in the guarded set, test it blind on ten more faces, and switch symbol rows on

**Status:** Accepted (Part A and Part B done: symbol rows are named for visitors)
**Date:** 2026-12-21
**Builds on:** [ADR 0097](0097-logo-titles-and-symbol-rows.md), [ADR 0099](0099-symbol-shape-check.md), [ADR 0100](0100-symbol-guarded-set.md)

## Context

ADR 0100 kept a thin stroke or dot only when its shape confirmed it, and gave no wrong name on fresh test set 2. Two things kept it in shadow:

1. **Two holes.** A `~` measures like a `-`, and a `` ` `` measures like a `'`. If the reader named a tilde as a hyphen or a backtick as an apostrophe, the check kept the wrong name.
2. **Thin proof.** The rule named 44 cells blind. Earlier rounds went wrong about once in 80 named cells.

The rule for visitors is unchanged: a blank cell is acceptable, and a wrongly named cell is not. This was the last pass. Any wrong name from the symbol rule on fresh test set 3 would have meant Part A only.

## What counts as a wrong name

- **A wrong name from the symbol rule** is a cell where `nameSymbolRows` with the shape check gives a character, and that character is not the truth character for the drawing in that cell.
- A sheet where the number of detected rows does not match the truth file is a **row mismatch sheet**. It is reported in its own table, with the count of cells the rule named on it. Any cell the rule names on such a sheet counts as a wrong name.

The scoreboard counts what the rule named on the maker's own lines, so a row mismatch sheet is counted too. `npm run score:charset:reader` prints, for every set, `NAMED BY THE SYMBOL RULE`, `ROW MISMATCH SHEETS` and `WRONG NAMES FROM THE SYMBOL RULE`.

## Decision

### Part A: two more conditions

`measureGuardedCell` now also gives **ink fill**: the number of ink pixels in the ink box divided by the area of the ink box. Every cell with ink gets it, together with slant, top and bottom. A cell with no ink gets none of the four, so every rule that needs position answers "cannot tell" and the cell stays blank.

| Rule | Added condition | Constant |
|---|---|---|
| `-` | Ink fill at least 0.7 | `HYPHEN_MIN_FILL` |
| `'` | Slant at least -0.15, and height over width at least 1.3 | `QUOTE_MIN_SLANT`, `QUOTE_MIN_HEIGHT_RATIO` |

Nothing else about the rules changed. `` ` `` and `~` stay always blank. No guarded character was added or removed, and no cutoff from ADR 0100 or earlier was changed.

A shape built by hand without a fill value, as in some unit tests, is checked on the other `-` conditions only. A real measured cell always has fill: `test/symbol-shape.test.ts` measures 200 generated cells and checks that every one with ink has fill, top and bottom. The `'` rule answers "cannot tell" without a slant, as `|`, `/` and `\` do.

**Measurements behind the cutoffs.** These come from the scoreboard's own measurements. The Courier New sheet of fresh test set 2 is left out of the first two rows, because its rows are misaligned and its cells sit under the wrong drawings.

| Measure | 12 earlier sheets | Fresh test set 3, 10 sheets |
|---|---|---|
| Ink fill of `-` | 0.63 to 1.00 | 0.54 to 1.00 |
| Ink fill of `~` | 0.47 to 0.59 | 0.49 to 0.71 |
| Slant of `'` | -0.05 to 0.28 | -0.11 to 0.34 |
| Slant of `` ` `` | -0.47 to -0.36 | -0.42 to -0.32 |
| Height over width of `'` | 1.57 to 6.00 | 1.72 to 2.40 |
| Height over width of `` ` `` | 0.67 to 0.95 | 0.49 to 1.13 |

**Cutoffs.** The prompt allowed one adjustment using the tuning set and fresh test set 2. None was made, because fresh test set 3 had already been scored once by mistake (below). The cutoffs are exactly as the owner gave them.

| Cutoffs | Tuning set | Fresh test set 2 |
|---|---:|---:|
| ADR 0100 rules (before) | 71/19/0 | 44/52/32 |
| With the two conditions (after) | 71/19/0 | 44/52/32 |

The two conditions removed no right name on either set.

### Part B: symbol rows for visitors

Committed in `54cf3c6`, after Part A.

In the live path in `Maker.tsx`, when the guess is not trusted and the merged plan uses the reader, the reader's merged lines now go through `nameSymbolRows` with the shape check before they become the list the visitor sees. These are the same conditions as in shadow.

`detectGeometry` keeps the black and white image for every mono upload. Whether the reader runs is known only after the geometry, and keeping the image costs no extra work, since it is made anyway. If the ink is missing, `symbolShapesOf` returns no shapes, and every guarded character comes out blank.

Everything else about the build is unchanged: the pause from ADR 0096, blank builds, the notices and the four counters. No model, library, origin, cookie or analytics event was added, and nothing a visitor uploads leaves the browser.

## The sets and results

Right, blank and wrong symbol cells. Without the rule every symbol cell is blank.

| Set | Sheets | Rule alone | ADR 0100 rules | With the two conditions |
|---|---:|---:|---:|---:|
| Tuning | 3 | 72/18/0 | 71/19/0 | 71/19/0 |
| Regression | 10 | 167/107/34 | 164/112/32 | 164/112/32 |
| Fresh test set 3 | 10 | 169/151/0 | 151/169/0 (the mistaken run) | 150/170/0 |

Wrong names from the symbol rule, with the two conditions: **0 on every set.** The 32 wrong cells in the regression set are the Courier New row mismatch below, where the rule named nothing.

### Regression set

| Sheet | ADR 0100 rules | With the two conditions | Named by the rule | Wrong names |
|---|---:|---:|---:|---:|
| `symbols-test-light-segoe` | 30/0/0 | 30/0/0 | 30 | 0 |
| `symbols-test-rounded-comic` | 10/20/0 | 10/20/0 | 10 | 0 |
| `symbols-test-serif-italic-times` | 27/3/0 | 27/3/0 | 27 | 0 |
| `symbols-fresh-condensed-impact` | 24/6/0 | 24/6/0 | 24 | 0 |
| `symbols-fresh-marker-inkfree` | 0/30/0 | 0/30/0 | 0 | 0 |
| `symbols-fresh-narrow-arial` | 29/1/0 | 29/1/0 | 29 | 0 |
| `symbols-fresh2-mono-courier` | 0/0/32 | 0/0/32 | 0 | 0 |
| `symbols-fresh2-sans-verdana` | 14/18/0 | 14/18/0 | 14 | 0 |
| `symbols-fresh2-script-segoe` | 0/32/0 | 0/32/0 | 0 | 0 |
| `symbols-fresh2-serif-cambria` | 30/2/0 | 30/2/0 | 30 | 0 |

### Fresh test set 3

Ten faces no other `symbols-*` sheet uses, in rows the owner fixed: `-")~|%:[,>^'{!_&` and ``;(`/.]@*\}#<+?$=``. All ten fonts were installed. Lucida Handwriting is registered on Windows as "Lucida Handwriting Italic", in the "Lucida Handwriting" family, and rendered as itself. The sheets came from `node scripts/gen-corpus.mjs --symbols-only`. That run also rewrote the line endings of six earlier truth files, which were restored before the commit, so no other tracked corpus file changed.

The sheets, their truth files and their baseline entries were committed in `16ff2cd` (2026-12-21T08:45:05-05:00).

**A mistaken early run.** At 08:45:15 to 08:48:11, before the two conditions were written, I ran the tuning set and fresh test set 2 to record the "before" numbers. The scoreboard then sorted every `corpus/symbols-*` sheet it did not recognise into the tuning set, so the ten fresh3 sheets were scored once on ADR 0100's rules. These summary lines were seen. The per-cell measurements in that log were not read.

```
TUNING (13 sheets, 26 symbol rows): 0/410/0 -> 241/169/0 -> 222/188/0
  corpus/symbols-fresh3-geometric-centurygothic: 0/32/0 -> 16/16/0 -> 14/18/0
  corpus/symbols-fresh3-gothic-franklin: 0/32/0 -> 16/16/0 -> 14/18/0
  corpus/symbols-fresh3-hand-lucida: 0/32/0 -> 15/17/0 -> 11/21/0
  corpus/symbols-fresh3-mono-lucida: 0/32/0 -> 0/32/0 -> 0/32/0
  corpus/symbols-fresh3-sans-arial: 0/32/0 -> 29/3/0 -> 28/4/0
  corpus/symbols-fresh3-sans-calibri: 0/32/0 -> 31/1/0 -> 30/2/0
  corpus/symbols-fresh3-sans-tahoma: 0/32/0 -> 14/18/0 -> 13/19/0
  corpus/symbols-fresh3-sans-trebuchet: 0/32/0 -> 16/16/0 -> 14/18/0
  corpus/symbols-fresh3-script-corsiva: 0/32/0 -> 16/16/0 -> 13/19/0
  corpus/symbols-fresh3-serif-palatino: 0/32/0 -> 16/16/0 -> 14/18/0
WRONG SYMBOL CELLS — TUNING (0):
```

The owner then decided: use the two cutoffs exactly as given, make no tuning pass, run fresh test set 3 once on the changed rules, and record the mistake here. The scoreboard now gives fresh test set 3 its own set. **No cutoff or rule was changed after the mistaken run, or after the real one.**

The two conditions were committed in `12b1e79` (10:09:16). Fresh test set 3 was then scored once on the changed rules, in a single run over every sheet from 10:09:20 to 10:20:07.

| Sheet | Rule alone | With the two conditions | Named by the rule | Wrong names |
|---|---:|---:|---:|---:|
| `symbols-fresh3-geometric-centurygothic` | 16/16/0 | 14/18/0 | 14 | 0 |
| `symbols-fresh3-gothic-franklin` | 16/16/0 | 14/18/0 | 14 | 0 |
| `symbols-fresh3-hand-lucida` | 15/17/0 | 10/22/0 | 10 | 0 |
| `symbols-fresh3-mono-lucida` | 0/32/0 | 0/32/0 | 0 | 0 |
| `symbols-fresh3-sans-arial` | 29/3/0 | 28/4/0 | 28 | 0 |
| `symbols-fresh3-sans-calibri` | 31/1/0 | 30/2/0 | 30 | 0 |
| `symbols-fresh3-sans-tahoma` | 14/18/0 | 13/19/0 | 13 | 0 |
| `symbols-fresh3-sans-trebuchet` | 16/16/0 | 14/18/0 | 14 | 0 |
| `symbols-fresh3-script-corsiva` | 16/16/0 | 13/19/0 | 13 | 0 |
| `symbols-fresh3-serif-palatino` | 16/16/0 | 14/18/0 | 14 | 0 |
| **Total** | 169/151/0 | **150/170/0** | **150** | **0** |

Against the mistaken run on ADR 0100's rules, the one difference is the `-` on `symbols-fresh3-hand-lucida` (ink fill 0.54), a right name the new condition removed. The other 18 names the check removed are the same as on ADR 0100's rules: 8 `~` (always blank), 7 `,` blanked by the pair rule because that sheet's `.` was not named, a `|` and a `_` on `symbols-fresh3-hand-lucida`, and a `"` on `symbols-fresh3-script-corsiva`, whose ADR 0100 rules disagreed. All 19 were right names. `symbols-fresh3-mono-lucida` is not a row mismatch sheet (7 rows against 7). The rule named nothing on it.

**Row mismatch sheets**

| Set | Sheet | Detected rows | Truth rows | Named by the rule |
|---|---|---:|---:|---:|
| Fresh test set 3 | none | | | |
| Regression | `symbols-fresh2-mono-courier` | 8 | 7 | 0 |
| Other committed sheets | `extended-latin-sheet` | 8 | 7 | 0 |

**Every guarded character on fresh test set 3** (named by the rule alone, and kept by the shape check):

| Character | On the sheets | Named by the rule | Kept | Blanked | Wrong |
|---|---:|---:|---:|---:|---:|
| `\|` | 10 | 9 | 8 | 2 | 0 |
| `/` | 10 | 1 | 1 | 9 | 0 |
| `\` | 10 | 2 | 2 | 8 | 0 |
| `!` | 10 | 9 | 9 | 1 | 0 |
| `:` | 10 | 9 | 9 | 1 | 0 |
| `;` | 10 | 2 | 2 | 8 | 0 |
| `.` | 10 | 2 | 2 | 8 | 0 |
| `,` | 10 | 9 | 2 | 8 | 0 |
| `'` | 10 | 8 | 8 | 2 | 0 |
| `"` | 10 | 9 | 8 | 2 | 0 |
| `-` | 10 | 9 | 8 | 2 | 0 |
| `_` | 10 | 8 | 7 | 3 | 0 |
| `` ` `` | 10 | 0 | 0 | 10 | 0 |
| `~` | 10 | 8 | 0 | 10 | 0 |

### Private sheets

The private sheets on the owner's machine were scored in the same run. The owner has the counts. No private name, text, character or score is recorded here.

### Other committed sheets

The symbol rule named no cell on any other committed sheet.

## The gate

Gate condition 4 was changed by the owner after the mistaken run: count the cells the rule names on fresh test sets 2 and 3 together, on the changed rules, with at least 150 together meeting it.

| Condition | Met |
|---|---|
| 1. Tuning set: 0 wrong names from the symbol rule | Yes |
| 2. Regression set: 0 wrong names from the symbol rule | Yes |
| 3. Fresh test set 3: 0 wrong names from the symbol rule | Yes |
| 4. Cells named by the rule on fresh test sets 2 and 3 together: at least 150 | Yes: 44 + 150 = 194 |
| 5. Private sheets: 0 wrong names from the symbol rule | Yes |
| 6. No committed sheet has a symbol cell that was right before and is wrong now | Yes |

**The stopping rule was not reached. Part B was done.**

## Scoreboard

`npm run score:charset -- --check` with Part B, against the baseline from `16ff2cd`, passed with none worse. Every committed `symbols-*` sheet where the rule names a cell improved, 19 in all. On every one, the correct count went up by exactly the number of cells the rule named in the shadow run. The baseline was then rewritten.

| Committed sheets | Sheets | `EXACT` | `BLANKS` | `WRONG_FLAGGED` | `WRONG_SILENT` | Correct | Blank | Wrong |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Before Part B | 59 | 24 | 28 | 7 | 0 | 3,566 | 1,065 | 575 |
| After Part B | 59 | 26 | 26 | 7 | 0 | 3,951 | 680 | 575 |

`symbols-mono-consolas` and `symbols-test-light-segoe` went from `BLANKS` to `EXACT`. No other outcome changed, and no sheet gained a wrong cell.

## Consequences

- **Visitors now get symbol rows drawn in any order**, named from the reader's reading, with every thin stroke and dot kept only when its shape confirms it. Every wrong name seen in four rounds is blank.
- **The first hole is narrowed, not closed.** On fresh test set 3, the `~` of Trebuchet MS measures ink fill 0.71, above the 0.7 cutoff, and it passes every other `-` condition. If the reader names that tilde `-`, and no real `-` is already named on the sheet, the wrong name is kept. The reader named it `~` in this run, so it did not happen. No cutoff was changed after the run.
- **The second hole is closed on every sheet measured.** Every `` ` `` has slant -0.32 or less, against a cutoff of -0.15.
- **The cost is right names.** The `-` condition removed the one hyphen on `symbols-fresh3-hand-lucida` (ink fill 0.54). The pair rule for `.` and `,` still blanks both whenever the reader names only one, and on fresh test set 3 that happened on 7 of 10 sheets.
- **Row mismatch sheets** stay a separate problem, as on `symbols-fresh2-mono-courier`. The rule named nothing on either row mismatch sheet in this run.
- Fresh test set 3 has now been seen.
- **A kerning failure on Lucida Console, not caused by the symbol work.** `symbols-fresh3-mono-lucida` fails the corpus cap over-kern weld gate: worst pair `Tr`, 145 against a limit of 60. It fails the same way at `16ff2cd`, before either part, and the symbol rule names no cell on it. It is the one entry in `KNOWN_TYPOGRAPHY_FAILURES` in `e2e-corpus/corpus.spec.ts`. For that sheet and that gate only, the spec asserts the gate still fails, so the entry has to be removed when the kerning is fixed. Every other gate still applies to the sheet, and no limit changed. Fixing the kerning is a separate piece of work.

## Evidence

- `test/symbol-shape.test.ts`: one case that agrees and one on the wrong side of each new cutoff, the two holes from ADR 0100 (a `-` with ink fill 0.55, and a `'` with slant -0.42 and height over width 0.9, both blank), ink fill on hand-drawn cells, and fill on 200 generated real cells. No existing test expectation was edited.
- `e2e/sheet-reader.spec.ts`: uploads `symbols-test-light-segoe` with no test flag set, and checks every cell in the list is its truth character or `□`, with at least 20 symbol cells named.
- At `54cf3c6`: `npm test` 616 passed in 60 files. `npm run check` 0 errors and 0 warnings. `npm run test:e2e` 138 passed and 2 skipped. `npm run score:charset -- --check` passed with no regressions. At `1b3b596`: `npm run test:corpus` 144 passed and 0 failed. The three sheets in `EXPECTED_HELD` still pause, and no other sheet does.
