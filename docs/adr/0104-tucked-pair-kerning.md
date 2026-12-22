# ADR 0104 — Why `T` and `r` overlap in Lucida Console, and why it is not fixed yet

**Status:** Accepted as a finding. No product change: the known failure entry for `symbols-fresh3-mono-lucida` stays.
**Date:** 2026-12-21
**Builds on:** [ADR 0101](0101-symbol-rows-for-visitors.md)

## Context

`symbols-fresh3-mono-lucida` fails the cap over-kern weld gate in `npm run test:corpus`: 145 on `Tr`, against a limit of 60. It is in `KNOWN_TYPOGRAPHY_FAILURES`. This work looked for the cause and tried a fix.

## The cause

| | `T` | `r` |
|---|---:|---:|
| Advance width | 675 | 491 |
| Left bearing | 40 | 40 |
| Right bearing | 40 | 40.5 |
| Ink edge that matters | underside of the arm at 553.2 | top at 552.0 |

Kerning value for `Tr`: -236. The bearings are normal. The overlap comes from the automatic kerning step, `analyzeAutoKern` in `public/assets/vendor/font-engine-autokern.js`.

That step has a collision guard, but it compares only heights where both letters have ink. The `r` stops 1.2 units below the arm of the `T`, so they share no height with the arm. The guard sees only the stem, far away, and lets the `r` slide under the arm. The closest ink ends up 6.7 units apart, where a normal pair on this sheet has about 80.

**Why similar sheets do not show it**

- `symbols-mono-consolas`: `Tr` is kerned -152 and clears the arm by 28.8 units. It is a clean tuck.
- `symbols-fresh2-mono-courier`: the serifs hanging from the arm of the `T` share heights with the `r`, so the guard sees them and limits the kerning to -31.

**The weld number on every sheet, unchanged code.** The gate applies to upright, unconnected faces. Every upright sheet but this one is at 0.

| Sheet | Class | Weld number | Pair |
|---|---|---:|---|
| `accents-hand-segoeprint` | script | 162 | `Tr` |
| `accents-mono-consolas` | upright | 0 | none |
| `accents-script-gabriola` | upright | 0 | none |
| `accents-serif-georgia` | upright | 0 | none |
| `accents-test-light-segoe-x` | upright | 0 | none |
| `accents-test-light-segoe-y` | upright | 0 | none |
| `accents-test-rounded-comic-x` | upright | 0 | none |
| `accents-test-rounded-comic-y` | upright | 0 | none |
| `accents-test-serif-italic-times-x` | script | 224 | `Pu` |
| `accents-test-serif-italic-times-y` | script | 119 | `Wo` |
| `blackletter-oldenglish` | upright | 0 | none |
| `condensed-impact` | upright | 0 | none |
| `connected-cursive` | connect | 46 | `Pr` |
| `connected-cursive-2` | connect | 30 | `Vo` |
| `connected-cursive-3` | connect | 120 | `Ke` |
| `connected-cursive-4` | connect | 23 | `Tr` |
| `connected-cursive-5` | connect | 51 | `Pr` |
| `connected-cursive-6` | connect | 96 | `Fs` |
| `connected-cursive-7` | connect | 128 | `Fu` |
| `connected-cursive-flashy` | connect | 24 | `Wa` |
| `connected-cursive-handmade` | connect | 36 | `Re` |
| `connected-cursive-light` | connect | 30 | `Ye` |
| `connected-cursive-nano` | connect | 55 | `Pr` |
| `connected-cursive-nano-v2` | connect | 47 | `Pr` |
| `connected-cursive-nano-v3` | connect | 36 | `Po` |
| `connected-cursive-signature` | connect | 28 | `Ro` |
| `connected-cursive-smooth` | connect | 50 | `Yu` |
| `field-chancery` | script | 101 | `Ra` |
| `geometric-launch` | upright | 0 | none |
| `hand-segoeprint` | script | 163 | `Tr` |
| `light-segoe` | upright | 0 | none |
| `logo-title-condensed-impact` | upright | 0 | none |
| `logo-title-serif-georgia` | upright | 0 | none |
| `marker-inkfree` | upright | 0 | none |
| `mono-consolas` | upright | 0 | none |
| `narrow-arial` | upright | 0 | none |
| `natural-variation-1` | script | 154 | `Yu` |
| `natural-variation-2` | script | 143 | `Ya` |
| `natural-variation-3` | script | 127 | `Yo` |
| `rounded-comic` | upright | 0 | none |
| `script-brush` | upright | 0 | none |
| `script-corsiva` | upright | 0 | none |
| `script-gabriola` | upright | 0 | none |
| `script-segoe` | script | 159 | `Ti` |
| `serif-georgia` | upright | 0 | none |
| `serif-italic-times` | script | 224 | `Pu` |
| `symbols-fresh-condensed-impact` | upright | 0 | none |
| `symbols-fresh-marker-inkfree` | upright | 0 | none |
| `symbols-fresh-narrow-arial` | upright | 0 | none |
| `symbols-fresh2-mono-courier` | upright | 0 | none |
| `symbols-fresh2-sans-verdana` | upright | 0 | none |
| `symbols-fresh2-script-segoe` | script | 159 | `Ti` |
| `symbols-fresh2-serif-cambria` | upright | 0 | none |
| `symbols-fresh3-geometric-centurygothic` | upright | 0 | none |
| `symbols-fresh3-gothic-franklin` | upright | 0 | none |
| `symbols-fresh3-hand-lucida` | script | 116 | `Yu` |
| `symbols-fresh3-mono-lucida` | upright | 145 | `Tr` |
| `symbols-fresh3-sans-arial` | upright | 0 | none |
| `symbols-fresh3-sans-calibri` | upright | 0 | none |
| `symbols-fresh3-sans-tahoma` | upright | 0 | none |
| `symbols-fresh3-sans-trebuchet` | upright | 0 | none |
| `symbols-fresh3-script-corsiva` | upright | 0 | none |
| `symbols-fresh3-serif-palatino` | upright | 0 | none |
| `symbols-hand-segoeprint` | script | 162 | `Tr` |
| `symbols-mono-consolas` | upright | 0 | none |
| `symbols-serif-georgia` | upright | 0 | none |
| `symbols-test-light-segoe` | upright | 0 | none |
| `symbols-test-rounded-comic` | upright | 0 | none |
| `symbols-test-serif-italic-times` | script | 224 | `Pu` |
| `titled-georgia` | upright | 0 | none |
| `titled-script` | script | 159 | `Ti` |

## What was tried

A second check in the kerning step: when a pull would slide a letter more than 10 units under the other's arm and leave less than 10 units of air, the pull stops where a pair at shared heights would.

| Check | Result |
|---|---|
| Weld number for `symbols-fresh3-mono-lucida` | 145 before, 0 after |
| Outlines and advance widths, 55 unconnected fonts, 4,304 glyphs | 0 differences |
| Kerning pairs changed | 114, in 29 fonts |
| Air in those pairs | 0.1 to 9.1 units before, 11.6 to 136 after, none closer |
| `npm run test:corpus` | passed, no limit changed |
| `npm run test:e2e` | **1 failed** |

The failing test is `e2e/baseline.spec.ts`, "auto-levels the uneven serif sheet in the exported font":

```
Error: Fw excessive gap
Expected: < 184.37356371329076
Received:   202.17936593653565
```

On that sheet `Fw` is kerned -127 today and sits 6.3 units from the arm of the `F`. The check took the kerning to 0, which leaves more space than the test allows. Lucida Console's `Tr` sits 6.7 units away. The two cases are the same shape at the same distance, so no clearance number fixes one and leaves the other alone.

The rules for this work say to stop when an existing test fails, and not to make a fix whose effect on another sheet cannot be shown to be correct. The change was not kept. Color fonts were not compared, because the fix stopped first.

## Options for the owner

1. **Hold the letter back less.** Stop the pull with a smaller sideways gap than a normal pair, so `Fw` keeps part of its kerning. `Fw` needs about 18 units of kerning to meet its test. This looks the most likely to pass both tests. It has not been tried.
2. **Change the `Fw` limit** in `e2e/baseline.spec.ts` for tucked pairs, and keep the check as tried.
3. **Leave it.** Lucida Console keeps a tight `Tr`, and the known failure entry keeps it visible.

## Consequences

- No font changes for anyone.
- `KNOWN_TYPOGRAPHY_FAILURES` still has its one entry, and `test:corpus` still fails if that sheet ever starts passing, so the entry cannot go stale.
