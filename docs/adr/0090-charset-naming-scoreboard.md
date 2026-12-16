# ADR 0090 — Character naming scoreboard and no-regression baseline

**Status:** Accepted
**Date:** 2026-12-15

## Context

When a visitor uploads an alphabet sheet that did not come from a Fonthead prompt, the maker guesses which character sits in each cell (`guessCharsetFromRows`). Future improvements (such as skipping title rows or reading letters) will change that naming logic. Without an automated measurement harness, a change that fixes one uploaded sheet could silently regress character naming on sheets that already work today.

Unit tests cover synthetic cell counts, and `e2e-corpus/corpus.spec.ts` checks typographic metrics on built fonts, but neither measured end-to-end character naming accuracy across the fixture sheets in the real browser maker with preset arming cleared.

## Decision

1. **Rule: character naming never gets worse on a known sheet.**
   Any change to character naming may only merge when `npm run score:charset -- --check` passes against the saved baseline. A sheet got worse if its outcome rank number increased or its `wrong` cell count increased. Check mode also fails if the total `EXACT` sheet count drops or if a sheet recorded in the baseline is missing from the run.

2. **Four ranked outcomes.**
   Each sheet with a `.txt` truth file beside it is loaded on a fresh `/make` page in Chromium (`fh-maker-tour-seen='1'`, `fh-analytics-exclude='1'`, with `fh-gen-charset` and `fh-gen-charset-supplement` removed so preset arming never hands the maker the answer) and assigned one outcome by comparing `#maker-charset` against the truth's character rows (excluding `~` non-character title/caption rows):
   - **Rank 1 — `EXACT`:** same number of rows as the truth's character rows, and every row matches exactly.
   - **Rank 2 — `BLANKS`:** same number of rows, every row the same length as the truth, every non-`□` character matches the truth at its position, and at least one `□` is present.
   - **Rank 3 — `WRONG_FLAGGED`:** not rank 1 or 2, and a mapping `role="alert"` is visible under `#maker-charset`.
   - **Rank 4 — `WRONG_SILENT`:** not rank 1 or 2, and no mapping alert is visible under `#maker-charset`. Rank 4 is the worst outcome because the visitor gets a font with wrong keys and no warning.

   Cell counts (`correct`, `blank`, `wrong`) are recorded row by row and position by position when row counts match; when row counts differ, every truth cell is counted as `wrong` alongside both row counts.

3. **Truth files and private sheet isolation.**
   - Committed truth files are written only when a sheet's full character rows are already defined in code (`scripts/gen-corpus.mjs` or existing `e2e/` specs) — never transcribed by eye from images.
   - Visitor sheets and their `.txt` truth files live in `e2e/fixtures/private/` (gitignored except `.gitkeep`). Their results are written only to `e2e/fixtures/private/baseline.local.json` and never into committed files.
   - `npm run score:charset` is the only command that writes baseline files (`e2e-corpus/charset-baseline.json` and, when private sheets exist, `e2e/fixtures/private/baseline.local.json`). `--check` (and any direct Playwright invocation) runs read-only.

4. **Initial committed baseline (22 sheets, 2026-12-15).**
   - Outcomes: `EXACT=18`, `BLANKS=0`, `WRONG_FLAGGED=2`, `WRONG_SILENT=2`
   - Cells: `correct=1514`, `blank=55`, `wrong=227`
   - `EXACT` (18): all 14 `corpus/*` generator sheets (73/73 each), `elegant-calligraphy-sheet` and `graffiti-variation-1..3` (92/92 each).
   - `WRONG_FLAGGED` (2): `extended-latin-sheet` (8 vs 7 rows, 119 wrong, held with `□` alert) and `tight-extended-latin-sheet` (7/7 rows, 55 blank, 84 wrong, held with `□` alert).
   - `WRONG_SILENT` (2): `black-script` and `elegant-script` (6/6 rows, 62 correct, 12 wrong — row 6 uses the 12-mark script preset while the unarmed guess defaults to `PUNCT_BANK`).
   - Full run time: ~3.8 minutes (201–205s scoring time) serially in one Chromium worker.

## Consequences

- Maker behaviour, engine code, and existing tests are unchanged; this ADR introduces measurement only.
- The scoreboard is not wired into CI yet because a full run takes ~3.8 minutes; the owner can run it locally before merges or add it to a scheduled/manual workflow later.
- Any committed sheet without a code-defined charset stays unscored until the owner supplies its truth file, avoiding unverified baseline entries.

## Evidence

- `e2e-corpus/charset-score.spec.ts`, `e2e-corpus/charset-baseline.json`, `scripts/score-charset.mjs`, `package.json`, `.gitignore`, `README.md`
- 22 code-sourced truth files under `e2e/fixtures/` and `e2e/fixtures/corpus/`, plus `e2e/fixtures/private/.gitkeep`
- Verified repeatable across two consecutive `npm run score:charset` runs (`git diff e2e-corpus/charset-baseline.json` empty).
- Verified `npm run score:charset -- --check` exits 0 on an unchanged tree and exits 1 with `WORSE` and `REGRESSION` lines when a single character in `e2e/fixtures/corpus/mono-consolas.txt` is altered.
- Verified private-folder scoring (`e2e/fixtures/private/`) writes `baseline.local.json`, prints the private row, leaves `charset-baseline.json` unchanged, and leaves `git status` clean for `e2e/fixtures/private/`.
