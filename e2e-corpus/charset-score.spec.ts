import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { mappingProblems, UNASSIGNED_CHAR } from '../src/lib/maker-checks';
import { checkSymbolShape, GUARDED_SYMBOLS, isGuarded, type SymbolShape } from '../src/lib/symbol-shape';

const ROOT = process.cwd();
const FIXTURES_DIR = join(ROOT, 'e2e', 'fixtures');
const PRIVATE_DIR = join(FIXTURES_DIR, 'private');
const COMMITTED_BASELINE_PATH = join(ROOT, 'e2e-corpus', 'charset-baseline.json');
const PRIVATE_BASELINE_PATH = join(PRIVATE_DIR, 'baseline.local.json');
const READER_SHADOW_OUT_PATH = join(ROOT, 'test-results', 'charset-reader-shadow.json');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

// Only `npm run score:charset` (without --check / --reader) sets CHARSET_SCORE_MODE=write.
// Every other invocation runs read-only and never rewrites a baseline file.
const SCORE_MODE = process.env.CHARSET_SCORE_MODE ?? 'check';
const SCORE_FILTER = process.env.CHARSET_SCORE_FILTER ?? '';
const WRITE_MODE = SCORE_MODE === 'write';
const READER_MODE = SCORE_MODE === 'reader';
const CHECK_MODE = SCORE_MODE === 'check' || (!WRITE_MODE && !READER_MODE);

const ACCENT_RANGE_RE = /[\u00c0-\u024f]/;
const REGRESSION_SET_NAMES = new Set(['extended-latin-sheet', 'tight-extended-latin-sheet']);

function isTuningSheet(name: string): boolean {
  return name.startsWith('corpus/accents-') && !isFreshTestSheet(name) && !isAccentFreshSheet(name);
}

// Fresh accented test set 2 (ADR 0103).
function isAccentFreshSheet(name: string): boolean {
  return name.startsWith('corpus/accents-fresh-');
}

function isRegressionSheet(name: string, isPrivate: boolean): boolean {
  return REGRESSION_SET_NAMES.has(name) || isPrivate;
}

function isFreshTestSheet(name: string): boolean {
  return name.startsWith('corpus/accents-test-');
}

// Private sheets that belong to the symbols test set, one scoreboard name per
// line. The list lives in the ignored private folder, so no name is committed.
const PRIVATE_SYMBOLS_TEST_LIST = join(PRIVATE_DIR, 'symbols-test.local.txt');
const PRIVATE_SYMBOLS_TEST = new Set(
  existsSync(PRIVATE_SYMBOLS_TEST_LIST)
    ? readFileSync(PRIVATE_SYMBOLS_TEST_LIST, 'utf8').split(/\r?\n/).filter(Boolean)
    : [],
);

type SymbolSet = 'tuning' | 'test' | 'fresh' | 'fresh2' | 'fresh3' | 'other';

function symbolSetOf(name: string): SymbolSet {
  if (name.startsWith('corpus/symbols-test-') || PRIVATE_SYMBOLS_TEST.has(name)) return 'test';
  if (name.startsWith('corpus/symbols-fresh-')) return 'fresh';
  if (name.startsWith('corpus/symbols-fresh2-')) return 'fresh2';
  if (name.startsWith('corpus/symbols-fresh3-')) return 'fresh3';
  return name.startsWith('corpus/symbols-') ? 'tuning' : 'other';
}

type Outcome = 'EXACT' | 'BLANKS' | 'WRONG_FLAGGED' | 'WRONG_SILENT';

const OUTCOME_RANK: Record<Outcome, number> = {
  EXACT: 1,
  BLANKS: 2,
  WRONG_FLAGGED: 3,
  WRONG_SILENT: 4,
};

interface SheetEntry {
  name: string;
  imagePath: string;
  truthPath: string;
  isPrivate: boolean;
}

interface SheetScore {
  name: string;
  outcome: Outcome;
  rank: number;
  correct: number;
  blank: number;
  wrong: number;
  makerRows: number;
  truthRows: number;
  alert: string;
}

interface BaselineTotals {
  sheets: number;
  outcomes: Record<Outcome, number>;
  correct: number;
  blank: number;
  wrong: number;
}

interface BaselineFile {
  sheets: SheetScore[];
  totals: BaselineTotals;
}

function cmpName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function collectSheets(dir: string, baseDir: string, isPrivate: boolean, skipDir?: string): SheetEntry[] {
  if (!existsSync(dir)) return [];
  const entries: SheetEntry[] = [];
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, dirent.name);
    if (dirent.isDirectory()) {
      if (skipDir && full === skipDir) continue;
      entries.push(...collectSheets(full, baseDir, isPrivate, skipDir));
      continue;
    }
    const ext = extname(dirent.name).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) continue;
    const stem = dirent.name.slice(0, -ext.length);
    const truthPath = join(dir, `${stem}.txt`);
    if (!existsSync(truthPath)) continue;
    const relNoExt = toPosix(relative(baseDir, join(dir, stem)));
    entries.push({
      name: isPrivate ? `private/${relNoExt}` : relNoExt,
      imagePath: full,
      truthPath,
      isPrivate,
    });
  }
  return entries.sort((a, b) => cmpName(a.name, b.name));
}

function parseTruthFile(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trimEnd().normalize('NFC'))
    .filter((line) => line.length > 0 && line !== '~');
}

function parseMakerCharset(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd().normalize('NFC'))
    .filter((line) => line.length > 0);
}

function scoreSheet(name: string, makerRows: string[], truthCharRows: string[], alertVisible: boolean, alertText: string): SheetScore {
  const sameRowCount = makerRows.length === truthCharRows.length;
  let correct = 0;
  let blank = 0;
  let wrong = 0;

  if (sameRowCount) {
    for (let r = 0; r < truthCharRows.length; r++) {
      const tChars = Array.from(truthCharRows[r]);
      const mChars = Array.from(makerRows[r]);
      const len = Math.max(tChars.length, mChars.length);
      for (let i = 0; i < len; i++) {
        const tc = tChars[i];
        const mc = mChars[i];
        if (tc === undefined) {
          wrong++;
        } else if (mc === undefined) {
          wrong++;
        } else if (mc === UNASSIGNED_CHAR) {
          blank++;
        } else if (mc === tc) {
          correct++;
        } else {
          wrong++;
        }
      }
    }
  } else {
    wrong = truthCharRows.reduce((sum, row) => sum + Array.from(row).length, 0);
  }

  const sameLengths = sameRowCount && truthCharRows.every((row, r) => Array.from(makerRows[r]).length === Array.from(row).length);
  const isExact = sameRowCount && truthCharRows.every((row, r) => makerRows[r] === row);

  let outcome: Outcome;
  if (isExact) {
    outcome = 'EXACT';
  } else if (sameLengths && wrong === 0 && blank > 0) {
    outcome = 'BLANKS';
  } else if (alertVisible) {
    outcome = 'WRONG_FLAGGED';
  } else {
    outcome = 'WRONG_SILENT';
  }

  return {
    name,
    outcome,
    rank: OUTCOME_RANK[outcome],
    correct,
    blank,
    wrong,
    makerRows: makerRows.length,
    truthRows: truthCharRows.length,
    alert: alertVisible ? alertText.replace(/\s+/g, ' ').trim() : '',
  };
}

function computeTotals(scores: SheetScore[]): BaselineTotals {
  const outcomes: Record<Outcome, number> = {
    EXACT: 0,
    BLANKS: 0,
    WRONG_FLAGGED: 0,
    WRONG_SILENT: 0,
  };
  let correct = 0;
  let blank = 0;
  let wrong = 0;
  for (const s of scores) {
    outcomes[s.outcome]++;
    correct += s.correct;
    blank += s.blank;
    wrong += s.wrong;
  }
  return { sheets: scores.length, outcomes, correct, blank, wrong };
}

function buildBaseline(scores: SheetScore[]): BaselineFile {
  const sorted = [...scores].sort((a, b) => cmpName(a.name, b.name));
  return { sheets: sorted, totals: computeTotals(sorted) };
}

function formatTable(scores: SheetScore[], elapsedSec: number): string {
  const nameW = Math.max(12, ...scores.map((s) => s.name.length));
  const header = [
    'SHEET'.padEnd(nameW),
    'OUTCOME'.padEnd(13),
    'CORRECT'.padStart(7),
    'BLANK'.padStart(5),
    'WRONG'.padStart(5),
    'MROWS'.padStart(5),
    'TROWS'.padStart(5),
    'ALERT',
  ].join('  ');
  const lines = [header, '-'.repeat(header.length + 12)];
  for (const s of scores) {
    const alertShort = s.alert ? s.alert.slice(0, 60) : '-';
    lines.push(
      [
        s.name.padEnd(nameW),
        s.outcome.padEnd(13),
        String(s.correct).padStart(7),
        String(s.blank).padStart(5),
        String(s.wrong).padStart(5),
        String(s.makerRows).padStart(5),
        String(s.truthRows).padStart(5),
        alertShort,
      ].join('  '),
    );
  }
  const t = computeTotals(scores);
  lines.push('-'.repeat(header.length + 12));
  lines.push(
    `TOTALS (${t.sheets} sheets, ${elapsedSec.toFixed(1)}s): ` +
      `EXACT=${t.outcomes.EXACT} BLANKS=${t.outcomes.BLANKS} WRONG_FLAGGED=${t.outcomes.WRONG_FLAGGED} WRONG_SILENT=${t.outcomes.WRONG_SILENT} | ` +
      `cells: correct=${t.correct} blank=${t.blank} wrong=${t.wrong}`,
  );
  return lines.join('\n');
}

function isWorse(cur: SheetScore, base: SheetScore): boolean {
  return cur.rank > base.rank || cur.wrong > base.wrong;
}

function isImproved(cur: SheetScore, base: SheetScore): boolean {
  return !isWorse(cur, base) && (cur.rank < base.rank || cur.wrong < base.wrong || cur.correct > base.correct);
}

function compareAgainstBaseline(
  label: string,
  current: BaselineFile,
  baselinePath: string,
  required: boolean,
): { failures: string[]; messages: string[] } {
  const failures: string[] = [];
  const messages: string[] = [];
  if (!existsSync(baselinePath)) {
    if (required) {
      failures.push(`Missing ${label} baseline file: ${baselinePath}. Run "npm run score:charset" first.`);
    } else if (current.sheets.length > 0) {
      messages.push(`No ${label} baseline file at ${baselinePath} yet (${current.sheets.length} sheets scored).`);
    }
    return { failures, messages };
  }

  const base = JSON.parse(readFileSync(baselinePath, 'utf8')) as BaselineFile;
  const curByName = new Map(current.sheets.map((s) => [s.name, s]));
  const baseByName = new Map(base.sheets.map((s) => [s.name, s]));

  for (const b of base.sheets) {
    const c = curByName.get(b.name);
    if (!c) {
      const msg = `MISSING [${label}] ${b.name}: present in baseline (${b.outcome}, wrong=${b.wrong}) but absent from this run`;
      failures.push(msg);
      messages.push(msg);
      continue;
    }
    if (isWorse(c, b)) {
      const msg = `WORSE [${label}] ${c.name}: ${b.outcome} (wrong=${b.wrong}) -> ${c.outcome} (wrong=${c.wrong})`;
      failures.push(msg);
      messages.push(msg);
    } else if (isImproved(c, b)) {
      messages.push(`IMPROVED [${label}] ${c.name}: ${b.outcome} (wrong=${b.wrong}) -> ${c.outcome} (wrong=${c.wrong})`);
    }
  }

  for (const c of current.sheets) {
    if (!baseByName.has(c.name)) {
      messages.push(`NEW [${label}] ${c.name}: ${c.outcome} (wrong=${c.wrong})`);
    }
  }

  if (current.totals.outcomes.EXACT < base.totals.outcomes.EXACT) {
    const msg = `REGRESSION [${label}] EXACT sheet count dropped: ${base.totals.outcomes.EXACT} -> ${current.totals.outcomes.EXACT}`;
    failures.push(msg);
    messages.push(msg);
  }

  return { failures, messages };
}

/** Wait until the maker settles after a file drop:
 *  - build completed (`download otf` button is visible, matching corpus.spec.ts), OR
 *  - build held on a mapping error (mapping alert under `#maker-charset` is visible
 *    and build status is no longer `running`), OR
 *  - build failed (build status reads `failed`). */
async function waitUntilSettled(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const downloadVisible = buttons.some(
        (b) => b.textContent?.trim() === 'download otf' && b.offsetParent !== null,
      );
      if (downloadVisible) return true;

      const progress = document.querySelector('[role="status"][aria-label="Build progress"]');
      const statusText = progress?.querySelector('div span:last-child')?.textContent?.trim() ?? '';
      if (statusText === 'failed') return true;

      const textarea = document.getElementById('maker-charset');
      const alert = textarea?.parentElement?.querySelector('[role="alert"]') as HTMLElement | null;
      const alertVisible = !!alert && alert.offsetParent !== null;
      if (alertVisible && statusText === 'idle') return true;

      return false;
    },
    undefined,
    { timeout: 150_000 },
  );
}

interface AccentCellShadow {
  bare: string;
  rawBare: string;
  bareScore: number;
  mark: string;
  char: string;
  hasAboveMark: boolean;
  usedWholeCell: boolean;
}

interface AccentRowShadow {
  groupedIndex: number;
  charsetIndex: number;
  applied: boolean;
  rowCase: 'upper' | 'lower' | 'undecided' | null;
  line: string;
  cells: AccentCellShadow[];
}

interface AccentCellCounts {
  rows: number;
  correct: number;
  blank: number;
  wrong: number;
}

interface WrongAccentCell {
  sheet: string;
  set: 'tuning' | 'regression' | 'test';
  row: number;
  col: number;
  expected: string;
  given: string;
  bare: string;
  mark: string;
}

interface ReaderShadowPayload {
  error?: string;
  trusted?: boolean;
  hasBlank?: boolean;
  bankGuessed?: boolean;
  fitsRows?: boolean;
  charset?: string[];
  mergedUse?: 'guess' | 'reader';
  mergedCharset?: string[];
  wordsRows?: number[];
  combinedCharset?: string[];
  combinedMappingProblems?: string[];
  symbolCharset?: string[];
  symbolCharsetUnchecked?: string[];
  symbolShapes?: SymbolShape[][];
  symbolTallEnough?: boolean[];
  symbolScores?: Array<number | null>;
  accentCharset?: string[];
  combinedAccentCharset?: string[];
  combinedAccentMappingProblems?: string[];
  accentRows?: AccentRowShadow[];
  accentMs?: number;
  kinds?: Array<'known' | 'words' | 'unnamed'>;
  mappingProblems?: string[];
  texts?: string[];
  scores?: number[];
  detectedRowCount?: number;
  groupedRowCount?: number;
  loadMs?: number;
  readMs?: number;
}

interface ShadowSheetEntry {
  name: string;
  isPrivate: boolean;
  trusted: boolean;
  hasBlank: boolean;
  bankGuessed: boolean;
  fitsRows: boolean;
  today: SheetScore;
  reader: SheetScore;
  combined: SheetScore;
  combinedAccent: SheetScore;
  accentsCombined: AccentCellCounts;
  accentsWithPass: AccentCellCounts;
  wrongAccentCells: WrongAccentCell[];
  accentRows: AccentRowShadow[];
  symbolsWithout: AccentCellCounts;
  symbolsUnchecked: AccentCellCounts;
  symbolsWith: AccentCellCounts;
  wrongSymbolCells: WrongSymbolCell[];
  removedSymbolCells: RemovedSymbolCell[];
  guardedSymbolCells: GuardedSymbolCell[];
  ruleWrongNames: RuleWrongName[];
  ruleNamed: RuleNamedCounts;
  scores: number[];
  kinds: Array<'known' | 'words' | 'unnamed'>;
  texts: string[];
  detectedRowCount: number;
  groupedRowCount: number;
  loadMs: number;
  readMs: number;
  accentMs: number;
}

function scoreAccentRows(
  name: string,
  candidateRows: string[],
  truthCharRows: string[],
): AccentCellCounts {
  const accentIndices: number[] = [];
  for (let r = 0; r < truthCharRows.length; r++) {
    if (ACCENT_RANGE_RE.test(truthCharRows[r])) accentIndices.push(r);
  }
  if (accentIndices.length === 0) {
    return { rows: 0, correct: 0, blank: 0, wrong: 0 };
  }
  const truthSub = accentIndices.map((r) => truthCharRows[r]);
  const candSub =
    candidateRows.length === truthCharRows.length
      ? accentIndices.map((r) => candidateRows[r])
      : [];
  const s = scoreSheet(name, candSub, truthSub, false, '');
  return {
    rows: accentIndices.length,
    correct: s.correct,
    blank: s.blank,
    wrong: s.wrong,
  };
}

function collectWrongAccentCells(
  name: string,
  set: 'tuning' | 'regression' | 'test',
  candidateRows: string[],
  truthCharRows: string[],
  accentRows: AccentRowShadow[],
): WrongAccentCell[] {
  const out: WrongAccentCell[] = [];
  const byCharsetIdx = new Map<number, AccentRowShadow>();
  for (const ar of accentRows) byCharsetIdx.set(ar.charsetIndex, ar);

  const sameRowCount = candidateRows.length === truthCharRows.length;
  for (let r = 0; r < truthCharRows.length; r++) {
    if (!ACCENT_RANGE_RE.test(truthCharRows[r])) continue;
    const tChars = Array.from(truthCharRows[r]);
    if (!sameRowCount) {
      for (let i = 0; i < tChars.length; i++) {
        out.push({
          sheet: name,
          set,
          row: r + 1,
          col: i + 1,
          expected: tChars[i],
          given: `<row-mismatch:${candidateRows.length}vs${truthCharRows.length}>`,
          bare: '-',
          mark: '-',
        });
      }
      continue;
    }
    const mChars = Array.from(candidateRows[r]);
    const ar = byCharsetIdx.get(r);
    const len = Math.max(tChars.length, mChars.length);
    for (let i = 0; i < len; i++) {
      const tc = tChars[i];
      const mc = mChars[i];
      if (mc === UNASSIGNED_CHAR || mc === tc) continue;
      const cell = ar?.cells[i];
      const bareDesc = cell ? `${cell.bare || cell.rawBare || '-'}${cell.usedWholeCell ? '(whole)' : ''}` : '-';
      const markDesc = cell ? cell.mark : '-';
      out.push({
        sheet: name,
        set,
        row: r + 1,
        col: i + 1,
        expected: tc ?? '<none>',
        given: mc ?? '<missing>',
        bare: bareDesc,
        mark: markDesc,
      });
    }
  }
  return out;
}

interface WrongSymbolCell {
  sheet: string;
  row: number;
  col: number;
  expected: string;
  given: string;
  /** Wrong in the charset without the symbol rule too, so not caused by it. */
  wrongWithout: boolean;
  /** Blank or right without the symbol rule. */
  without: 'correct' | 'blank' | 'wrong';
  rowScore: number | null;
  shape: SymbolShape | null;
}

/** A name the symbol rule gave and the shape check took away. */
interface RemovedSymbolCell {
  sheet: string;
  row: number;
  col: number;
  expected: string;
  named: string;
  verdict: string;
  tallEnough: boolean | null;
  shape: SymbolShape | null;
  rowScore: number | null;
}

/** A cell the symbol rule with the shape check gave a character that is not
 *  the truth character for the drawing in that cell (ADR 0101). On a row
 *  mismatch sheet every cell the rule named counts. */
interface RuleWrongName {
  sheet: string;
  row: number;
  col: number;
  expected: string;
  given: string;
  rowScore: number | null;
  shape: SymbolShape | null;
}

/** What the symbol rule named on one sheet, counted on the maker's own lines,
 *  so it can be counted on a row mismatch sheet too. */
interface RuleNamedCounts {
  /** Cells the rule alone named, and cells left named after the shape check. */
  unchecked: number;
  checked: number;
  /** Of the checked ones, cells that are the truth character. */
  right: number;
  rowMismatch: boolean;
  makerRows: number;
  truthRows: number;
}

/** A cell whose truth character is in the guarded set (ADR 0100). */
interface GuardedSymbolCell {
  sheet: string;
  row: number;
  col: number;
  expected: string;
  /** What the symbol rule alone named, and what is left after the check. */
  named: string;
  given: string;
  tallEnough: boolean | null;
  shape: SymbolShape | null;
}

/** Score the truth rows made only of punctuation and symbols, cell by cell. */
function scoreSymbolRows(
  name: string,
  withoutRule: string[],
  unchecked: string[],
  withRule: string[],
  truthCharRows: string[],
  shapes: SymbolShape[][],
  tallEnough: boolean[],
  rowScores: Array<number | null>,
): {
  without: AccentCellCounts;
  unchecked: AccentCellCounts;
  with: AccentCellCounts;
  wrong: WrongSymbolCell[];
  removed: RemovedSymbolCell[];
  guarded: GuardedSymbolCell[];
  ruleWrong: RuleWrongName[];
  ruleNamed: RuleNamedCounts;
} {
  const rows = truthCharRows.flatMap((line, r) => (/[\p{L}\p{N}]/u.test(line) ? [] : [r]));
  const without: AccentCellCounts = { rows: rows.length, correct: 0, blank: 0, wrong: 0 };
  const withCounts: AccentCellCounts = { rows: rows.length, correct: 0, blank: 0, wrong: 0 };
  const uncheckedCounts: AccentCellCounts = { rows: rows.length, correct: 0, blank: 0, wrong: 0 };
  const wrong: WrongSymbolCell[] = [];
  const removed: RemovedSymbolCell[] = [];
  const guarded: GuardedSymbolCell[] = [];
  const verdict = (given: string | undefined, expected: string | undefined) =>
    given === expected ? 'correct' : given === UNASSIGNED_CHAR && expected !== undefined ? 'blank' : 'wrong';

  for (const r of rows) {
    const truth = Array.from(truthCharRows[r]);
    const cellsOf = (lines: string[]) => {
      if (lines.length === truthCharRows.length) return Array.from(lines[r]);
      return truth.map(() => `<row-mismatch:${lines.length}vs${truthCharRows.length}>`);
    };
    const before = cellsOf(withoutRule);
    const mid = cellsOf(unchecked);
    const after = cellsOf(withRule);
    const rowScore = rowScores[r] ?? null;
    for (let i = 0; i < Math.max(truth.length, before.length, after.length); i++) {
      const b = i < Math.max(truth.length, before.length) ? verdict(before[i], truth[i]) : null;
      const a = i < Math.max(truth.length, after.length) ? verdict(after[i], truth[i]) : null;
      const m = i < Math.max(truth.length, mid.length) ? verdict(mid[i], truth[i]) : null;
      if (b) without[b]++;
      if (m) uncheckedCounts[m]++;
      if (a) withCounts[a]++;
      const shape = shapes[r]?.[i] ?? null;
      const tall = tallEnough[r] ?? null;
      if (after[i] === UNASSIGNED_CHAR && mid[i] && mid[i] !== UNASSIGNED_CHAR) {
        removed.push({
          sheet: name,
          row: r + 1,
          col: i + 1,
          expected: truth[i] ?? '<none>',
          named: mid[i],
          verdict:
            mid[i] === '.' || mid[i] === ','
              ? 'pair rule'
              : shape && isGuarded(mid[i])
                ? checkSymbolShape(mid[i], shape, !!tall)
                : 'no shape',
          tallEnough: tall,
          shape,
          rowScore,
        });
      }
      if (truth[i] !== undefined && isGuarded(truth[i])) {
        guarded.push({
          sheet: name,
          row: r + 1,
          col: i + 1,
          expected: truth[i],
          named: mid[i] ?? '<missing>',
          given: after[i] ?? '<missing>',
          tallEnough: tall,
          shape,
        });
      }
      if (a === 'wrong') {
        wrong.push({
          sheet: name,
          row: r + 1,
          col: i + 1,
          expected: truth[i] ?? '<none>',
          given: after[i] ?? '<missing>',
          wrongWithout: b === 'wrong',
          without: b ?? 'wrong',
          rowScore,
          shape,
        });
      }
    }
  }
  // Cells the rule named: a character where the lines without the rule have
  // none. Counted on the maker's lines, so a row mismatch sheet is counted too.
  const rowMismatch = withRule.length !== truthCharRows.length;
  const isName = (ch: string | undefined) => !!ch && ch !== UNASSIGNED_CHAR;
  const ruleWrong: RuleWrongName[] = [];
  const ruleNamed: RuleNamedCounts = { unchecked: 0, checked: 0, right: 0, rowMismatch, makerRows: withRule.length, truthRows: truthCharRows.length };
  withRule.forEach((line, l) => {
    const base = Array.from(withoutRule[l] ?? '');
    const mid = Array.from(unchecked[l] ?? '');
    Array.from(line).forEach((ch, i) => {
      if (isName(mid[i]) && mid[i] !== base[i]) ruleNamed.unchecked++;
      if (!isName(ch) || ch === base[i]) return;
      ruleNamed.checked++;
      const expected = rowMismatch ? `<row-mismatch:${withRule.length}vs${truthCharRows.length}>` : (Array.from(truthCharRows[l] ?? '')[i] ?? '<none>');
      if (!rowMismatch && ch === expected) {
        ruleNamed.right++;
        return;
      }
      ruleWrong.push({ sheet: name, row: l + 1, col: i + 1, expected, given: ch, rowScore: rowScores[l] ?? null, shape: shapes[l]?.[i] ?? null });
    });
  });
  return { without, unchecked: uncheckedCounts, with: withCounts, wrong, removed, guarded, ruleWrong, ruleNamed };
}

function formatSymbolReport(entries: ShadowSheetEntry[]): string[] {
  const lines: string[] = ['', 'SYMBOLS (right/blank/wrong, without the symbol row rule -> rule alone -> rule and shape check)'];
  for (const set of ['tuning', 'test', 'fresh', 'fresh2', 'fresh3', 'other'] as const) {
    const list = entries.filter((e) => symbolSetOf(e.name) === set && e.symbolsWith.rows > 0);
    if (list.length === 0) continue;
    const before = sumAccentCounts(list.map((e) => e.symbolsWithout));
    const mid = sumAccentCounts(list.map((e) => e.symbolsUnchecked));
    const after = sumAccentCounts(list.map((e) => e.symbolsWith));
    lines.push(
      `${set.toUpperCase()} (${list.length} sheets, ${after.rows} symbol rows): ` +
        `${formatAccentBrief(before)} -> ${formatAccentBrief(mid)} -> ${formatAccentBrief(after)}`,
    );
    for (const e of list) {
      lines.push(
        `  ${e.name}: ${formatAccentBrief(e.symbolsWithout)} -> ${formatAccentBrief(e.symbolsUnchecked)} -> ${formatAccentBrief(e.symbolsWith)}`,
      );
    }
    const removed = list.flatMap((e) => e.removedSymbolCells);
    const rightRemoved = removed.filter((c) => c.named === c.expected).length;
    lines.push(`REMOVED BY THE SHAPE CHECK — ${set.toUpperCase()} (${removed.length}, of which right before: ${rightRemoved}):`);
    if (removed.length === 0) lines.push('  (none)');
    for (const c of removed) {
      lines.push(
        `  ${c.sheet} row=${c.row} col=${c.col} expected=${c.expected} named=${c.named} ${c.verdict} tall=${c.tallEnough ?? '-'} rowScore=${c.rowScore?.toFixed(3) ?? '-'} ${formatShape(c.shape)}`,
      );
    }
    const guardedCells = list.flatMap((e) => e.guardedSymbolCells);
    lines.push(`GUARDED CHARACTERS — ${set.toUpperCase()} (on the sheets / named by the rule / kept / blanked / wrong):`);
    for (const ch of Array.from(GUARDED_SYMBOLS)) {
      const cells = guardedCells.filter((c) => c.expected === ch);
      if (cells.length === 0) continue;
      const named = cells.filter((c) => c.named !== UNASSIGNED_CHAR && !c.named.startsWith('<')).length;
      const kept = cells.filter((c) => c.given === ch).length;
      const blanked = cells.filter((c) => c.given === UNASSIGNED_CHAR).length;
      lines.push(`  ${ch}  ${cells.length} / ${named} / ${kept} / ${blanked} / ${cells.length - kept - blanked}`);
    }
    lines.push(`GUARDED CELLS — ${set.toUpperCase()} (expected, named by the rule -> given, measurements):`);
    for (const c of guardedCells) {
      lines.push(
        `  ${c.sheet} row=${c.row} col=${c.col} ${c.expected} ${c.named}->${c.given} tall=${c.tallEnough ?? '-'} ${formatShape(c.shape)}`,
      );
    }
    const named = list.map((e) => e.ruleNamed);
    const ruleWrong = list.flatMap((e) => e.ruleWrongNames);
    lines.push(
      `NAMED BY THE SYMBOL RULE — ${set.toUpperCase()}: rule alone ${named.reduce((n, c) => n + c.unchecked, 0)}, ` +
        `with the shape check ${named.reduce((n, c) => n + c.checked, 0)} (right ${named.reduce((n, c) => n + c.right, 0)}, wrong names ${ruleWrong.length})`,
    );
    for (const e of list) {
      const c = e.ruleNamed;
      lines.push(`  ${e.name}: rule alone ${c.unchecked}, with the check ${c.checked}, right ${c.right}, wrong names ${e.ruleWrongNames.length}`);
    }
    const mismatched = list.filter((e) => e.ruleNamed.rowMismatch);
    lines.push(`ROW MISMATCH SHEETS — ${set.toUpperCase()} (${mismatched.length}; maker rows / truth rows / cells named by the rule alone / with the check):`);
    if (mismatched.length === 0) lines.push('  (none)');
    for (const e of mismatched) {
      const c = e.ruleNamed;
      lines.push(`  ${e.name}: ${c.makerRows} / ${c.truthRows} / ${c.unchecked} / ${c.checked}`);
    }
    lines.push(`WRONG NAMES FROM THE SYMBOL RULE — ${set.toUpperCase()} (${ruleWrong.length}):`);
    if (ruleWrong.length === 0) lines.push('  (none)');
    for (const w of ruleWrong) {
      lines.push(
        `  ${w.sheet} row=${w.row} col=${w.col} expected=${w.expected} given=${w.given} rowScore=${w.rowScore?.toFixed(3) ?? '-'} ${formatShape(w.shape)}`,
      );
    }
    const wrong = list.flatMap((e) => e.wrongSymbolCells);
    lines.push(`WRONG SYMBOL CELLS — ${set.toUpperCase()} (${wrong.length}):`);
    if (wrong.length === 0) lines.push('  (none)');
    for (const w of wrong) {
      lines.push(
        `  ${w.sheet} row=${w.row} col=${w.col} expected=${w.expected} got=${w.given} without=${w.without} rowScore=${w.rowScore?.toFixed(3) ?? '-'} ${formatShape(w.shape)}` +
          (w.wrongWithout ? ' (also wrong without the rule)' : ''),
      );
    }
  }
  return lines;
}

/** Measurements of one cell, rounded for the report. */
function formatShape(shape: SymbolShape | null): string {
  if (!shape) return 'shape=-';
  const r2 = (n: number | undefined) => (n === undefined ? '-' : n.toFixed(2));
  return (
    `stacked=[${shape.stacked.join(',')}] side=${shape.sideBySide} w=${shape.width} h=${shape.height} ` +
    `slant=${r2(shape.slant)} top=${r2(shape.top)} bottom=${r2(shape.bottom)} fill=${r2(shape.fill)}`
  );
}

function sumAccentCounts(counts: AccentCellCounts[]): AccentCellCounts {
  return counts.reduce(
    (acc, c) => ({
      rows: acc.rows + c.rows,
      correct: acc.correct + c.correct,
      blank: acc.blank + c.blank,
      wrong: acc.wrong + c.wrong,
    }),
    { rows: 0, correct: 0, blank: 0, wrong: 0 },
  );
}

function formatAccentBrief(c: AccentCellCounts): string {
  return c.rows === 0 ? '-' : `${c.correct}/${c.blank}/${c.wrong}`;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function formatOutcomeBrief(s: SheetScore): string {
  return `${s.outcome}(${s.correct}/${s.blank}/${s.wrong})`;
}

function formatShadowReport(entries: ShadowSheetEntry[], elapsedSec: number): string {
  const nameW = Math.max(12, ...entries.map((e) => e.name.length));
  const colW = 24;
  const accW = 13;
  const header = [
    'SHEET'.padEnd(nameW),
    'TRUST'.padEnd(5),
    'TODAY (c/b/w)'.padEnd(colW),
    'COMBINED (c/b/w)'.padEnd(colW),
    'COMB+ACC (c/b/w)'.padEnd(colW),
    'ACC(COMB)'.padEnd(accW),
    'ACC(+PASS)'.padEnd(accW),
    'ACCMS'.padStart(6),
  ].join('  ');
  const rule = '-'.repeat(header.length);
  const lines = [header, rule];
  for (const e of entries) {
    lines.push(
      [
        e.name.padEnd(nameW),
        (e.trusted ? 'yes' : 'no').padEnd(5),
        formatOutcomeBrief(e.today).padEnd(colW),
        formatOutcomeBrief(e.combined).padEnd(colW),
        formatOutcomeBrief(e.combinedAccent).padEnd(colW),
        formatAccentBrief(e.accentsCombined).padEnd(accW),
        formatAccentBrief(e.accentsWithPass).padEnd(accW),
        `${e.accentMs}ms`.padStart(6),
      ].join('  '),
    );
  }
  lines.push(rule);
  const summarize = (label: string, scores: SheetScore[]) => {
    const t = computeTotals(scores);
    return (
      `${label.padEnd(10)} (${t.sheets} sheets): ` +
      `EXACT=${t.outcomes.EXACT} BLANKS=${t.outcomes.BLANKS} WRONG_FLAGGED=${t.outcomes.WRONG_FLAGGED} WRONG_SILENT=${t.outcomes.WRONG_SILENT} | ` +
      `cells: correct=${t.correct} blank=${t.blank} wrong=${t.wrong}`
    );
  };
  lines.push(summarize('TODAY', entries.map((e) => e.today)));
  lines.push(summarize('READER', entries.map((e) => e.reader)));
  lines.push(summarize('COMBINED', entries.map((e) => e.combined)));
  lines.push(summarize('COMB+ACC', entries.map((e) => e.combinedAccent)));

  const tuningEntries = entries.filter((e) => isTuningSheet(e.name));
  const regressionEntries = entries.filter((e) => isRegressionSheet(e.name, e.isPrivate));
  const freshTestEntries = entries.filter((e) => isFreshTestSheet(e.name));
  const accentFreshEntries = entries.filter((e) => isAccentFreshSheet(e.name));
  const formatSetSummary = (label: string, list: ShadowSheetEntry[]) => {
    const before = sumAccentCounts(list.map((e) => e.accentsCombined));
    const after = sumAccentCounts(list.map((e) => e.accentsWithPass));
    return (
      `${label} (${list.length} sheets, ${after.rows} accent rows): ` +
      `COMBINED=${before.correct}/${before.blank}/${before.wrong} -> ` +
      `WITH_PASS=${after.correct}/${after.blank}/${after.wrong} (right/blank/wrong)`
    );
  };
  if (tuningEntries.length > 0) lines.push(formatSetSummary('TUNING SET ACCENTS    ', tuningEntries));
  if (regressionEntries.length > 0) lines.push(formatSetSummary('REGRESSION SET ACCENTS', regressionEntries));
  if (freshTestEntries.length > 0) {
    lines.push(formatSetSummary('TEST SET ACCENTS      ', freshTestEntries));
    const layoutX = freshTestEntries.filter((e) => e.name.endsWith('-x'));
    const layoutY = freshTestEntries.filter((e) => e.name.endsWith('-y'));
    if (layoutX.length > 0) lines.push(formatSetSummary('  TEST LAYOUT X       ', layoutX));
    if (layoutY.length > 0) lines.push(formatSetSummary('  TEST LAYOUT Y       ', layoutY));
  }
  if (accentFreshEntries.length > 0) lines.push(formatSetSummary('FRESH SET 2 ACCENTS   ', accentFreshEntries));

  const loadTimes = entries.map((e) => e.loadMs);
  const readTimes = entries.map((e) => e.readMs);
  const accentEntries = entries.filter((e) => e.accentRows.length > 0);
  const accentTimes = (accentEntries.length > 0 ? accentEntries : entries).map((e) => e.accentMs);
  const slowestLoad = entries.reduce((a, b) => (b.loadMs > a.loadMs ? b : a), entries[0]);
  const slowestRead = entries.reduce((a, b) => (b.readMs > a.readMs ? b : a), entries[0]);
  const slowestAccent = (accentEntries.length > 0 ? accentEntries : entries).reduce(
    (a, b) => (b.accentMs > a.accentMs ? b : a),
    (accentEntries.length > 0 ? accentEntries : entries)[0],
  );
  if (entries.length > 0) {
    lines.push(
      `TIMING (${elapsedSec.toFixed(1)}s total): ` +
        `load median=${median(loadTimes)}ms slowest=${slowestLoad.loadMs}ms (${slowestLoad.name}) | ` +
        `read median=${median(readTimes)}ms slowest=${slowestRead.readMs}ms (${slowestRead.name}) | ` +
        `accent median=${median(accentTimes)}ms slowest=${slowestAccent.accentMs}ms (${slowestAccent.name})`,
    );
  }

  const wrongTuning = tuningEntries.flatMap((e) => e.wrongAccentCells);
  const wrongRegression = regressionEntries.flatMap((e) => e.wrongAccentCells);
  const wrongTest = freshTestEntries.flatMap((e) => e.wrongAccentCells);
  const pushWrongList = (title: string, items: WrongAccentCell[]) => {
    lines.push('');
    lines.push(`${title} (${items.length}):`);
    if (items.length === 0) {
      lines.push('  (none)');
    } else {
      for (const w of items) {
        lines.push(
          `  ${w.sheet} row=${w.row} col=${w.col} expected=${w.expected} got=${w.given} bare=${w.bare} mark=${w.mark}`,
        );
      }
    }
  };
  if (tuningEntries.length > 0) pushWrongList('WRONG CELLS — TUNING SET', wrongTuning);
  if (regressionEntries.length > 0) pushWrongList('WRONG CELLS — REGRESSION SET', wrongRegression);
  if (freshTestEntries.length > 0) pushWrongList('WRONG CELLS — TEST SET', wrongTest);
  if (accentFreshEntries.length > 0) pushWrongList('WRONG CELLS — FRESH SET 2', accentFreshEntries.flatMap((e) => e.wrongAccentCells));

  const worseAccent = entries.filter((e) => isWorse(e.combinedAccent, e.combined));
  lines.push('');
  lines.push(`COMBINED+ACCENTS worse than COMBINED (${worseAccent.length}):`);
  if (worseAccent.length === 0) {
    lines.push('  (none)');
  } else {
    for (const e of worseAccent) {
      lines.push(`  ${e.name}: ${formatOutcomeBrief(e.combined)} -> ${formatOutcomeBrief(e.combinedAccent)}`);
    }
  }

  lines.push(...formatSymbolReport(entries));

  return lines.join('\n');
}

const committedEntries = collectSheets(FIXTURES_DIR, FIXTURES_DIR, false, PRIVATE_DIR);
const privateEntries = collectSheets(PRIVATE_DIR, PRIVATE_DIR, true);
const activeFilters = new Set(SCORE_FILTER.split(',').filter(Boolean));
const allEntries = [...committedEntries, ...privateEntries].filter((e) => {
  if (!READER_MODE || activeFilters.size === 0) return true;
  if (activeFilters.has('tuning') && isTuningSheet(e.name)) return true;
  if (activeFilters.has('regression') && isRegressionSheet(e.name, e.isPrivate)) return true;
  if (activeFilters.has('fresh-test') && isFreshTestSheet(e.name)) return true;
  if (activeFilters.has('accents-fresh') && isAccentFreshSheet(e.name)) return true;
  if (activeFilters.has('symbols-tuning') && symbolSetOf(e.name) === 'tuning') return true;
  if (activeFilters.has('symbols-test') && symbolSetOf(e.name) === 'test') return true;
  if (activeFilters.has('symbols-fresh') && symbolSetOf(e.name) === 'fresh') return true;
  if (activeFilters.has('symbols-fresh2') && symbolSetOf(e.name) === 'fresh2') return true;
  if (activeFilters.has('symbols-fresh3') && symbolSetOf(e.name) === 'fresh3') return true;
  return false;
});

const committedScores: SheetScore[] = [];
const privateScores: SheetScore[] = [];
const shadowEntries: ShadowSheetEntry[] = [];
const suiteStartMs = Date.now();

test.describe.serial('charset naming scoreboard', () => {
  for (const entry of allEntries) {
    test(`score: ${entry.name}`, async ({ page }) => {
      await page.addInitScript((enableReaderShadow) => {
        try {
          localStorage.setItem('fh-maker-tour-seen', '1');
          localStorage.setItem('fh-analytics-exclude', '1');
          localStorage.removeItem('fh-gen-charset');
          localStorage.removeItem('fh-gen-charset-supplement');
          if (enableReaderShadow) {
            localStorage.setItem('fh-test-reader-shadow', '1');
          } else {
            localStorage.removeItem('fh-test-reader-shadow');
          }
        } catch {
          /* private mode */
        }
      }, READER_MODE);

      await page.goto('/make');
      await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
      await page.locator('#sheet-file').setInputFiles(entry.imagePath);
      await waitUntilSettled(page);

      const charsetRaw = await page.locator('#maker-charset').inputValue();
      const alertLoc = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
      const alertVisible = (await alertLoc.count()) > 0 && (await alertLoc.first().isVisible());
      const alertText = alertVisible ? ((await alertLoc.first().textContent()) ?? '') : '';

      const truthCharRows = parseTruthFile(entry.truthPath);
      const makerRows = parseMakerCharset(charsetRaw);
      const score = scoreSheet(entry.name, makerRows, truthCharRows, alertVisible, alertText);

      if (entry.isPrivate) {
        privateScores.push(score);
      } else {
        committedScores.push(score);
      }

      if (READER_MODE) {
        await page.waitForFunction(
          () => (window as unknown as { __readerShadow?: unknown }).__readerShadow !== undefined,
          undefined,
          { timeout: 150_000 },
        );
        const shadow = await page.evaluate(
          () => (window as unknown as { __readerShadow?: ReaderShadowPayload }).__readerShadow,
        );
        expect(shadow?.error, `reader shadow error on ${entry.name}: ${shadow?.error ?? ''}`).toBeUndefined();

        const readerRows = shadow?.charset ?? [];
        const readerProblems = shadow?.mappingProblems ?? [];
        const readerScore = scoreSheet(
          entry.name,
          readerRows,
          truthCharRows,
          readerProblems.length > 0,
          readerProblems.join(' '),
        );

        const trusted = !!shadow?.trusted;
        const combinedRows = shadow?.combinedCharset ?? (trusted ? makerRows : readerRows);
        const combinedProblems = shadow?.combinedMappingProblems ?? (trusted ? mappingProblems(makerRows) : readerProblems);
        const combinedScore = scoreSheet(
          entry.name,
          combinedRows,
          truthCharRows,
          combinedProblems.length > 0,
          combinedProblems.join(' '),
        );

        const combinedAccentRows = shadow?.combinedAccentCharset ?? combinedRows;
        const combinedAccentProblems = shadow?.combinedAccentMappingProblems ?? mappingProblems(combinedAccentRows);
        const combinedAccentScore = scoreSheet(
          entry.name,
          combinedAccentRows,
          truthCharRows,
          combinedAccentProblems.length > 0,
          combinedAccentProblems.join(' '),
        );

        const accentsCombined = scoreAccentRows(entry.name, combinedRows, truthCharRows);
        const accentsWithPass = scoreAccentRows(entry.name, combinedAccentRows, truthCharRows);
        const accentRows = shadow?.accentRows ?? [];
        const wrongAccentCells = isTuningSheet(entry.name)
          ? collectWrongAccentCells(entry.name, 'tuning', combinedAccentRows, truthCharRows, accentRows)
          : isRegressionSheet(entry.name, entry.isPrivate)
            ? collectWrongAccentCells(entry.name, 'regression', combinedAccentRows, truthCharRows, accentRows)
            : isFreshTestSheet(entry.name) || isAccentFreshSheet(entry.name)
              ? collectWrongAccentCells(entry.name, 'test', combinedAccentRows, truthCharRows, accentRows)
              : [];

        const symbols = scoreSymbolRows(
          entry.name,
          combinedRows,
          shadow?.symbolCharsetUnchecked ?? combinedRows,
          shadow?.symbolCharset ?? combinedRows,
          truthCharRows,
          shadow?.symbolShapes ?? [],
          shadow?.symbolTallEnough ?? [],
          shadow?.symbolScores ?? [],
        );

        shadowEntries.push({
          name: entry.name,
          isPrivate: entry.isPrivate,
          trusted,
          hasBlank: !!shadow?.hasBlank,
          bankGuessed: !!shadow?.bankGuessed,
          fitsRows: !!shadow?.fitsRows,
          today: score,
          reader: readerScore,
          combined: combinedScore,
          combinedAccent: combinedAccentScore,
          accentsCombined,
          accentsWithPass,
          wrongAccentCells,
          accentRows,
          symbolsWithout: symbols.without,
          symbolsUnchecked: symbols.unchecked,
          symbolsWith: symbols.with,
          wrongSymbolCells: symbols.wrong,
          removedSymbolCells: symbols.removed,
          guardedSymbolCells: symbols.guarded,
          ruleWrongNames: symbols.ruleWrong,
          ruleNamed: symbols.ruleNamed,
          scores: shadow?.scores ?? [],
          kinds: shadow?.kinds ?? [],
          texts: shadow?.texts ?? [],
          detectedRowCount: shadow?.detectedRowCount ?? 0,
          groupedRowCount: shadow?.groupedRowCount ?? 0,
          loadMs: shadow?.loadMs ?? 0,
          readMs: shadow?.readMs ?? 0,
          accentMs: shadow?.accentMs ?? 0,
        });
      }
    });
  }

  test('scoreboard report and baseline check', async () => {
    const elapsedSec = (Date.now() - suiteStartMs) / 1000;

    if (READER_MODE) {
      console.log('\n' + formatShadowReport(shadowEntries, elapsedSec));
      mkdirSync(dirname(READER_SHADOW_OUT_PATH), { recursive: true });
      const tuningEntries = shadowEntries.filter((e) => isTuningSheet(e.name));
      const regressionEntries = shadowEntries.filter((e) => isRegressionSheet(e.name, e.isPrivate));
      const freshTestEntries = shadowEntries.filter((e) => isFreshTestSheet(e.name));
      const payload = {
        elapsedSec: Number(elapsedSec.toFixed(1)),
        totals: {
          today: computeTotals(shadowEntries.map((e) => e.today)),
          reader: computeTotals(shadowEntries.map((e) => e.reader)),
          combined: computeTotals(shadowEntries.map((e) => e.combined)),
          combinedAccent: computeTotals(shadowEntries.map((e) => e.combinedAccent)),
          tuningAccentsBefore: sumAccentCounts(tuningEntries.map((e) => e.accentsCombined)),
          tuningAccentsAfter: sumAccentCounts(tuningEntries.map((e) => e.accentsWithPass)),
          regressionAccentsBefore: sumAccentCounts(regressionEntries.map((e) => e.accentsCombined)),
          regressionAccentsAfter: sumAccentCounts(regressionEntries.map((e) => e.accentsWithPass)),
          testAccentsBefore: sumAccentCounts(freshTestEntries.map((e) => e.accentsCombined)),
          testAccentsAfter: sumAccentCounts(freshTestEntries.map((e) => e.accentsWithPass)),
        },
        worseAccent: shadowEntries.filter((e) => isWorse(e.combinedAccent, e.combined)).map((e) => e.name),
        wrongTuning: tuningEntries.flatMap((e) => e.wrongAccentCells),
        wrongRegression: regressionEntries.flatMap((e) => e.wrongAccentCells),
        wrongTest: freshTestEntries.flatMap((e) => e.wrongAccentCells),
        wrongAccentFresh: shadowEntries.filter((e) => isAccentFreshSheet(e.name)).flatMap((e) => e.wrongAccentCells),
        sheets: shadowEntries,
      };
      writeFileSync(READER_SHADOW_OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      console.log(`\nWrote shadow report: ${READER_SHADOW_OUT_PATH}`);
      return;
    }

    const allScores = [...committedScores, ...privateScores];

    console.log('\n' + formatTable(allScores, elapsedSec));
    if (privateEntries.length === 0) {
      console.log('Private sheets: none (e2e/fixtures/private/ is empty).');
    } else {
      console.log(`Private sheets: ${privateScores.length} scored (kept local in e2e/fixtures/private/baseline.local.json).`);
    }

    const committedBaseline = buildBaseline(committedScores);
    const privateBaseline = buildBaseline(privateScores);

    if (WRITE_MODE) {
      mkdirSync(dirname(COMMITTED_BASELINE_PATH), { recursive: true });
      writeFileSync(COMMITTED_BASELINE_PATH, JSON.stringify(committedBaseline, null, 2) + '\n', 'utf8');
      console.log(`Wrote committed baseline: ${COMMITTED_BASELINE_PATH}`);
      if (privateScores.length > 0) {
        mkdirSync(dirname(PRIVATE_BASELINE_PATH), { recursive: true });
        writeFileSync(PRIVATE_BASELINE_PATH, JSON.stringify(privateBaseline, null, 2) + '\n', 'utf8');
        console.log(`Wrote private baseline: ${PRIVATE_BASELINE_PATH}`);
      }
      return;
    }

    if (CHECK_MODE) {
      const committedDiff = compareAgainstBaseline('committed', committedBaseline, COMMITTED_BASELINE_PATH, true);
      const privateDiff = compareAgainstBaseline('private', privateBaseline, PRIVATE_BASELINE_PATH, false);
      const messages = [...committedDiff.messages, ...privateDiff.messages];
      const failures = [...committedDiff.failures, ...privateDiff.failures];

      if (messages.length > 0) {
        console.log('\nBaseline comparison:');
        for (const m of messages) console.log(`  ${m}`);
      } else {
        console.log('\nBaseline check passed: no regressions.');
      }

      expect(failures, failures.join('\n')).toEqual([]);
    }
  });
});
