# ADR 0091 — In-browser PP-OCRv5 sheet reader in shadow mode

**Status:** Accepted
**Date:** 2026-12-15

## Context

The maker guesses which character sits in each detected cell from row geometry alone (`guessCharsetFromRows`). On the character-naming scoreboard (ADR 0090), 18 of the 22 committed sheets score `EXACT`, while 4 do not (`black-script` and `elegant-script` score `WRONG_SILENT`; `extended-latin-sheet` and `tight-extended-latin-sheet` score `WRONG_FLAGGED`). Real visitor sheets with titles, captions, or extra diacritic rows also break pure shape guessing.

Before changing anything a visitor sees or downloads, we need real measurements of an in-browser text-recognition reader running inside the maker on every scoreboard sheet — both alone (`READER`) and gated behind a trust check on today's guess (`COMBINED`) — so the owner can decide from data whether and how to enable it while keeping the rule that character naming never gets worse on a known sheet (ADR 0090).

## Decision

1. **Fixed architecture decisions.**
   - **Runs wholly in the browser.** No sheet image, row crop, or read text leaves the visitor's browser.
   - **Model:** PaddlePaddle's `latin_PP-OCRv5_mobile_rec` (Apache License 2.0, https://www.apache.org/licenses/LICENSE-2.0) from `https://huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec` (commit `ab2cd5cc5fa6309be2e5acdfe66eca2c2c127d57`). Because PaddlePaddle publishes Paddle PIR weights (`inference.json` + `inference.pdiparams`), the ONNX model was converted locally with PaddlePaddle's official `paddle2onnx 2.1.0` (`paddlepaddle 3.1.0`, `onnx 1.17.0`, opset 14):
     - `public/reader/latin_PP-OCRv5_mobile_rec.onnx`: `8,044,305` bytes, SHA-256 `46449fd0606cd07d856744703211ea6826e4642d4c803d91167c53cde01d3b94`
     - `public/reader/latin_dict.txt` (836 lines extracted verbatim from upstream `config.json` `PostProcess.character_dict`): `2,616` bytes, SHA-256 `ccbcc45730b3fbbd9050c5bc74db6a99067141ef1035e3d14889a84a6b9b1aff`
   - **Runtime:** `onnxruntime-web` (`1.31.1`, `onnxruntime-web/wasm` entry), WebAssembly backend with `ort.env.wasm.numThreads = 1` (the site is not cross-origin isolated; no WebGPU).
   - **Self-hosted, zero CDN, no CSP changes.** `ort.env.wasm.wasmPaths = '/reader/'`. `astro.config.mjs` serves `ort-wasm-simd-threaded.wasm` and `ort-wasm-simd-threaded.mjs` from `node_modules/onnxruntime-web/dist/` in dev and copies them into `dist/reader/` at build time without committing `.wasm` files. `src/middleware.ts` is untouched.
   - **Lazy, shadow-only loading.** `Maker.tsx` only dynamically `import()`s `src/lib/sheet-reader.ts` and `src/lib/sheet-reader-plan.ts` when `localStorage.getItem('fh-test-reader-shadow') === '1'`. Normal visits download none of the reader chunks, WASM, or model, and see zero behaviour change.
   - **Known rows only; never free-read characters.** Any character row not matching a known layout row becomes `□` (`UNASSIGNED_CHAR`).

2. **Row grouping and classification rules (`src/lib/sheet-reader-plan.ts`).**
   All thresholds are fixed named constants verified across the scoreboard:
   - **`groupMarkBands(bands)`:** Joins a band with the band directly below it when `upperH <= lowerH * 0.55` (`MARK_BAND_MAX_HEIGHT_RATIO`) and `gap <= lowerH * 0.35` (`MARK_BAND_MAX_GAP_RATIO`), spanning `[upper.y0, lower.y1]` and keeping the lower band's cell count. Each band joins at most one other band.
   - **`classifyRows(rows)`:** Normalizes read text (NFC, removes whitespace, straightens curly quotes), processes top to bottom while tracking characters already placed in earlier `known` rows, and applies the first matching rule:
     1. **Known row:** Candidates built from source constants — 3 case-insensitive letter families (A–M, N–Z, A–Z) and 5 exact fixed rows (`SPLIT_ALPHABET_ROWS[4]`, `DEFAULT_CHAR_LINES[3]`, `MARK_PRESET_ROWS[5]`, `SYMBOL_PRESET_ROWS[5]`, `SYMBOL_PRESET_ROWS[6]`). Available only if none of its characters is already placed (letter families check upper/lower separately). Qualifies when edit-distance similarity `>= 0.75` (`KNOWN_ROW_MIN_SIMILARITY`) and `|len - cells| <= tolerance()` from `src/lib/charset-layouts.ts`. Picks highest similarity, breaking ties by `|candLen - textLen|` (unresolved ties fall through). For letter families with both forms available, picks uppercase when uppercase count `>=` lowercase count.
     2. **Words row:** At least `6` letters (`WORDS_MIN_LETTERS`) and at least `3` distinct letters (`WORDS_MIN_SEPARATED_REPEATS`) that each reappear later with a different letter in between (case-insensitive). Emits no charset line.
     3. **Unnamed row:** Emits `□` repeated `Math.max(cells, 1)` times.

3. **Trusted guess definition (`guessCharsetDetail` + `evaluateGuessTrust`).**
   `guessCharsetDetail(cellsPerRow)` in `src/lib/maker.ts` returns `{ lines, bankGuessed }`, where `bankGuessed` is true when the final `PUNCT_BANK` loop fills any row; `guessCharsetFromRows` returns `guessCharsetDetail(cellsPerRow).lines` unchanged. Today's guess is **trusted** when all three hold:
   - It contains no `□` (`!hasBlank`),
   - `bankGuessed === false`, and
   - `charsetFitsRows(lines, cellsPerRow) === true`.

   In shadow evaluation (`npm run score:charset:reader`), `COMBINED` uses today's guess when trusted and the reader's charset otherwise.

4. **Measured cost.**

   Files fetched by the browser when the reader runs (built `dist/`):

   | File | Raw (bytes) | Brotli q11 (bytes) |
   |---|---:|---:|
   | `dist/_astro/sheet-reader.*.js` | 78,158 | 23,159 |
   | `dist/_astro/sheet-reader-plan.*.js` | 3,021 | 1,336 |
   | `dist/reader/ort-wasm-simd-threaded.mjs` | 24,738 | 8,138 |
   | `dist/reader/ort-wasm-simd-threaded.wasm` | 14,848,852 | 2,449,236 |
   | `dist/reader/latin_PP-OCRv5_mobile_rec.onnx` | 8,044,305 | 7,226,185 |
   | `dist/reader/latin_dict.txt` | 2,616 | 1,034 |
   | **Total** | **23,001,690 (21.94 MiB)** | **9,709,088 (9.26 MiB)** |

   Timings (committed sheets, single-thread WASM):
   - Desktop (22 committed sheets): load median `308 ms` (slowest `349 ms`, `black-script`), read median `602 ms` (slowest `1,108 ms`, `graffiti-variation-3`).
   - 4× CPU throttle (`corpus/mono-consolas`): load `1,514 ms`, read `2,521 ms`.

5. **Shadow scoreboard results (22 committed sheets).**

   | Sheet | Trusted | TODAY (c/b/w) | READER (c/b/w) | COMBINED (c/b/w) |
   |---|---|---|---|---|
   | `black-script` | no | `WRONG_SILENT(62/0/12)` | `WRONG_FLAGGED(35/29/10)` | `WRONG_FLAGGED(35/29/10)` |
   | `corpus/blackletter-oldenglish` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/condensed-impact` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/hand-segoeprint` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/light-segoe` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/marker-inkfree` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/mono-consolas` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/narrow-arial` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/rounded-comic` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/script-brush` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/script-corsiva` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/script-gabriola` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/script-segoe` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/serif-georgia` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `corpus/serif-italic-times` | yes | `EXACT(73/0/0)` | `EXACT(73/0/0)` | `EXACT(73/0/0)` |
   | `elegant-calligraphy-sheet` | yes | `EXACT(92/0/0)` | `EXACT(92/0/0)` | `EXACT(92/0/0)` |
   | `elegant-script` | no | `WRONG_SILENT(62/0/12)` | `EXACT(74/0/0)` | `EXACT(74/0/0)` |
   | `extended-latin-sheet` | no | `WRONG_FLAGGED(0/0/119)` | `BLANKS(0/119/0)` | `BLANKS(0/119/0)` |
   | `graffiti-variation-1` | yes | `EXACT(92/0/0)` | `WRONG_FLAGGED(62/30/3)` | `EXACT(92/0/0)` |
   | `graffiti-variation-2` | yes | `EXACT(92/0/0)` | `BLANKS(62/30/0)` | `EXACT(92/0/0)` |
   | `graffiti-variation-3` | yes | `EXACT(92/0/0)` | `BLANKS(75/17/0)` | `EXACT(92/0/0)` |
   | `tight-extended-latin-sheet` | no | `WRONG_FLAGGED(0/55/84)` | `BLANKS(0/122/0)` | `BLANKS(0/122/0)` |

   Committed totals (22 sheets):
   - **TODAY:** `EXACT=18`, `BLANKS=0`, `WRONG_FLAGGED=2`, `WRONG_SILENT=2` | cells: `correct=1514`, `blank=55`, `wrong=227`
   - **READER:** `EXACT=16`, `BLANKS=4`, `WRONG_FLAGGED=2`, `WRONG_SILENT=0` | cells: `correct=1422`, `blank=347`, `wrong=13`
   - **COMBINED:** `EXACT=19`, `BLANKS=2`, `WRONG_FLAGGED=1`, `WRONG_SILENT=0` | cells: `correct=1499`, `blank=270`, `wrong=10`
   - Better under `COMBINED` (4 committed): `black-script`, `elegant-script`, `extended-latin-sheet`, `tight-extended-latin-sheet`. Worse under `COMBINED`: none (0).

## Consequences

- Using the reader unconditionally (`READER`) would regress the three `graffiti-variation-*` sheets from `EXACT` to `BLANKS`/`WRONG_FLAGGED`. Gating it behind the trusted-guess check (`COMBINED`) keeps all 18 `EXACT` sheets untouched while eliminating every `WRONG_SILENT` result and cutting wrong cells on committed sheets from 227 to 10.
- The ~9.26 MiB Brotli transfer is only paid when the reader actually runs (never on normal visits today, and only on untrusted guesses if later enabled).
- Switching the reader on for visitors will require follow-up work to pass skipped `words` rows and grouped mark bands consistently through tracing, the row overlay, and `mappingProblems` / `sheetRowCount`.

## Evidence

- `public/reader/latin_PP-OCRv5_mobile_rec.onnx`, `public/reader/latin_dict.txt`, `public/reader/README.md`
- `src/lib/sheet-reader.ts`, `src/lib/sheet-reader-plan.ts`, `src/lib/maker.ts`, `src/lib/charset-layouts.ts`, `src/components/Maker.tsx`, `astro.config.mjs`, `e2e-corpus/charset-score.spec.ts`, `scripts/score-charset.mjs`, `package.json`
- `test/sheet-reader-plan.test.ts` (13 tests covering `groupMarkBands`, Cases A–K, and `guessCharsetDetail`) — all pass; existing `test/` suite untouched and passing.
- `npm run score:charset -- --check` passes unchanged with empty `git diff` on `e2e-corpus/charset-baseline.json`.
- Network audit confirms zero reader/ONNX/WASM requests when `fh-test-reader-shadow` is off, and exclusively same-origin requests when on.
