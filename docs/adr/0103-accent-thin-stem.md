# ADR 0103 — A height check for thin stems in the accent pass, and why the pass stays off

**Status:** Accepted for the shadow code. The accent pass is not switched on: the fresh test set gave three wrong names.
**Date:** 2026-12-22
**Builds on:** [ADR 0093](0093-accent-reader-shadow-mode.md), [ADR 0094](0094-accent-backfill-and-case-decision.md), [ADR 0106](0106-one-mark-band-limit.md)

**Nothing a visitor sees or downloads changes under this ADR.**

## Context

The accent pass names an accented letter from its bare letter and the shape of its mark. ADR 0094 left two problems: `í` was named `ĺ` on both Times italic sheets, and the Comic Sans sheets had the wrong number of rows. ADR 0106 fixed the second.

## Decision: the thin stem rule

A single upright stroke reads much the same whether it is `l`, `i` or `I`. When the pass is about to form a character and the reading or the bare letter is one of `l i ı I j 1 | !`, the height of the stroke has to agree:

- The sheet's own named lowercase rows give a median height for x-height letters (`a c e m n o r s u v w x z`) and one for tall letters (`b d f h k l`).
- The tall median must be at least 1.2 times the x-height median (`STEM_MIN_HEIGHT_RATIO`). If it is not, or there are no such rows, the cell is blank.
- A stroke nearer the x-height median may only be `i`, and one nearer the tall median only `l`. Otherwise the cell is blank.

The rule only removes names. It is `stemConfirmed` in `src/lib/accent-reader-plan.ts`. The 1.2 was not adjusted.

**It always blanks `Í Ì Î Ï`.** The owner's rule compares against `i` and `l` only, and lists `I` among the letters that cannot be trusted, so a capital `I` is never confirmed.

## Results on sheets already seen (right / blank / wrong)

| Sheet | Set | Without the rule | With the rule |
|---|---|---:|---:|
| `accents-hand-segoeprint` | tuning | 19 / 35 / 0 | 19 / 35 / 0 |
| `accents-mono-consolas` | tuning | 39 / 15 / 0 | 35 / 19 / 0 |
| `accents-script-gabriola` | tuning | 28 / 26 / 0 | 28 / 26 / 0 |
| `accents-serif-georgia` | tuning | 23 / 31 / 0 | 19 / 35 / 0 |
| `accents-test-light-segoe-x` | regression | 43 / 11 / 0 | 43 / 11 / 0 |
| `accents-test-light-segoe-y` | regression | 19 / 35 / 0 | 19 / 35 / 0 |
| `accents-test-rounded-comic-x` | regression | 23 / 31 / 0 | 19 / 35 / 0 |
| `accents-test-rounded-comic-y` | regression | 23 / 31 / 0 | 19 / 35 / 0 |
| `accents-test-serif-italic-times-x` | regression | 22 / 31 / 1 | 19 / 35 / 0 |
| `accents-test-serif-italic-times-y` | regression | 22 / 31 / 1 | 19 / 35 / 0 |
| `extended-latin-sheet` | regression | 49 / 53 / 0 | 49 / 53 / 0 |
| `tight-extended-latin-sheet` | regression | 51 / 54 / 0 | 51 / 54 / 0 |

The rule removed both wrong names. It also blanked 22 capital `I` cells that were right, and no other right name.

## The fresh test set

Six sheets, `accents-fresh-<face>-z`, in faces no accent sheet had used. All six fonts have all 54 accented characters. They were committed in `b4c5ae7` at 08:53:06 on 2026-12-22 and scored once, ending at 08:54:15. The commit was `99dcdca` before the branch was rebased. No rule changed afterwards.

| Sheet | Right | Blank | Wrong |
|---|---:|---:|---:|
| `accents-fresh-sans-arial-z` | 37 | 16 | 1 |
| `accents-fresh-sans-calibri-z` | 20 | 34 | 0 |
| `accents-fresh-sans-verdana-z` | 16 | 38 | 0 |
| `accents-fresh-serif-cambria-z` | 31 | 23 | 0 |
| `accents-fresh-serif-palatino-z` | 20 | 34 | 0 |
| `accents-fresh-geometric-centurygothic-z` | 18 | 34 | 2 |
| **Total** | **142** | **179** | **3** |

**Every wrong name**

| Sheet | Row, column | Drawn | Named | Bare letter | Mark | Cause |
|---|---|---|---|---|---|---|
| `accents-fresh-geometric-centurygothic-z` | 6, 11 | `Ã` | `Ā` | `A` | macron | The face's tilde is nearly flat |
| `accents-fresh-geometric-centurygothic-z` | 8, 11 | `ã` | `ā` | `a` | macron | The same |
| `accents-fresh-sans-arial-z` | 8, 4 | `í` | `ć` | `c` | acute | The bare stem was read as `c`, score 0.667, so the stem rule never saw it |

## The gate

| Condition | Met |
|---|---|
| 1. Tuning set: 0 wrong names | Yes |
| 2. Regression set: 0 wrong names | Yes |
| 3. Fresh set: 0 wrong names | **No**, 3 |
| 4. Fresh set: at least 150 cells named | **No**, 145 |
| 5. Private sheets: 0 wrong names | Yes |
| 6. No committed cell that was right is now wrong | Yes, the pass is off |

## Consequences

- Accented rows stay blank for visitors.
- Two new causes need an answer before another try, and both need new fresh sheets: a flat tilde taken for a macron, and a thin stem misread as a letter that is not a stem.
- The six sheets have now been seen. They can join the regression set, not a later fresh set.
