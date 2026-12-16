import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { mappingProblems, UNASSIGNED_CHAR } from '../src/lib/maker-checks';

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
const WRITE_MODE = SCORE_MODE === 'write';
const READER_MODE = SCORE_MODE === 'reader';
const CHECK_MODE = SCORE_MODE === 'check' || (!WRITE_MODE && !READER_MODE);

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
      if (alertVisible && statusText !== 'running') return true;

      return false;
    },
    undefined,
    { timeout: 150_000 },
  );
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
  kinds: Array<'known' | 'words' | 'unnamed'>;
  texts: string[];
  detectedRowCount: number;
  groupedRowCount: number;
  loadMs: number;
  readMs: number;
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
  const header = [
    'SHEET'.padEnd(nameW),
    'TRUST'.padEnd(5),
    'TODAY (c/b/w)'.padEnd(colW),
    'READER (c/b/w)'.padEnd(colW),
    'COMBINED (c/b/w)'.padEnd(colW),
    'LOAD'.padStart(6),
    'READ'.padStart(6),
  ].join('  ');
  const rule = '-'.repeat(header.length);
  const lines = [header, rule];
  for (const e of entries) {
    lines.push(
      [
        e.name.padEnd(nameW),
        (e.trusted ? 'yes' : 'no').padEnd(5),
        formatOutcomeBrief(e.today).padEnd(colW),
        formatOutcomeBrief(e.reader).padEnd(colW),
        formatOutcomeBrief(e.combined).padEnd(colW),
        `${e.loadMs}ms`.padStart(6),
        `${e.readMs}ms`.padStart(6),
      ].join('  '),
    );
  }
  lines.push(rule);
  const summarize = (label: string, scores: SheetScore[]) => {
    const t = computeTotals(scores);
    return (
      `${label.padEnd(8)} (${t.sheets} sheets): ` +
      `EXACT=${t.outcomes.EXACT} BLANKS=${t.outcomes.BLANKS} WRONG_FLAGGED=${t.outcomes.WRONG_FLAGGED} WRONG_SILENT=${t.outcomes.WRONG_SILENT} | ` +
      `cells: correct=${t.correct} blank=${t.blank} wrong=${t.wrong}`
    );
  };
  lines.push(summarize('TODAY', entries.map((e) => e.today)));
  lines.push(summarize('READER', entries.map((e) => e.reader)));
  lines.push(summarize('COMBINED', entries.map((e) => e.combined)));

  const loadTimes = entries.map((e) => e.loadMs);
  const readTimes = entries.map((e) => e.readMs);
  const slowestLoad = entries.reduce((a, b) => (b.loadMs > a.loadMs ? b : a), entries[0]);
  const slowestRead = entries.reduce((a, b) => (b.readMs > a.readMs ? b : a), entries[0]);
  if (entries.length > 0) {
    lines.push(
      `TIMING (${elapsedSec.toFixed(1)}s total): ` +
        `load median=${median(loadTimes)}ms slowest=${slowestLoad.loadMs}ms (${slowestLoad.name}) | ` +
        `read median=${median(readTimes)}ms slowest=${slowestRead.readMs}ms (${slowestRead.name})`,
    );
  }

  const better = entries.filter((e) => isImproved(e.combined, e.today));
  const worse = entries.filter((e) => isWorse(e.combined, e.today));
  lines.push('');
  lines.push(`COMBINED better than TODAY (${better.length}):`);
  if (better.length === 0) {
    lines.push('  (none)');
  } else {
    for (const e of better) {
      lines.push(`  ${e.name}: ${formatOutcomeBrief(e.today)} -> ${formatOutcomeBrief(e.combined)}`);
    }
  }
  lines.push(`COMBINED worse than TODAY (${worse.length}):`);
  if (worse.length === 0) {
    lines.push('  (none)');
  } else {
    for (const e of worse) {
      lines.push(`  ${e.name}: ${formatOutcomeBrief(e.today)} -> ${formatOutcomeBrief(e.combined)}`);
    }
  }

  return lines.join('\n');
}

const committedEntries = collectSheets(FIXTURES_DIR, FIXTURES_DIR, false, PRIVATE_DIR);
const privateEntries = collectSheets(PRIVATE_DIR, PRIVATE_DIR, true);
const allEntries = [...committedEntries, ...privateEntries];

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
          kinds: shadow?.kinds ?? [],
          texts: shadow?.texts ?? [],
          detectedRowCount: shadow?.detectedRowCount ?? 0,
          groupedRowCount: shadow?.groupedRowCount ?? 0,
          loadMs: shadow?.loadMs ?? 0,
          readMs: shadow?.readMs ?? 0,
        });
      }
    });
  }

  test('scoreboard report and baseline check', async () => {
    const elapsedSec = (Date.now() - suiteStartMs) / 1000;

    if (READER_MODE) {
      console.log('\n' + formatShadowReport(shadowEntries, elapsedSec));
      mkdirSync(dirname(READER_SHADOW_OUT_PATH), { recursive: true });
      const payload = {
        elapsedSec: Number(elapsedSec.toFixed(1)),
        totals: {
          today: computeTotals(shadowEntries.map((e) => e.today)),
          reader: computeTotals(shadowEntries.map((e) => e.reader)),
          combined: computeTotals(shadowEntries.map((e) => e.combined)),
        },
        better: shadowEntries.filter((e) => isImproved(e.combined, e.today)).map((e) => e.name),
        worse: shadowEntries.filter((e) => isWorse(e.combined, e.today)).map((e) => e.name),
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
