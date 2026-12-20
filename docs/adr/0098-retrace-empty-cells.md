# ADR 0098 — Give a cell that traces empty a second and third try

**Status:** Accepted
**Date:** 2026-12-19

## Context

A sheet whose 94 characters were all named correctly built only about half of them. The maker listed the rest as "did not build" and told the visitor to check their rows, which were fine.

The mono path reads the same ink through two darkness cutoffs:

1. The whole sheet is turned black and white at `DEFAULT_TRACE.threshold` (128). Rows and cells come from that image.
2. With fine detail on, `rowToGlyphs` redraws each cell from the source image at `Math.max(40, opts.threshold - 24)`, which is 104 by default. Fine detail turns itself on when the median row height is under `AUTO_FINE_ROWH` (200).

The stricter second cutoff is deliberate. Enlarging a cell spreads a stroke's dark core outward, and the 24 pulls the edge back so hairlines are not fattened. But ink with a brightness from 104 up to 128 is a letter in step 1 and blank paper in step 2. The cell exists, the trace returns no paths, and the character is left out of the font.

`e2e/fixtures/faint-letters-115.png` shows it: 24 letters and digits in gray 115, everything else black. Before this change the maker listed exactly those 24 as not built.

## Decision

When, and only when, the first fine-detail trace of a cell leaves no outline, `rowToGlyphs` tries again:

1. **First try:** unchanged.
2. **Second try:** the same enlarged redraw, at `opts.threshold`, the cutoff that found the cell.
3. **Third try:** the ordinary trace from the black and white image the cell was found in, at its original size. That image is the one source that cannot disagree with detection.

Each try goes through the same two filters, `filterFilledGlyphPaths` and then `cullForeignTopTails`. If all three are empty, the character is left out as before.

### Why the first try is untouched

Every sheet that builds today depends on its exact output. Raising the cutoff for all cells would thicken every fine-detail font. Because the later tries run only for cells that were empty, a sheet with no empty cells cannot come out different.

### What is recorded

A glyph from a later try carries `traceTry: 2 | 3`. For mono builds, `window.__lastBuild.retraced` holds how many there were and `retracedBy` says which try drew each character. Both are for tests and are not shown to visitors.

### The message

The alert now reads: "These characters came out empty: {list}. They may be too faint on your sheet, or your list may have more characters than that row. Make them darker and upload again, or take them out of the list and build again."

The second cause is there because a list that is longer than its row leaves a place with nothing drawn in it, and darkening the sheet does not help with that.

## Results

| Sheet | Listed as empty before | Listed as empty after | Second try | Third try |
|---|---:|---:|---:|---:|
| `faint-letters-115` | 24 | 0 | 24 | 0 |
| `faint-letters-060` | 0 | 0 | 0 | 0 |
| `black-script` | 0 | 0 | 0 | 0 |

The two faint sheets were built with their correct character list supplied.

## Limits

- **Partly faint letters are not helped.** If the first try finds any outline that survives the filters, the cell is kept as it is, even if part of the letter was lost.
- **The third try has no sheet that needs it.** It is a safety net, and no test reaches it.
- **Ink too light to be detected at 128** is out of scope. No cell is found for it.
- **"Came out empty" is not always about faint ink.** Without a supplied list, the maker guesses 17 and 13 characters for the last two rows of both faint sheets, which hold 16 and 16. The sixth row is then cut into 17 places and the one for `*` falls on the blank paper between `&` and `*`. All three tries find nothing, correctly. The symbols after it are shifted by one place, and only `*` is reported. That is a naming problem and is not changed here.

## Verification

- `e2e/faint-letters.spec.ts` checks the rescued letters, that a black sheet never reaches the later tries, and the message.
- `e2e/graffiti-variation.spec.ts`, "an empty trace keeps its preview slot and character label", now has its fake tracer return nothing for three calls instead of one, so the first cell is empty on every try. Its expectations are unchanged.
- The 59 fonts the corpus test saves are the same with and without this change: 5,238 glyphs compared by name, width and outline.
- `scripts/gen-faint-letters.mjs` makes the two sheets. They have no truth file, so they are not on the naming scoreboard.
