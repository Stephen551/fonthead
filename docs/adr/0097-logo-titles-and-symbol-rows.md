# ADR 0097 — Leave logo titles out by position, and measure symbol rows in any order

**Status:** Accepted (Part A live, Part B shadow only)
**Date:** 2026-12-19
**Builds on:** [ADR 0090](0090-charset-naming-scoreboard.md), [ADR 0091](0091-sheet-reader-shadow-mode.md), [ADR 0092](0092-switch-sheet-reader-on.md), [ADR 0094](0094-accent-backfill-and-case-decision.md), [ADR 0096](0096-guess-contradiction-guard.md)

## Context

Two kinds of real sheet defeated the sheet reader.

1. **Symbols in a different order.** The reader read the symbol rows nearly perfectly, but `classifyRows` only names a row that matches a known row. Symbols drawn in any other order became all `□`.
2. **A logo title.** A sheet with one large word and a small subtitle above the letters was held, because the maker counted one more row on the sheet than it had lines in the list. The words rule needs three separated repeated letters, and one word rarely has them. The subtitle was never read as a row of its own.

### Diagnosis of the logo title

`groupMarkBands` joins a thin band to the taller row just below it, because that is what detached accent marks look like. A subtitle close above the first letter row has the same shape, so it was joined to that row. The letter row was still named correctly, but the sheet then had one more detected band than the list had lines.

`corpus/logo-title-condensed-impact` (added here) shows the same failure:

| Band | `y0` | `y1` | Cells | What it is | Grouped row | Reading | Kind before this change |
|---:|---:|---:|---:|---|---:|---|---|
| 0 | 62 | 319 | 3 | Title | 0 | `SKYLARK` | `unnamed` |
| 1 | 341 | 380 | 17 | Caption | 1 (joined) | `ABCDEFGHIJKLM` | `known` |
| 2 | 413 | 541 | 13 | A to M | 1 (joined) | `ABCDEFGHIJKLM` | `known` |
| 3 to 7 | 685 | 1879 | 13, 13, 13, 10, 11 | The other five rows | 2 to 6 | all read | `known` |

## Decision

### Part A: titles by position (live)

`markTitleBlock(classified, groupedRows)` in `src/lib/sheet-reader-plan.ts` runs after `classifyRows` and before `mergePlanWithGuess`. It applies only when at least two letter rows are `known`.

1. **Title.** Above the first known letter row, an `unnamed` row with at most `TITLE_MAX_CELL_RATIO` (`0.5`) times the median cell count of the known letter rows becomes `words`. A title is drawn as a few joined shapes, and a row of characters as many separate ones.
2. **Subtitle.** If `groupMarkBands` joined a band onto the first known letter row, that band becomes its own `words` row and the letter row keeps only its own band. A known letter row has no accents, so the band is not accent marks.

`groupMarkBands` returns only the outer edges of a joined row, so `withMemberBands` pairs each grouped row with the detected bands inside it. `groupMarkBands` itself is unchanged.

The title rows go through the existing paint-out and its row-count safety check. If the check fails, the maker falls back to the position guess as before.

### Part B: symbol rows in any order (shadow only)

`nameSymbolRow(text, cells, used)` removes spaces, straightens curly quotes, and returns all `□` unless the reading has exactly one character per cell. It then keeps a character only if it is an ASCII mark, appears once in the row, and is not already on the sheet. Repeats go blank because at least one copy was misread and the reading cannot say which.

A row qualifies when it is `unnamed`, has no joined mark band, and its mean reading score is at least `SYMBOL_ROW_MIN_SCORE`.

It runs only when `fh-test-reader-shadow` is set. **Visitors do not get it.** `npm run score:charset:reader` reports it under SYMBOLS, with `--symbols-tuning` and `--symbols-test` to run one set. Private test sheets are listed in an ignored local file.

## Results

### Part A scoreboard (committed sheets)

| | Sheets | `EXACT` | `BLANKS` | `WRONG_FLAGGED` | `WRONG_SILENT` | Correct | Blank | Wrong |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Before | 34 | 22 | 6 | 6 | 0 | 2,056 | 379 | 481 |
| Before, with the two new sheets | 36 | 22 | 6 | 8 | 0 | 2,056 | 379 | 627 |
| After | 36 | 24 | 6 | 6 | 0 | 2,202 | 379 | 481 |

Both `logo-title-*` sheets went from `WRONG_FLAGGED` (0/0/73) to `EXACT` (73/0/0). No other committed sheet changed.

### Part B tuning set

Three faces, five standard rows, then `.,:;!?'"()[]{}` and `@#$%^&*+-=_/\|<>`. One constant was changed, once, using only these sheets:

| `SYMBOL_ROW_MIN_SCORE` | Right | Blank | Wrong |
|---|---:|---:|---:|
| Rule off | 0 | 90 | 0 |
| `0.85` (start) | 46 | 44 | 0 |
| `0.75` (kept) | 72 | 18 | 0 |

All three punctuation rows scored below `0.85` (`0.727`, `0.758`, `0.771`), because wide gaps around small marks lower the mean. `0.75` admits the two whose length matches their cells. The third reads one character short, so it is blank at any cutoff.

### Part B test set

Three other faces, with the same 30 symbols in another order, split 12 and 18. The sheets, their truth and their baseline were committed in `0e27bcd` (2026-12-19T16:12:58-05:00), before the single shadow run (16:13:04 to 16:20:30). Nothing was changed afterwards.

| Sheet | Right | Blank | Wrong |
|---|---:|---:|---:|
| `symbols-test-light-segoe` | 30 | 0 | 0 |
| `symbols-test-rounded-comic` | 11 | 18 | 1 |
| `symbols-test-serif-italic-times` | 27 | 3 | 0 |
| Total | 68 | 21 | 1 |

**Every wrong cell:**

- `corpus/symbols-test-rounded-comic` row 6, column 5: expected `;`, given `:`. The row scored `0.912`, so the original `0.85` cutoff would have let it through too.

The rule changed no symbol cell on any other committed sheet.

## Consequences

- A sheet with a logo and a subtitle above its letters now builds, with both left out and counted in the notice.
- The subtitle rule treats any band joined above the first known letter row as text. A face whose first row has flourishes floating clear above the letters would lose them. Such a sheet was previously held on a row mismatch. None on the scoreboard does this.
- **The symbol rule is not ready to switch on.** It gave one wrong character, and the rule for visitors is that a blank is acceptable where a wrong character is not. A mark misread as a different mark, confidently and only once in its row, passes every check. Here the real `:` was in the next row, whose reading was one character short and so went blank, leaving nothing to expose the clash.
- Any fix must be tuned on the tuning set and judged on new test sheets, because this test set has now been seen.

## Evidence

- `test/sheet-reader-plan.test.ts`: 41 passed (29 existing, unedited, plus T1 to T5, S1 to S6, and the qualifying check).
- `e2e/sheet-reader.spec.ts`: 5 passed, including the new `logo-title` test.
- `npm run score:charset -- --check` against the previous baseline: exit 0, two new sheets, none worse. Run again after Part B: exit 0, six new sheets, none worse.
- `src/middleware.ts` is unchanged. No dependency, analytics event or migration was added.
