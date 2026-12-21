# ADR 0100 — Keep thin strokes and dots only when their shape confirms them

**Status:** Accepted (Part A shadow only, Part B not done)
**Date:** 2026-12-20
**Builds on:** [ADR 0097](0097-logo-titles-and-symbol-rows.md), [ADR 0099](0099-symbol-shape-check.md)

## Context

The symbol row rule from ADR 0097 has produced two wrong names in two rounds, from two different look-alikes:

1. `;` named `:` on `symbols-test-rounded-comic`. ADR 0099's shape check fixed it.
2. `\` named `|` on `symbols-fresh-narrow-arial`. ADR 0099 counted blobs, and both characters are one blob.

ADR 0099 trusted a name unless the character was in a known problem pair, so it found problems one at a time, after they happened. This round reverses that: a thin stroke or dot keeps its name only when its shape confirms it.

The rule for visitors is unchanged: a blank cell is acceptable, and a wrongly named cell is not.

This is the last round of hand rules for symbols. If fresh test set 2 showed any wrong name, only Part A would be done and the owner would decide whether to stop.

## Decision

### The guarded set (shadow only)

```
| / \ ! : ; . , ' " - _ ` ~
```

A guarded character named by `nameSymbolRow` is kept only if its rule returns "agrees". Anything else becomes `□`. A name is never swapped for another. Every other symbol behaves as before. The guarded set replaces `LOOK_ALIKES` and the four pair rules of ADR 0099. `checkSymbolRowShapes` and `nameSymbolRows` in `src/lib/sheet-reader-plan.ts` are still where the check runs.

A name the check removes does not count as used, so a later row may name it.

### Measurements

`measureGuardedCell` in `src/lib/symbol-shape.ts` measures the black and white image inside the cell box. It builds on `measureSymbolCell`, which is unchanged.

- **Ink box:** the smallest box around all the ink in the cell.
- **Stacked blobs:** pieces of ink separated by empty pixel rows, top to bottom, with each height.
- **Side by side blobs:** pieces separated by empty pixel columns.
- **Slant:** the mean inked column of the top third of the ink box minus that of the bottom third, divided by the box width. A positive slant leans like `/` and a negative one like `\`.
- **Top and bottom:** the edges of the ink box as a share of the detected row band, 0 at the top and 1 at the bottom. **Centre** is their mean.

A row is **tall enough** for position rules when its band is at least `ROW_TALL_ENOUGH_RATIO` (`0.6`) times the median band of the `known` letter rows, using the same test for letter rows as `markTitleBlock`. Otherwise every rule that uses top, bottom or centre returns "cannot tell". `symbolRowsTallEnough` decides this.

### The rules

The measured ranges come from the nine committed `symbols-*` sheets as `measureGuardedCell` reads them, and they match the owner's figures to within rounding in the last digit. The cutoffs sit between them.

| Character | Agrees when all of these are true | Measured on the nine sheets |
|---|---|---|
| `\|` | 1 stacked blob. Slant from -0.15 to 0.15. Width over height at most 0.2. | slant 0.00 to 0.08, width over height 0.05 to 0.15 |
| `/` | 1 stacked blob. Slant at least 0.3. | 0.39 to 0.60 |
| `\` | 1 stacked blob. Slant at most -0.3. | -0.60 to -0.38 |
| `!` | 2 stacked blobs. Upper height over lower at least 2.0. | 2.70 to 6.63 |
| `:` | 2 stacked blobs. Lower height over upper at most 1.15. | 0.96 to 1.07 |
| `;` | 2 stacked blobs. Lower height over upper at least 1.25. | 1.36 to 3.10 |
| `'` | 1 stacked blob and 1 side by side. Row tall enough. Bottom at most 0.5. | bottom 0.28 to 0.41 |
| `"` | 2 side by side blobs. Row tall enough. Bottom at most 0.5. | bottom 0.27 to 0.40 (one `"` measures 1 side by side blob) |
| `-` | 1 stacked blob. Height over width at most 0.7. Row tall enough. Centre from 0.35 to 0.65. | height over width 0.19 to 0.61, centre 0.48 to 0.55 |
| `_` | 1 stacked blob. Height over width at most 0.25. Row tall enough. Centre at least 0.68. | height over width 0.07 to 0.17, centre 0.72 to 0.97 |
| `.` and `,` | The pair rule below. | |
| `` ` `` and `~` | Never. Always blank. | no rule |

### The pair rule for `.` and `,`

One cell cannot tell a period from a comma. On the nine sheets a period's height over its width runs from 0.75 to 1.25 and a comma's from 1.18 to 2.47, and the two ranges overlap. `checkPeriodCommaPair` keeps both only if all of these hold:

1. Across the sheet, the rule named exactly one cell `.` and exactly one cell `,`.
2. Each is 1 stacked blob and 1 side by side blob.
3. Each is in a row that is tall enough, with its top at least 0.5.
4. The height of the cell named `,` over the height of the cell named `.` is at least 1.25.

Otherwise both are blank. If the reader swapped the two names, the taller cell would be the one named `.`, and step 4 fails. Measured across the nine sheets, step 4 gives 1.04 on `symbols-fresh-marker-inkfree` and 1.32 to 3.88 on the other eight.

### Tuning

The cutoffs could be adjusted once, using only the tuning set. None was changed:

| Cutoffs | Right | Blank | Wrong |
|---|---:|---:|---:|
| Rule alone | 72 | 18 | 0 |
| Starting cutoffs | 71 | 19 | 0 |
| Kept (unchanged) | 71 | 19 | 0 |

The one right name removed was `,` on `symbols-serif-georgia` row 6 column 2. The pair rule blanked it because the rule had not named that sheet's `.`. No cutoff value changes that.

## The sets and results

Right, blank and wrong symbol cells. Without the rule every cell is blank.

| Set | Rule alone | ADR 0099 check | Guarded set |
|---|---:|---:|---:|
| Tuning, 3 sheets | 72/18/0 | 72/18/0 | 71/19/0 |
| Regression, 6 sheets | 121/57/2 | 119/60/1 | 120/60/0 |
| Fresh test set 2, 4 sheets | 46/50/32 | not run | 44/52/32 |

### Regression set

| Sheet | Rule alone | Guarded set |
|---|---:|---:|
| `symbols-test-light-segoe` | 30/0/0 | 30/0/0 |
| `symbols-test-rounded-comic` | 11/18/1 | 10/20/0 |
| `symbols-test-serif-italic-times` | 27/3/0 | 27/3/0 |
| `symbols-fresh-condensed-impact` | 25/5/0 | 24/6/0 |
| `symbols-fresh-marker-inkfree` | 0/30/0 | 0/30/0 |
| `symbols-fresh-narrow-arial` | 28/1/1 | 29/1/0 |

Both earlier wrong cells are now blank:

- `symbols-test-rounded-comic` row 6 column 5, a `;` named `:`. Row score 0.912. Stacked blobs 22 and 30 (lower over upper 1.36), so `:` disagrees.
- `symbols-fresh-narrow-arial` row 6 column 15, a `\` named `|`. Row score 0.854. One blob 34 wide and 111 tall, slant -0.43, width over height 0.31, so `|` disagrees. The real `|` in row 7 is no longer blocked as already used, and is now named.

The other names removed were `,` on `symbols-test-rounded-comic` row 6 column 12, by the pair rule, and `"` on `symbols-fresh-condensed-impact` row 6 column 3, which measured 1 side by side blob.

### Fresh test set 2

Four sheets made by `scripts/gen-corpus.mjs`: Segoe Script, and three faces added to `FACES` for it (Verdana, Courier New and Cambria). Each has the five standard rows, then `|?.)#;_{'+>\&[~$` and ``,(!:-@/"}*`<]=^%`` in an order the owner fixed. Together the two rows hold all 32 ASCII symbols, including `` ` `` and `~`, which no earlier symbol sheet had.

The sheets, their truth files and their baseline entries were committed in `2e35c3c` (2026-12-20T17:58:57-05:00). The guarded set was committed in `fa8de22` (18:04:14). The sheets were scored once, in a single run over every sheet from 18:04:16 to 18:13:05. Nothing was changed afterwards.

| Sheet | Rule alone | Guarded set |
|---|---:|---:|
| `symbols-fresh2-mono-courier` | 0/0/32 | 0/0/32 |
| `symbols-fresh2-sans-verdana` | 15/17/0 | 14/18/0 |
| `symbols-fresh2-script-segoe` | 0/32/0 | 0/32/0 |
| `symbols-fresh2-serif-cambria` | 31/1/0 | 30/2/0 |
| Total | 46/50/32 | 44/52/32 |

**Every wrong cell.** All 32 symbol cells of `symbols-fresh2-mono-courier` are scored wrong, and none of them is a name the symbol rule gave. Courier's `_` sits low enough that `detectGeometry` finds it as a row of its own, so the sheet has 8 detected rows against 7 drawn. The list therefore has one line too many, and every symbol cell is scored against the wrong row. The baseline written before any rule ran shows the same thing on today's live path: `WRONG_FLAGGED`, 8 rows against 7. The symbol rule named no cell on this sheet. The row read as `I?.)#;_{'+>\&[~$` has 16 characters for 15 cells, the lone `_` row read as `-` scored 0.684, and the last row was read as 14 characters for its 16 drawn symbols.

| Row | Columns | Expected | Given | Row score |
|---:|---|---|---|---:|
| 6 | 1 to 16 | `\|?.)#;_{'+>\&[~$` | row mismatch, 8 rows against 7 | 0.795 |
| 7 | 1 to 16 | ``,(!:-@/"}*`<]=^%`` | row mismatch, 8 rows against 7 | 0.684 for the lone `_` band; 0.856 for the last row |

The per-cell list, with the measurements of whatever cell lines up under each position, is in the scoreboard output (`WRONG SYMBOL CELLS — FRESH2`). Those measurements belong to the misaligned row, not to the expected character.

**Names the check removed:** `,` on `symbols-fresh2-sans-verdana` row 7 column 1, by the pair rule, because that sheet's `.` was not named, and `~` on `symbols-fresh2-serif-cambria` row 6 column 15, which is always blank.

**Every guarded character in the run:**

| Character | On the sheets | Named by the rule | Kept | Blanked | Wrong (row mismatch) |
|---|---:|---:|---:|---:|---:|
| `\|` | 4 | 1 | 1 | 2 | 1 |
| `/` | 4 | 2 | 2 | 1 | 1 |
| `\` | 4 | 1 | 1 | 2 | 1 |
| `!` | 4 | 2 | 2 | 1 | 1 |
| `:` | 4 | 2 | 2 | 1 | 1 |
| `;` | 4 | 1 | 1 | 2 | 1 |
| `.` | 4 | 1 | 1 | 2 | 1 |
| `,` | 4 | 2 | 1 | 2 | 1 |
| `'` | 4 | 1 | 1 | 2 | 1 |
| `"` | 4 | 2 | 2 | 1 | 1 |
| `-` | 4 | 2 | 2 | 1 | 1 |
| `_` | 4 | 1 | 1 | 2 | 1 |
| `` ` `` | 4 | 0 | 0 | 3 | 1 |
| `~` | 4 | 1 | 0 | 3 | 1 |

`symbols-fresh2-script-segoe` scored below `SYMBOL_ROW_MIN_SCORE` in both rows, so nothing on it was named.

### Private sheets

The private sheets on the owner's machine were scored in the same run. The owner has the counts. No private name, text, character or score is recorded here.

### Other committed sheets

The guarded set changed no symbol cell on any other committed sheet.

## The gate

| Condition | Met |
|---|---|
| 1. Tuning set: 0 wrong | Yes |
| 2. Regression set: 0 wrong | Yes |
| 3. Fresh test set 2: 0 wrong | **No, as worded: 32 wrong cells, all from the row mismatch on `symbols-fresh2-mono-courier`, none named by the symbol rule** |
| 4. Private sheets: 0 wrong names from the symbol rule | Yes |
| 5. No committed symbol cell that was right before is wrong now | Yes |

**Part B was not done.** Symbol rows stay in shadow. The prompt exempts a drawing that was not detected for private sheets only, and not for the fresh set, so condition 3 is counted as false as worded.

**The stopping rule** applies if the fresh set shows any wrong name. The symbol rules gave no wrong name on fresh test set 2. The set does show 32 wrong cells from one detection failure. Whether that reaches the stopping rule is for the owner to decide.

## Consequences

- **Every wrong name seen so far is now blank**, on every set, and no new wrong name appeared.
- The cost is right names. Across the tuning and regression sets the guarded set kept 191 cells against 193 for the rule alone. On fresh test set 2 it kept 44 against 46.
- **The pair rule needs both `.` and `,` named on the sheet.** A sheet where the reader names only one of them loses that one. This happened on three committed sheets.
- **Two blind spots in the rules as specified, not hit in this run.** On fresh test set 2, a `~` measures as one flat, centred blob (height over width 0.37 to 0.46, centre 0.45 to 0.48), which the `-` rule accepts. A `` ` `` measures as one blob high in the row (bottom 0.19 to 0.27), which the `'` rule accepts. If the reader names a `~` as `-` or a `` ` `` as `'`, and the real character has not already been named on the sheet, the guarded set keeps the wrong name.
- **A symbol that sits clear below the row can become a row of its own.** On Courier New, `_` did, and the whole sheet was misaligned. This is a geometry problem the symbol rules cannot see, and today's live path has it too.
- Fresh test set 2 has now been seen.

## Evidence

- `test/symbol-shape.test.ts` covers every rule in the table: a case that agrees, one past each cutoff, and one with the wrong number of blobs. It also covers the pair rule (both present, names swapped, only one present, two cells named the same, and each failing condition), the cell that failed in ADR 0099, `` ` `` and `~` always blank, and a row that is not tall enough blanking `'`, `"`, `-`, `_`, `.` and `,`.
- The seven ADR 0099 unit tests for the four pair rules were replaced. No other test expectation was edited.
- `npm run score:charset:reader` reports fresh test set 2 under FRESH2, with every guarded cell and its measurements, the per-character table, and every name the check removed. `--symbols-fresh2` runs that set alone.
- At `fa8de22`: `npm test` 608 passed in 60 files. `npm run check` 0 errors and 0 warnings. `npm run test:e2e` 137 passed and 2 skipped. `npm run test:corpus` 124 passed, and the three sheets in `EXPECTED_HELD` still pause and no other sheet does. `npm run score:charset -- --check` passed with no regressions.
