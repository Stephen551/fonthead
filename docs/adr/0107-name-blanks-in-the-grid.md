# ADR 0107 — Name the blanks by typing under each picture

**Status:** Accepted
**Date:** 2026-12-22
**Builds on:** [ADR 0095](0095-build-with-blanks-and-counters.md), [ADR 0106](0106-one-mark-band-limit.md)

## Context

Accented letters and some symbols are left blank on purpose, shown as `□` in the list. Until now a visitor could name one only by finding its place in a line of text. The letter review grid showed the drawing, but its label could not be edited.

The grid was also wrong on sheets with accents. It drew one row for every band of ink. A strip of accent marks above a row of letters is often a band of its own, so the grid showed the strip as a row and every row after it was one line off from the list. The row count check and the font build do not have this problem: they join such strips to their letters with `mergeAccentBands`.

This changes the interface only. How a sheet is read, how characters are named, how cells are cut and how the font is built are unchanged.

## Decision

**Pairing.** `pairRowsWithLines` in `src/lib/row-pairing.ts` gives the picture row for each line.

- It joins bands with `mergeAccentBands`, the rule the row count check and the font build use. A joined row runs from its first band to its last and takes the cells of its tallest band.
- Pictures in a joined row may reach 0.15 of the letter height past each side of the cell, never past the middle of the gap to the next one, so a wide accent is not cut off.
- Where a row has a different number of drawings and characters, the grid shows pictures only and says so. It does not guess which character belongs to which drawing.
- `mergeAccentBands` joins a strip only when the line is all blank or holds a letter with a mark above it. Typing `Ç` first in a blank row therefore stops the rows pairing until the next such letter. The grid keeps the last pairing the sheet had, as long as the number of lines is the same. The owner chose this. The joining rule is unchanged, so the row count alert can still show until such a letter is typed.

**What a box accepts.** One character, in NFC form.

- While the keyboard is still composing, one whole letter or digit is stored at once. Some Android keyboards do not finish a composition until the visitor moves on. A bare accent, or anything else, waits until the keyboard has finished.
- Because of that, a keyboard that builds an accented letter by starting from the plain letter (Vietnamese Telex, for example) stores the plain letter first. The accent buttons and pasting still work there.
- Refused: a space, an emoji, `□`, and an accent with no letter under it.
- A character already in the list is refused, with the row it is in.
- Pasting more than one character uses the first.
- Clearing a box puts `□` back. Typing moves to the next blank, and after the last one to the build button.
- Fonthead does not suggest what a blank might be. The accented letter buttons list every accented letter not used yet, whatever the drawing looks like.
- Typing never starts a build. The text list stays, and the two always show the same thing.

**Counting.** Two events, sent once for each uploaded sheet, when the first build after a blank was filled succeeds.

| Event | Detail |
|---|---|
| `blank_fill` | `all` or `some`: whether any blank is left |
| `blank_fill_kind` | `letter`, `digit`, `accent` or `symbol`, once for each kind filled |

- Filling a blank in the text list counts the same as in the grid. Accepting a layout Fonthead suggests does not count.
- The characters and how many were filled are never sent.
- `accent` means any Latin letter outside A to Z, so `ø` and `ß` are included.
- If the visitor changed the length of a line, places no longer line up. The kinds then come from the characters the list did not have before.
- Migration `0015` adds `blank_fill_count` to `analytics_sessions`. Only `blank_fill` adds to it. `blank_fill_kind` changes no session column.
- The admin page shows both. No existing number is worked out differently.

## Results

Rows were compared before and after on all 96 committed sheets. The list and the row count alert are the same on every one. On all 42 sheets that have a blank, every row with a blank now has as many drawings as characters.

| Sheet | Keys per row | Cells per row before | Cells per row after | Blank rows not matching |
|---|---|---|---|---|
| `corpus/accents-fresh-geometric-centurygothic-z` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 14 12 13 14 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-fresh-sans-arial-z` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 12 13 14 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-fresh-sans-calibri-z` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 14 12 13 14 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-fresh-sans-verdana-z` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 12 13 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-fresh-serif-cambria-z` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 14 12 13 14 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-fresh-serif-palatino-z` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 14 12 13 14 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-hand-segoeprint` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 12 13 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-mono-consolas` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 14 12 13 14 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-script-gabriola` | 13 13 13 13 10 14 13 14 13 | 13 12 13 13 10 14 13 14 13 | 13 12 13 13 10 14 13 14 13 | none (row 2, no blank, differs) |
| `corpus/accents-serif-georgia` | 13 13 13 13 10 14 13 14 13 | 13 13 13 13 10 14 13 14 14 12 13 | 13 13 13 13 10 14 13 14 13 | none |
| `corpus/accents-test-light-segoe-x` | 13 13 13 13 10 13 14 13 14 | 13 13 13 13 10 12 13 14 14 13 14 | 13 13 13 13 10 13 14 13 14 | none |
| `corpus/accents-test-rounded-comic-x` | 13 13 13 13 10 13 14 13 14 | 13 13 13 13 10 12 13 14 14 12 13 14 | 13 13 13 13 10 13 14 13 14 | none |
| `corpus/accents-test-serif-italic-times-x` | 13 13 13 13 10 13 14 13 14 | 13 13 13 13 10 12 13 14 14 12 13 14 | 13 13 13 13 10 13 14 13 14 | none |
| `corpus/overlap-italic-parens` | 13 13 13 13 10 9 7 | 13 13 13 13 10 9 7 | 13 13 13 13 10 9 7 | none |
| `corpus/split-fresh-heavy-cooper` | 13 13 13 13 10 9 8 | 13 13 13 13 10 9 8 | 13 13 13 13 10 9 8 | none |
| `corpus/split-fresh-inline-colonna` | 13 13 13 13 10 9 8 | 13 13 13 13 10 9 8 | 13 13 13 13 10 9 8 | none |
| `corpus/split-fresh-script-magneto` | 13 13 13 13 10 9 8 | 13 13 13 13 10 9 8 | 13 13 13 13 10 9 8 | none |
| `corpus/split-fresh-stencil` | 13 13 13 13 10 9 8 | 13 13 13 13 10 9 8 | 13 13 13 13 10 9 8 | none |
| `corpus/symbols-fresh-condensed-impact` | 13 13 13 13 10 15 15 | 13 13 13 13 10 15 15 | 13 13 13 13 10 15 15 | none |
| `corpus/symbols-fresh-marker-inkfree` | 13 13 13 13 10 15 15 | 13 13 13 13 10 15 15 | 13 13 13 13 10 15 15 | none |
| `corpus/symbols-fresh-narrow-arial` | 13 13 13 13 10 15 15 | 13 13 13 13 10 15 15 | 13 13 13 13 10 15 15 | none |
| `corpus/symbols-fresh2-mono-courier` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh2-sans-verdana` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh2-script-segoe` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh2-serif-cambria` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-geometric-centurygothic` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-gothic-franklin` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-hand-lucida` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-mono-lucida` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-sans-arial` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-sans-calibri` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-sans-tahoma` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-sans-trebuchet` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-script-corsiva` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-fresh3-serif-palatino` | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | 13 13 13 13 10 16 16 | none |
| `corpus/symbols-hand-segoeprint` | 13 13 13 13 10 14 16 | 13 13 13 13 10 14 16 | 13 13 13 13 10 14 16 | none |
| `corpus/symbols-serif-georgia` | 13 13 13 13 10 14 16 | 13 13 13 13 10 14 16 | 13 13 13 13 10 14 16 | none |
| `corpus/symbols-test-rounded-comic` | 13 13 13 13 10 12 18 | 13 13 13 13 10 12 18 | 13 13 13 13 10 12 18 | none |
| `corpus/symbols-test-serif-italic-times` | 13 13 13 13 10 12 18 | 13 13 13 13 10 12 18 | 13 13 13 13 10 12 18 | none |
| `extended-latin-sheet` | 13 13 13 13 17 17 17 17 | 13 17 17 17 17 17 17 17 | 13 17 17 17 17 17 17 17 | none (row 2, 3, 4, no blank, differs) |
| `ornamental-extended-latin-sheet` | 13 13 13 13 18 1 17 18 17 | 13 18 17 17 18 1 17 18 17 | 13 18 17 17 18 1 17 18 17 | none (row 2, 3, 4, no blank, differs) |
| `tight-extended-latin-sheet` | 26 26 17 18 17 18 17 | 18 17 17 18 17 18 17 | 18 17 17 18 17 18 17 | none (row 1, 2, no blank, differs) |
Four of these sheets have rows without a blank where the counts differ. Those rows show the "drawings and characters" line in place of labels.

On `accents-test-rounded-comic-x`, naming every blank from the grid alone and building gives an outline for 116 of 116 characters.

## What is not known

- The events say nothing about blanks nobody fills. A visitor who builds with blanks left alone, or leaves, sends no kind, so we cannot tell which kinds people skip. `blank_hold_count` and `blank_build_count` show only that blanks were there.
- `blank_fill` does not say whether the grid or the text list was used.
- No real phone was tried. Letters that stay in an open composition were tested in desktop Chromium only.
