# ADR 0108 — Space leaning and script alphabets by standing the letters up first

**Status:** Accepted
**Date:** 2026-12-22
**Builds on:** [ADR 0009](0009-self-classifying-trim-rules.md), [ADR 0010](0010-kerning-via-gpos-pairpos.md), [ADR 0055](0055-upright-spacing-and-alphabet-audit.md)

## Context

In fonts made from italic and script sheets, capitals and digits lay on top of each other: `END` and `TH` ran together, and `1234` was a tangle. Upright sheets did not have this.

The cause is in `trimGlyphOverhangs`. It decides what is body and what is a loose tail by counting ink in upright columns. A leaning stroke crosses many columns and fills none of them, so its ends look like tails. They are trimmed off the letter's width, and the next letter is drawn over them. `analyzeAutoKern` then sees the overlap as intended and leaves it.

## Decision

`src/lib/lean-spacing.ts` places the letters of a leaning alphabet. It works on the traced outlines and returns positions, widths and pair adjustments. No letter changes shape.

1. **Find the lean.** The angle that packs the straight letters (`H I l h n u d b m i`) into the fewest columns.
2. **Measure each letter stood upright.** Its optical edge is its outermost ink, pulled in by the average depth of the hollows beside it.
3. **Keep a floor.** The closest ink of any pair, on the drawing as it leans, stays at least 0.35 of the wanted gap apart.
4. **Two small letters** use the closer of that and a body to body distance, so joining tails can touch or cross while the bodies stay apart. This is what lets a script with joining strokes still join.
5. **Split the result.** Letter widths carry as much as they can, and pair adjustments carry the rest. Adjustments under 8 units are left out.

An accented letter takes the edges and body of its plain letter, and the floor is checked on its own ink. A symbol is measured over the rows its own ink covers. The body rule is only for a to z.

**Constants.** Units are 1000 per em. All but two are the values of the reference this was built from.

| Constant | Value | Meaning |
|---|---|---|
| Gap | 25 | units of wanted gap for each 1 percent of spacing |
| Clip | 100 | deepest a hollow may count |
| Floor | 0.35 | closest ink, as a share of the wanted gap |
| Body extent | 0.45 | a body column is at least this share of the x-height tall |
| Body gap | the larger of 0.8 x-height and 1.35 gaps | body to body distance |
| Row reach | 6 rows of 4 units | rows this far apart are compared for the floor |
| Smallest adjustment | 8 | anything smaller is left out |
| Most adjustments | 28,000 | the engine addresses its pair table in 16 bits; past this the smallest are dropped |

**Body gap was 0.42 of the x-height in the reference.** At that value the arm of an `r` lay over the next letter, because the arm is too thin to count as body. Six corpus sheets failed the structural fusion check, whose limit is 70: `script-segoe` 147, `symbols-fresh2-script-segoe` 148, `split-fresh-script-magneto` 175, `overlap-italic-parens` 103, `symbols-fresh3-hand-lucida` 93 and `chancery-sheet` 77. The value was changed once, to 0.8, looking only at `chancery-sheet`, `elegant-script`, `black-script`, `split-fresh-script-magneto` and `symbols-test-serif-italic-times`. Magneto now measures 51 and the other five 0.

**Most adjustments is not from the reference.** An alphabet of about 190 characters, such as one with an accents sheet, reaches it. On the one tried, the smallest adjustment kept was 9 units, so nothing it dropped was larger than that.

**In the build.**

- The engine takes the finished pair adjustments as `pairAdjustments`, beside `connectKern`, and does not run `analyzeAutoKern`.
- The word space is the engine's normal 0.28 em, not the 0.38 em script fonts had.
- The spacing warning judges a letter in the upright position it was measured in. The check is not loosened for any other build.
- The spacing slider still works. Auto uses the percentage auto picks, and 1 to 12 uses that number.

## What is out of scope, and why

| Build | Why it is left as it was |
|---|---|
| Sheets classed `script: false` | Their columns are upright, so the old measure is right for them |
| Connected cursive | It has its own joining code |
| Natural variation, color | Different builders, and not where the fault is |
| Flourish overhang off | Nothing is trimmed, so nothing collides |
| An alphabet with no `H` or no `x` | There is no letter height to measure from |

How a sheet is classed did not change. With the slider set by hand, `trimGlyphOverhangs` already classed three more sheets as script than it does on auto: `ornate-serif-sheet`, `graffiti-variation-3` and `corpus/symbols-fresh3-script-corsiva`. Those three use the new spacing only when the slider is set by hand.

## Results

Counts of overlapping pairs in the built fonts. "Without" is for programs that ignore pair adjustments.

Before → after, on every committed sheet in scope. The four `lean-fresh` sheets were committed before the method and scored once, after the last constant was fixed.

| Sheet | Capitals and digits, of 17 | Without adjustments | Small letters over 40 units deep, of 28 | Without adjustments |
|---|---|---|---|---|
| `lean-fresh-italic-constantia` | 6 → 0 | 6 → 2 | 1 → 0 | 1 → 0 |
| `lean-fresh-italic-palatino` | 8 → 0 | 8 → 2 | 0 → 0 | 0 → 0 |
| `lean-fresh-script-freestyle` | 5 → 0 | 5 → 3 | 5 → 0 | 5 → 0 |
| `lean-fresh-script-french` | 8 → 0 | 8 → 1 | 16 → 0 | 16 → 0 |
| `accents-hand-segoeprint` | 10 → 0 | 10 → 2 | 4 → 0 | 4 → 0 |
| `accents-test-serif-italic-times-x` | 10 → 0 | 10 → 3 | 4 → 0 | 4 → 0 |
| `accents-test-serif-italic-times-y` | 6 → 0 | 5 → 2 | 6 → 0 | 6 → 0 |
| `black-script` | 12 → 0 | 12 → 4 | 24 → 20 | 24 → 21 |
| `chancery-sheet` | 8 → 0 | 8 → 4 | 4 → 0 | 4 → 0 |
| `connected-cursive` | 9 → 0 | 9 → 5 | 21 → 0 | 21 → 0 |
| `connected-cursive-2` | 8 → 0 | 8 → 2 | 19 → 27 | 19 → 27 |
| `connected-cursive-3` | 9 → 0 | 9 → 6 | 23 → 15 | 23 → 16 |
| `connected-cursive-4` | 9 → 0 | 9 → 4 | 24 → 16 | 24 → 17 |
| `connected-cursive-5` | 10 → 0 | 10 → 5 | 14 → 0 | 14 → 0 |
| `connected-cursive-6` | 9 → 0 | 9 → 3 | 13 → 0 | 13 → 0 |
| `connected-cursive-7` | 11 → 0 | 11 → 6 | 14 → 0 | 14 → 1 |
| `connected-cursive-flashy` | 10 → 0 | 10 → 5 | 26 → 22 | 26 → 22 |
| `connected-cursive-handmade` | 8 → 0 | 8 → 2 | 20 → 2 | 20 → 5 |
| `connected-cursive-light` | 9 → 0 | 9 → 2 | 21 → 0 | 21 → 3 |
| `connected-cursive-nano` | 14 → 0 | 14 → 6 | 25 → 13 | 25 → 14 |
| `connected-cursive-nano-v2` | 14 → 0 | 14 → 8 | 24 → 10 | 24 → 11 |
| `connected-cursive-nano-v3` | 14 → 0 | 14 → 6 | 24 → 12 | 24 → 13 |
| `connected-cursive-signature` | 8 → 0 | 8 → 3 | 20 → 21 | 20 → 21 |
| `elegant-calligraphy-sheet` | 14 → 0 | 14 → 3 | 15 → 2 | 15 → 2 |
| `elegant-script` | 10 → 0 | 10 → 3 | 27 → 23 | 27 → 23 |
| `hand-segoeprint` | 10 → 0 | 10 → 2 | 4 → 0 | 4 → 0 |
| `natural-variation-1` | 11 → 0 | 11 → 4 | 19 → 0 | 19 → 0 |
| `natural-variation-2` | 11 → 0 | 11 → 5 | 19 → 4 | 19 → 4 |
| `natural-variation-3` | 9 → 0 | 9 → 2 | 9 → 0 | 9 → 0 |
| `overlap-italic-parens` | 8 → 0 | 8 → 1 | 0 → 0 | 0 → 0 |
| `script-segoe` | 11 → 0 | 11 → 2 | 14 → 0 | 14 → 0 |
| `serif-italic-times` | 10 → 0 | 10 → 3 | 4 → 0 | 4 → 0 |
| `smooth-script-sheet` | 12 → 0 | 12 → 6 | 12 → 0 | 12 → 3 |
| `split-fresh-script-magneto` | 15 → 0 | 15 → 7 | 12 → 3 | 12 → 3 |
| `symbols-fresh2-script-segoe` | 11 → 0 | 11 → 2 | 14 → 0 | 14 → 0 |
| `symbols-fresh3-hand-lucida` | 10 → 0 | 10 → 3 | 23 → 0 | 23 → 1 |
| `symbols-hand-segoeprint` | 10 → 0 | 10 → 2 | 4 → 0 | 4 → 0 |
| `symbols-test-serif-italic-times` | 10 → 0 | 10 → 2 | 4 → 0 | 4 → 0 |
| `titled-script` | 11 → 0 | 11 → 2 | 14 → 0 | 14 → 0 |

Everything out of scope is identical, glyph for glyph and table for table:

| Build | Sheets | Glyphs | Differences |
|---|---|---|---|
| Default, sheets classed `script: false` | 58 | 4,542 | 0 |
| Flourish overhang off, every sheet | 97 | 7,841 | 0 |
| Italic switch on, `script: false` | 58 | 4,542 | 0 |
| Connected cursive | 17 | 1,672 | 0 |
| Color | 10 | 772 | 0 |
| Natural variation | 1 | 278 | 0 |

Three accent sheets are not in these counts, because the maker holds them for a check of their rows before it builds.

| Sheet | OTF before → after | Build time before → after |
|---|---|---|
| `chancery-sheet` | 27,548 → 53,960 | 10.8 s → 10.7 s |
| `elegant-script` | 26,820 → 43,760 | 8.8 s → 8.7 s |
| `black-script` | 38,144 → 55,856 | 10.4 s → 10.0 s |
| `split-fresh-script-magneto` | 28,284 → 41,036 | 8.2 s → 8.1 s |
| `symbols-test-serif-italic-times` | 37,964 → 62,824 | 10.9 s → 10.8 s |

`split-fresh-script-magneto` now passes the crosser check (285 before, 82 now, limit 260), so its entry in `KNOWN_TYPOGRAPHY_FAILURES` is gone.

## What is not solved

- **Word gaps on joined scripts are tighter than before.** Where letters end in a long joining stroke, that stroke reaches into the word space, now 0.28 em instead of 0.38. It shows most on `black-script`, `elegant-script`, `connected-cursive-flashy` and `connected-cursive-signature`, when they are built with connected cursive off.
- **Small letters on joined scripts still cross.** They are meant to. On `connected-cursive-2` and `connected-cursive-signature` more pairs cross by over 40 units than before.
- **The spacing warning can still show** for a few letters with long tails, such as `f` and `j`. It names far fewer than before: 4 on `chancery-sheet`, down from 31.
- **Programs that ignore pair adjustments** still show some capital or digit pairs overlapping, as the table shows.
- **Not opened in other programs.** The fonts were checked in Chromium and by measuring them, not in Word, Illustrator or on a phone.
- **Files are larger**, because these fonts now carry a few thousand pair adjustments.
