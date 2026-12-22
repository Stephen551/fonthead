import { MARK_BAND_MAX_HEIGHT_RATIO } from './accents';
import { MARK_PRESET_ROWS, SPLIT_ALPHABET_ROWS, SYMBOL_PRESET_ROWS } from './charsets';
import { charsetFitsRows, tolerance } from './charset-layouts';
import { DEFAULT_CHAR_LINES } from './maker';
import { UNASSIGNED_CHAR } from './maker-checks';
import {
  checkPeriodCommaPair,
  checkSymbolShape,
  isGuarded,
  ROW_TALL_ENOUGH_RATIO,
  type PairCell,
  type SymbolShape,
} from './symbol-shape';

// Fixed thresholds verified against the 23-sheet scoreboard. Do not tune.
export const MARK_BAND_MAX_GAP_RATIO = 0.35;
export const KNOWN_ROW_MIN_SIMILARITY = 0.75;
export const KNOWN_ROW_CELL_CHECK_WAIVED_AT = 0.9;
export const WORDS_MIN_LETTERS = 6;
export const WORDS_MIN_SEPARATED_REPEATS = 3;

// Fixed thresholds for the guess contradiction guard (ADR 0096). Do not tune.
export const GUESS_GUARD_MIN_SCORE = 0.8;
export const GUESS_GUARD_MIN_LENGTH_RATIO = 0.6;
export const GUESS_GUARD_MAX_SIMILARITY = 0.3;
export const GUESS_GUARD_MIN_ROWS = 2;
export const GUESS_GUARD_MIN_DISAGREE_RATIO = 0.5;

// A row above the first letter row is a title when it has at most this share of
// a letter row's cells (ADR 0097). Do not tune.
export const TITLE_MAX_CELL_RATIO = 0.5;

// Lowest mean reading score for naming a symbol row character by character
// (ADR 0097). Shadow only. Change it from the symbols tuning set alone.
export const SYMBOL_ROW_MIN_SCORE = 0.75;

export interface DetectedRowBand {
  y0: number;
  y1: number;
  cells: number;
}

export interface ReadRowInput {
  text: string;
  cells: number;
}

export type ClassifiedRow =
  | { kind: 'known'; line: string }
  | { kind: 'words' }
  | { kind: 'unnamed'; line: string };

export interface GuessTrust {
  trusted: boolean;
  hasBlank: boolean;
  bankGuessed: boolean;
  fitsRows: boolean;
}

/** Combine a thin detached accent-mark band with the letter band directly below
 *  it. Each band joins at most one other band. */
export function groupMarkBands(bands: DetectedRowBand[]): DetectedRowBand[] {
  const out: DetectedRowBand[] = [];
  for (let i = 0; i < bands.length; i++) {
    const cur = bands[i];
    const next = bands[i + 1];
    if (next) {
      const curH = cur.y1 - cur.y0;
      const nextH = next.y1 - next.y0;
      const gap = next.y0 - cur.y1;
      if (
        nextH > 0 &&
        curH <= nextH * MARK_BAND_MAX_HEIGHT_RATIO &&
        gap <= nextH * MARK_BAND_MAX_GAP_RATIO
      ) {
        out.push({ y0: cur.y0, y1: next.y1, cells: next.cells });
        i++;
        continue;
      }
    }
    out.push({ y0: cur.y0, y1: cur.y1, cells: cur.cells });
  }
  return out;
}

/** A grouped row that remembers which detected bands it was built from. */
export interface GroupedRow extends DetectedRowBand {
  bands: DetectedRowBand[];
  /** Index of the grouped crop whose reading this row carries, or null for a
   *  band markTitleBlock split off, which was never read by itself. */
  readingIndex: number | null;
}

/** Pair each row from groupMarkBands with the detected bands inside it. */
export function withMemberBands(grouped: DetectedRowBand[], detected: DetectedRowBand[]): GroupedRow[] {
  return grouped.map((g, i) => ({
    y0: g.y0,
    y1: g.y1,
    cells: g.cells,
    bands: detected
      .filter((b) => b.y0 >= g.y0 && b.y1 <= g.y1)
      .map((b) => ({ y0: b.y0, y1: b.y1, cells: b.cells })),
    readingIndex: i,
  }));
}

function normalizeReadText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\s+/g, '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"');
}

function editDistance(a: string[], b: string[]): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function similarity(a: string, b: string): number {
  const aChars = Array.from(a);
  const bChars = Array.from(b);
  const maxLen = Math.max(aChars.length, bChars.length);
  if (maxLen === 0) return 0;
  return 1 - editDistance(aChars, bChars) / maxLen;
}

function isAvailable(line: string, placed: Set<string>): boolean {
  for (const ch of line) {
    if (placed.has(ch)) return false;
  }
  return true;
}

function isWordsRow(normalized: string): boolean {
  const letters = Array.from(normalized)
    .filter((ch) => /\p{L}/u.test(ch))
    .map((ch) => ch.toLowerCase());
  if (letters.length < WORDS_MIN_LETTERS) return false;

  const firstIdx = new Map<string, number>();
  const lastIdx = new Map<string, number>();
  for (let i = 0; i < letters.length; i++) {
    const ch = letters[i];
    if (!firstIdx.has(ch)) firstIdx.set(ch, i);
    lastIdx.set(ch, i);
  }

  let separatedRepeats = 0;
  for (const [ch, first] of firstIdx) {
    const last = lastIdx.get(ch)!;
    if (last <= first + 1) continue;
    for (let k = first + 1; k < last; k++) {
      if (letters[k] !== ch) {
        separatedRepeats++;
        break;
      }
    }
  }
  return separatedRepeats >= WORDS_MIN_SEPARATED_REPEATS;
}

type Candidate =
  | { kind: 'family'; upper: string; lower: string }
  | { kind: 'fixed'; line: string };

const CANDIDATES: Candidate[] = [
  { kind: 'family', upper: SPLIT_ALPHABET_ROWS[0], lower: SPLIT_ALPHABET_ROWS[2] },
  { kind: 'family', upper: SPLIT_ALPHABET_ROWS[1], lower: SPLIT_ALPHABET_ROWS[3] },
  { kind: 'family', upper: DEFAULT_CHAR_LINES[0], lower: DEFAULT_CHAR_LINES[1] },
  { kind: 'fixed', line: SPLIT_ALPHABET_ROWS[4] },
  { kind: 'fixed', line: DEFAULT_CHAR_LINES[3] },
  { kind: 'fixed', line: MARK_PRESET_ROWS[5] },
  { kind: 'fixed', line: SYMBOL_PRESET_ROWS[5] },
  { kind: 'fixed', line: SYMBOL_PRESET_ROWS[6] },
];

function chooseFamilyLine(
  upper: string,
  lower: string,
  upperAvail: boolean,
  lowerAvail: boolean,
  normalized: string,
): string {
  if (upperAvail && !lowerAvail) return upper;
  if (!upperAvail && lowerAvail) return lower;
  let upperCount = 0;
  let lowerCount = 0;
  for (const ch of normalized) {
    if (/\p{Lu}/u.test(ch)) upperCount++;
    else if (/\p{Ll}/u.test(ch)) lowerCount++;
  }
  return upperCount >= lowerCount ? upper : lower;
}

/** Classify grouped rows into known preset/alphabet rows, non-character words
 *  rows (titles/captions), or unnamed rows padded with □. */
export function classifyRows(rows: ReadRowInput[]): ClassifiedRow[] {
  const placed = new Set<string>();
  const out: ClassifiedRow[] = [];

  for (const row of rows) {
    const normalized = normalizeReadText(row.text);
    const textLen = Array.from(normalized).length;

    let best: { line: string; sim: number; lenDiff: number } | null = null;
    let tied = false;

    for (const cand of CANDIDATES) {
      let refLine: string;
      let compareText: string;
      let chosenLine: string;

      if (cand.kind === 'family') {
        const upperAvail = isAvailable(cand.upper, placed);
        const lowerAvail = isAvailable(cand.lower, placed);
        if (!upperAvail && !lowerAvail) continue;
        refLine = cand.upper;
        compareText = normalized.toUpperCase();
        chosenLine = chooseFamilyLine(cand.upper, cand.lower, upperAvail, lowerAvail, normalized);
      } else {
        if (!isAvailable(cand.line, placed)) continue;
        refLine = cand.line;
        compareText = normalized;
        chosenLine = cand.line;
      }

      const sim = similarity(compareText, refLine);
      if (sim < KNOWN_ROW_MIN_SIMILARITY) continue;

      const candLen = Array.from(refLine).length;
      if (sim < KNOWN_ROW_CELL_CHECK_WAIVED_AT && Math.abs(candLen - row.cells) > tolerance(refLine)) continue;

      const lenDiff = Math.abs(candLen - textLen);
      if (!best) {
        best = { line: chosenLine, sim, lenDiff };
        tied = false;
      } else if (sim > best.sim + 1e-12) {
        best = { line: chosenLine, sim, lenDiff };
        tied = false;
      } else if (Math.abs(sim - best.sim) <= 1e-12) {
        if (lenDiff < best.lenDiff) {
          best = { line: chosenLine, sim, lenDiff };
          tied = false;
        } else if (lenDiff === best.lenDiff) {
          tied = true;
        }
      }
    }

    if (best && !tied) {
      for (const ch of best.line) placed.add(ch);
      out.push({ kind: 'known', line: best.line });
      continue;
    }

    if (isWordsRow(normalized)) {
      out.push({ kind: 'words' });
      continue;
    }

    out.push({ kind: 'unnamed', line: UNASSIGNED_CHAR.repeat(Math.max(row.cells, 1)) });
  }

  return out;
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Mark a logo title and its subtitle as words by where they sit, for titles
 *  too short for the words rule. Only rows above the first known letter row
 *  count, and only when the sheet has at least two known letter rows.
 *  Returns new arrays, aligned with each other, when anything changes. */
export function markTitleBlock(
  classified: ClassifiedRow[],
  groupedRows: GroupedRow[],
): { classified: ClassifiedRow[]; groupedRows: GroupedRow[] } {
  const letterRows: number[] = [];
  classified.forEach((r, i) => {
    if (r.kind === 'known' && /^[A-Za-z]+$/.test(r.line)) letterRows.push(i);
  });
  if (letterRows.length < 2) return { classified, groupedRows };

  const first = letterRows[0];
  const maxTitleCells = medianOf(letterRows.map((i) => groupedRows[i].cells)) * TITLE_MAX_CELL_RATIO;

  // A title is drawn as a few joined shapes, a row of characters as many.
  const outClassified = classified.map((r, i): ClassifiedRow =>
    i < first && r.kind === 'unnamed' && groupedRows[i].cells <= maxTitleCells ? { kind: 'words' } : r,
  );
  const outRows = [...groupedRows];

  // A known letter row has no accents, so a band groupMarkBands joined above it
  // is a subtitle, not marks.
  const firstRow = groupedRows[first];
  if (firstRow.bands.length > 1) {
    const upper = firstRow.bands.slice(0, -1);
    const own = firstRow.bands[firstRow.bands.length - 1];
    outClassified.splice(first, 0, ...upper.map((): ClassifiedRow => ({ kind: 'words' })));
    outRows.splice(
      first,
      1,
      ...upper.map((b): GroupedRow => ({ ...b, bands: [b], readingIndex: null })),
      { ...own, bands: [own], readingIndex: firstRow.readingIndex },
    );
  }

  return { classified: outClassified, groupedRows: outRows };
}

/** Whether a row may be named by nameSymbolRow: unnamed, read confidently, and
 *  not a row groupMarkBands joined a mark band onto. Shadow only. */
export function symbolRowQualifies(row: ClassifiedRow, grouped: GroupedRow, score: number): boolean {
  return row.kind === 'unnamed' && grouped.bands.length === 1 && score >= SYMBOL_ROW_MIN_SCORE;
}

/** Name a symbol row from its own reading, in whatever order it was drawn. A
 *  character is kept only if it is an ASCII mark that appears once in the row
 *  and nowhere else on the sheet; every other cell stays blank. Shadow only. */
export function nameSymbolRow(text: string, cells: number, used: ReadonlySet<string>): string {
  const chars = Array.from(normalizeReadText(text));
  if (chars.length !== cells) return UNASSIGNED_CHAR.repeat(Math.max(cells, 1));
  // A repeat means at least one copy was misread, and the reading cannot say which.
  const keep = (ch: string) =>
    /^[!-/:-@[-`{-~]$/.test(ch) && !used.has(ch) && chars.indexOf(ch) === chars.lastIndexOf(ch);
  return chars.map((ch) => (keep(ch) ? ch : UNASSIGNED_CHAR)).join('');
}

/** Blank every guarded character whose cell does not confirm it (ADR 0100).
 *  tallEnough says whether the row may use position rules. . and , are always
 *  blanked here: only the pair rule in nameSymbolRows can keep them. A name is
 *  only ever removed, never swapped for another. */
export function checkSymbolRowShapes(line: string, shapes: readonly SymbolShape[], tallEnough = false): string {
  return Array.from(line)
    .map((ch, i) => {
      if (!isGuarded(ch)) return ch;
      return shapes[i] && checkSymbolShape(ch, shapes[i], tallEnough) === 'agrees' ? ch : UNASSIGNED_CHAR;
    })
    .join('');
}

/** For each row, whether its band is tall enough for position rules: at least
 *  ROW_TALL_ENOUGH_RATIO times the median band height of the known letter rows.
 *  With no known letter row, no row is. */
export function symbolRowsTallEnough(classified: ClassifiedRow[], groupedRows: DetectedRowBand[]): boolean[] {
  const letterHeights = classified.flatMap((r, i) =>
    r.kind === 'known' && /^[A-Za-z]+$/.test(r.line) ? [groupedRows[i].y1 - groupedRows[i].y0] : [],
  );
  if (letterHeights.length === 0) return classified.map(() => false);
  const min = medianOf(letterHeights) * ROW_TALL_ENOUGH_RATIO;
  return groupedRows.map((g) => g.y1 - g.y0 >= min);
}

export interface SymbolRowsInput {
  /** The merged charset, one line per row that is not words. */
  lines: string[];
  classified: ClassifiedRow[];
  groupedRows: GroupedRow[];
  readings: ReadonlyArray<{ text: string; score: number }>;
  /** The shape of the ink in each cell of a row, left to right. Null leaves the
   *  shape check out, which only the shadow report does, to compare. */
  shapesOf: ((row: GroupedRow) => SymbolShape[]) | null;
}

/** Fill the qualifying blank rows of a merged charset from their own readings,
 *  then keep each guarded character only where its cell confirms it (ADR 0097,
 *  ADR 0099, ADR 0100). A name the check removes does not count as used, so a
 *  later row may name it. Every . and , the rule names goes to the pair rule. */
export function nameSymbolRows({ lines, classified, groupedRows, readings, shapesOf }: SymbolRowsInput): string[] {
  const out = [...lines];
  const used = new Set(out.join('').replaceAll(UNASSIGNED_CHAR, ''));
  const tall = symbolRowsTallEnough(classified, groupedRows);
  const pairCells: Array<PairCell & { line: number; col: number }> = [];
  let line = -1;
  classified.forEach((row, i) => {
    if (row.kind === 'words') return;
    line++;
    const ri = groupedRows[i].readingIndex;
    if (ri === null || row.kind !== 'unnamed' || out[line] !== row.line) return;
    if (!symbolRowQualifies(row, groupedRows[i], readings[ri].score)) return;
    const named = nameSymbolRow(readings[ri].text, groupedRows[i].cells, used);
    if (shapesOf) {
      const shapes = shapesOf(groupedRows[i]);
      Array.from(named).forEach((ch, col) => {
        if (ch === '.' || ch === ',') pairCells.push({ ch, shape: shapes[col], tallEnough: tall[i], line, col });
      });
      out[line] = checkSymbolRowShapes(named, shapes, tall[i]);
    } else {
      out[line] = named;
    }
    for (const ch of out[line]) used.add(ch);
  });
  if (pairCells.length > 0 && checkPeriodCommaPair(pairCells)) {
    for (const c of pairCells) {
      const chars = Array.from(out[c.line]);
      chars[c.col] = c.ch;
      out[c.line] = chars.join('');
    }
  }
  return out;
}

export type MergedReaderPlan =
  | { use: 'guess' }
  | { use: 'reader'; lines: string[]; wordsRows: number[] };

function isLettersOrDigitsOnly(line: string): boolean {
  return line.length > 0 && !line.includes(UNASSIGNED_CHAR) && (/^[A-Za-z]+$/.test(line) || /^[0-9]+$/.test(line));
}

/** Merge classified reader rows with today's shape-based guess, row by row. */
export function mergePlanWithGuess(
  classified: ClassifiedRow[],
  groupedRowCount: number,
  detectedRowCount: number,
  guessLines: string[],
): MergedReaderPlan {
  if (!classified.some((r) => r.kind === 'known' || r.kind === 'words')) {
    return { use: 'guess' };
  }

  const wordsRows: number[] = [];
  const lines: string[] = [];
  const usedChars = new Set<string>();

  for (let i = 0; i < classified.length; i++) {
    const r = classified[i];
    if (r.kind === 'words') {
      wordsRows.push(i);
      continue;
    }
    lines.push(r.line);
    if (r.kind === 'known') {
      for (const ch of r.line) usedChars.add(ch);
    }
  }

  if (wordsRows.length === 0 && groupedRowCount === detectedRowCount) {
    for (let i = 0; i < classified.length; i++) {
      const cls = classified[i];
      if (cls.kind !== 'unnamed') continue;
      const guessLine = guessLines[i];
      if (!guessLine || !isLettersOrDigitsOnly(guessLine)) continue;
      const rowCells = Array.from(cls.line).filter((ch) => ch === UNASSIGNED_CHAR).length;
      if (Math.abs(Array.from(guessLine).length - rowCells) > tolerance(guessLine)) continue;
      if ([...guessLine].some((ch) => usedChars.has(ch))) continue;
      lines[i] = guessLine;
      for (const ch of guessLine) usedChars.add(ch);
    }
  }

  return { use: 'reader', lines, wordsRows };
}

/** Whether today's shape-based guess is trusted without falling back to the
 *  reader: no □ blanks, no PUNCT_BANK fallback rows, and row counts fit. */
export function evaluateGuessTrust(lines: string[], bankGuessed: boolean, cellsPerRow: number[]): GuessTrust {
  const hasBlank = lines.some((l) => l.includes(UNASSIGNED_CHAR));
  const fitsRows = charsetFitsRows(lines, cellsPerRow);
  return {
    trusted: !hasBlank && !bankGuessed && fitsRows,
    hasBlank,
    bankGuessed,
    fitsRows,
  };
}

export interface GuessContradictionInput {
  detectedRowCount: number;
  groupedRows: ReadonlyArray<{ cells: number }>;
  readings: ReadonlyArray<{ text: string; score: number }>;
  guessLines: ReadonlyArray<string>;
}

export type GuessContradiction =
  | { contradicted: true; reason: 'marks' | 'readings' }
  | { contradicted: false; reason: null };

/** Detect when the sheet reader ran, fell back to today's position guess, and
 *  holds strong evidence that the guess does not match the sheet. */
export function guessContradicted(input: GuessContradictionInput): GuessContradiction {
  const { detectedRowCount, groupedRows, readings, guessLines } = input;

  // Rule 1, marks treated as rows: mark bands were joined into letter rows,
  // while the guess assumes no accented Latin letters (U+00C0..U+024F).
  if (
    groupedRows.length < detectedRowCount &&
    !guessLines.some((line) => /[\u00C0-\u024F]/.test(line.normalize('NFC')))
  ) {
    return { contradicted: true, reason: 'marks' };
  }

  // Rule 2, readings disagree: only when grouped and detected counts match.
  if (groupedRows.length === detectedRowCount) {
    let checked = 0;
    let disagreed = 0;
    const count = Math.min(groupedRows.length, guessLines.length);
    for (let i = 0; i < count; i++) {
      const guessLine = guessLines[i];
      if (!guessLine || !isLettersOrDigitsOnly(guessLine)) continue;
      checked++;
      const reading = readings[i];
      if (!reading || reading.score < GUESS_GUARD_MIN_SCORE) continue;
      const normalized = normalizeReadText(reading.text);
      const readLen = Array.from(normalized).length;
      if (readLen < groupedRows[i].cells * GUESS_GUARD_MIN_LENGTH_RATIO) continue;
      const sim = similarity(normalized.toUpperCase(), guessLine.toUpperCase());
      if (sim < GUESS_GUARD_MAX_SIMILARITY) disagreed++;
    }
    if (checked >= GUESS_GUARD_MIN_ROWS && disagreed / checked >= GUESS_GUARD_MIN_DISAGREE_RATIO) {
      return { contradicted: true, reason: 'readings' };
    }
  }

  return { contradicted: false, reason: null };
}
