# ADR 0095 — Allow single-sheet mono builds with blank cells left out, and track reader/blank counters

**Status:** Accepted
**Date:** 2026-12-16
**Builds on:** [ADR 0088](0088-session-analytics-gaps.md), [ADR 0089](0089-charset-guess-never-repeats.md), [ADR 0092](0092-switch-sheet-reader-on.md)

## Context

When the maker cannot name every character on an uploaded sheet, it places the unassigned marker `□` (U+25A1) in those spots (ADR 0089, ADR 0092) and previously refused to build at all until the visitor typed every blank. Visitors uploading sheets that already had a full named alphabet plus unnamed symbol or accent rows (e.g., 62 named characters and 54 blanks) got no preview and no font.

At the same time, the admin analytics dashboard had no visibility into how often the in-browser sheet reader ran, how often its output was applied, how often uploads held on blanks, or how often visitors built with blanks left out.

## Decision

### Part A — Build single-sheet mono fonts with `□` cells left out

1. **Skip `□` cells during mono tracing (`src/lib/maker.ts`):**
   - In `rowToGlyphs`, when `characters[i] === UNASSIGNED_CHAR`, skip tracing that cell while preserving the row's `expected` cell count and `cells[i] = null` slot alignment. No contour is traced for `□` and no glyph is assigned at U+25A1.
2. **Eligibility rule (`blankBuildPlan` in `src/lib/maker-checks.ts`):**
   - `BLANK_BUILD_MIN_NAMED = 26`.
   - `blankBuildPlan(lines, detectedRows?)` returns `{ allowed, named, blank }`.
   - `allowed` is `true` only when all three hold:
     1. `blank >= 1`
     2. `named >= BLANK_BUILD_MIN_NAMED` (26)
     3. `mappingProblems(lines, detectedRows)` returns exactly one problem, and it is `BLANK_CHAR_PROBLEM` (`"Replace each □ with the character shown in that cell."`). Repeats, spaces, non-BMP characters, and detected row-count mismatches still block.
3. **Scope and maker UX (`src/components/Maker.tsx`):**
   - **Mono single-sheet builds where the sheet reader's result was used only.** A per-sheet flag (`sheetUsedReader`) is set from `readerUsed` in `onFile` and cleared whenever a new sheet is loaded. Both automatic upload builds and the enabled `build without the blank characters` button require `blankBuildPlan(...).allowed && sheetUsedReader`. Position guesses (including short-row guesses), color builds, the accents supplement slot, and natural-variation slots keep today's behavior where any `□` holds the build, disables the `build with this mapping` button, and fires `blank_hold`. Publishing remains blocked while `mappingErrors.length > 0`.
   - **At upload (`onFile`):** If `blankBuildPlan` allows it, proceed with the build instead of holding.
   - **Action button:** When `blankBuildPlan` allows it, the button is enabled and reads `build without the blank characters`.
   - **Alert preserved:** The `"Replace each □ with the character shown in that cell."` `role="alert"` remains visible under `#maker-charset`.
   - **Result notice:** After a build that left blanks out, display beside the result:
     `Built with ${named} characters. ${blank} character${blank === 1 ? ' is' : 's are'} not named yet and ${blank === 1 ? 'was' : 'were'} left out. Replace each □ in the list and build again to add them.`

### Part B — Four privacy-preserving counters (migration `0014`)

1. **Four new events** (no `meta`, no failure detail, no sheet size, no characters, no cell counts, no PII):

   | Event | Fired when |
   |---|---|
   | `reader_run` | The in-browser sheet reader was started for an untrusted mono upload. |
   | `reader_applied` | The sheet reader's result was applied to the character list. |
   | `blank_hold` | An upload ended held with the `"Replace each □"` alert visible and no build. |
   | `blank_build` | A mono build finished with blank cells left out. |

2. **Schema (`migrations/0014_reader_and_blank_counters.sql`):**
   - Add-only `ALTER TABLE analytics_sessions ADD COLUMN ... INTEGER NOT NULL DEFAULT 0` for `reader_run_count`, `reader_applied_count`, `blank_hold_count`, and `blank_build_count`.
   - In `recordSessionEvent` (`src/lib/analytics-session.ts`), the four new events upsert their own columns separately so existing events keep the original 16-column statement and continue working cleanly even before migration `0014` is applied.
   - Daily totals are recorded in `funnel` (which has no `CHECK` constraint on `event`; validation is enforced by the Zod enum in `trackFunnel`).
3. **Admin analytics (`src/lib/analytics.ts`, `src/components/AdminAnalytics.astro`):**
   - Sessions table adds four columns after `Failed builds`: `Reader ran`, `Reader used`, `Held on blanks`, `Built with blanks`.
   - Sessions summary adds: sessions where the reader ran (`withReaderRun`), sessions held on blanks with no build afterward (`heldOnBlanksNoBuild`), and sessions that built with blanks (`withBlankBuild`).
   - All existing metric calculations and event totals are unchanged.

## Consequences

- Visitors uploading partially named mono sheets (such as accented sheets where the reader named the 62 base letters/digits and left 54 accented cells blank) immediately receive a working font with no glyph at U+25A1, while keeping clear guidance to fill in the remaining blanks and rebuild.
- **Deploy order:** Migration `0014_reader_and_blank_counters.sql` must be applied to production D1 before deploying this change. Because it only adds `DEFAULT 0` columns, applying it before deploy is safe for the code currently on `master`.
- Character naming is unchanged; `npm run score:charset -- --check` passes with zero sheet differences.

## Evidence

- `test/blank-build.test.ts`: 7 passed (`blankBuildPlan` cases + mono `traceSheet`/`buildFontForStyle` producing no glyph at U+25A1 and one fewer glyph than the fully named sheet).
- `e2e/blank-build.spec.ts`: 4 passed (`accents-serif-georgia` auto-builds with 54 blanks left out and no U+25A1; replacing all `□` and rebuilding adds `Á`; accents-only sheet check; color build with `□` remains blocked).
- `npm run score:charset -- --check`: passed (`exit 0`, zero regressions across all baseline sheets).
- `test/analytics.test.ts`: 34 passed (all existing analytics tests unedited, plus new daily funnel, session counter, and session summary tests).
- `e2e/funnel.spec.ts`: 6 passed (including uploading `corpus/accents-serif-georgia.png` and verifying `reader_run_count = 1`, `reader_applied_count = 1`, `blank_hold_count = 0`, `blank_build_count = 1` in local D1).
- `npm test`, `npm run check` (`0 errors`, `0 warnings`), and `npm run build` all pass; `src/middleware.ts` is unchanged.
