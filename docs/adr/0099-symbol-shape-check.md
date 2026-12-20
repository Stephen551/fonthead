# ADR 0099 — Check look-alike symbols by shape, and keep symbol rows in shadow

**Status:** Accepted (Part A shadow only, Part B not done)
**Date:** 2026-12-20
**Builds on:** [ADR 0090](0090-charset-naming-scoreboard.md), [ADR 0091](0091-sheet-reader-shadow-mode.md), [ADR 0097](0097-logo-titles-and-symbol-rows.md)

## Context

ADR 0097 named symbol rows drawn in any order from the sheet reader's own reading, and left the rule in shadow because it gave one wrong character. On `corpus/symbols-test-rounded-comic`, a `;` was confidently named `:`.

The rule for visitors is that a blank cell is acceptable and a wrongly named cell is not. Some symbols differ only by a small feature of shape that the reader gets wrong and plain measurement gets right, so the name can be checked against the ink.

## Decision

### The shape check (shadow only)

`checkSymbolShape` in `src/lib/symbol-shape.ts` compares a named character with the pieces of ink in its cell and answers "agrees", "disagrees" or "cannot tell". `measureSymbolCell` does the pixel counting separately.

| Pair | Measure | First of pair | Second of pair | Cannot tell |
|---|---|---|---|---|
| `:` and `;` | Height of the lower blob divided by the upper | at most 1.15 | at least 1.25 | between, or not exactly two stacked blobs |
| `.` and `,` | Height divided by width | at most 1.08 | at least 1.15 | between, or not exactly one blob |
| `'` and `"` | Blobs side by side | 1 | 2 | any other count |
| `!` and `\|` | Blobs stacked | 2 | 1 | any other count |

Stacked blobs are split by empty pixel rows, and side by side blobs by empty pixel columns. The cell boxes and the black and white image are the ones `detectGeometry` already makes. It keeps the image only when asked to, and only the shadow flag asks.

- **A name survives only on "agrees".** Anything else becomes `□`. The check never swaps a character for its partner, because a second source of names would need its own proof.
- **Other characters are not checked.**
- **A name the check removes does not count as used.** If a `:` is blanked in one row, a `:` in a later row can still be named.

`nameSymbolRows` in `src/lib/sheet-reader-plan.ts` runs the ADR 0097 rule and then this check. It runs only when `fh-test-reader-shadow` is set. **Visitors do not get it.**

### Part B was not done

Symbol rows would have been switched on for visitors only if every set had 0 wrong cells. The fresh test set had one, so they stay in shadow.

## Measurements on the six sheets already seen

| Sheet | `:` | `;` | `.` | `,` | `'` | `"` | `!` | `\|` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `symbols-hand-segoeprint` | 1.05 | 2.14 | 1.00 | 1.18 | 1 | 2 | 2 | 1 |
| `symbols-mono-consolas` | 1.00 | 2.04 | 1.04 | 1.32 | 1 | 2 | 2 | 1 |
| `symbols-serif-georgia` | 1.00 | 1.83 | 1.00 | 1.83 | 1 | 2 | 2 | 1 |
| `symbols-test-light-segoe` | 1.00 | 3.10 | 1.00 | 1.94 | 1 | 2 | 2 | 1 |
| `symbols-test-rounded-comic` | 1.06 | 1.36 | 0.75 | 1.33 | 1 | 2 | 2 | 1 |
| `symbols-test-serif-italic-times` | 1.00 | 2.00 | 1.00 | 1.53 | 1 | 2 | 2 | 1 |

## Results

Right/blank/wrong symbol cells. Without either rule every cell is blank.

| Set | ADR 0097 rule alone | With the shape check |
|---|---:|---:|
| Tuning, 3 sheets | 72/18/0 | 72/18/0 |
| Regression, 3 sheets | 68/21/1 | 68/22/0 |
| Fresh test, 3 sheets | 53/36/1 | 51/38/**1** |

**Cutoffs.** The starting cutoffs gave 0 wrong on the tuning set and removed no right name, so none was changed.

**Regression set.** The one wrong cell, `symbols-test-rounded-comic` row 6 column 5, measured 1.36 and is now blank.

### Fresh test set

Three faces no other `symbols-*` sheet uses, with each look-alike pair split across the two rows. The sheets, their truth and their baseline were committed in `1556613` (2026-12-20T14:05:22-05:00) and the rule in `2bb3f42` (14:07:51). They were scored once, in a single run over every sheet from 14:07:51 to 14:15:41. Nothing was changed afterwards.

| Sheet | Rule alone | With the shape check |
|---|---:|---:|
| `symbols-fresh-condensed-impact` | 25/5/0 | 24/6/0 |
| `symbols-fresh-marker-inkfree` | 0/30/0 | 0/30/0 |
| `symbols-fresh-narrow-arial` | 28/1/1 | 27/2/1 |

**Every wrong cell:**

- `corpus/symbols-fresh-narrow-arial` row 6, column 15: expected `\`, given `|`. Row score `0.854`. One stacked blob, one side by side, 34 wide and 111 tall. The real `|` is in the next row, where the name was then blocked as already used.

**Right names the check removed:**

- `corpus/symbols-fresh-condensed-impact` row 6, column 3: `"` measured as 1 blob side by side.
- `corpus/symbols-fresh-narrow-arial` row 6, column 6: `.` measured 1.24, past the `,` cutoff of 1.15, because the face's dot is taller than it is wide.

Both rows of `symbols-fresh-marker-inkfree` scored just under `SYMBOL_ROW_MIN_SCORE` (`0.747` and `0.740`), so neither was named.

### The gate

| Condition | Met |
|---|---|
| Tuning set: 0 wrong | Yes |
| Regression set: 0 wrong | Yes |
| Fresh test set: 0 wrong | **No, 1 wrong** |
| No committed symbol cell that was right before is wrong now | Yes |

## Consequences

- The check does what it was built for: it removed the known wrong name and no right name on the tuning or regression sets.
- **Counting blobs separates `|` from `!` but not from `\`.** A backslash is one stacked blob, so it passes as a `|`. The check covers mix-ups inside the four pairs only.
- **The `.` and `,` cutoffs do not hold for narrow faces.** Here that cost a right name. On such a face a `.` misread as `,` would also pass.
- The fresh set has now been seen. Any change to the rule must be judged on new sheets.

## Evidence

- `test/symbol-shape.test.ts` covers each pair on both sides of its cutoffs, the dead zones, wrong blob counts, and the failing cell from ADR 0097.
- `npm run score:charset:reader` reports the fresh set under SYMBOLS and lists every name the check removed. `--symbols-fresh` runs that set alone.
