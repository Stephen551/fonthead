import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { UNASSIGNED_CHAR } from '../src/lib/maker-checks';

const ROOT = process.cwd();
const FIXTURES_DIR = join(ROOT, 'e2e', 'fixtures');
const PRIVATE_DIR = join(FIXTURES_DIR, 'private');
const COMMITTED_BASELINE_PATH = join(ROOT, 'e2e-corpus', 'charset-baseline.json');
const PRIVATE_BASELINE_PATH = join(PRIVATE_DIR, 'baseline.local.json');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

// Only `npm run score:charset` (without --check) sets CHARSET_SCORE_MODE=write.
// Every other invocation (including `--check` and `npm run test:corpus`) runs
// read-only and never rewrites a baseline file.
const WRITE_MODE = process.env.CHARSET_SCORE_MODE === 'write';
const CHECK_MODE = process.env.CHARSET_SCORE_MODE === 'check' || !WRITE_MODE;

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

const committedEntries = collectSheets(FIXTURES_DIR, FIXTURES_DIR, false, PRIVATE_DIR);
const privateEntries = collectSheets(PRIVATE_DIR, PRIVATE_DIR, true);
const allEntries = [...committedEntries, ...privateEntries];

const committedScores: SheetScore[] = [];
const privateScores: SheetScore[] = [];
const suiteStartMs = Date.now();

test.describe.serial('charset naming scoreboard', () => {
  for (const entry of allEntries) {
    test(`score: ${entry.name}`, async ({ page }) => {
      await page.addInitScript(() => {
        try {
          localStorage.setItem('fh-maker-tour-seen', '1');
          localStorage.setItem('fh-analytics-exclude', '1');
          localStorage.removeItem('fh-gen-charset');
          localStorage.removeItem('fh-gen-charset-supplement');
        } catch {
          /* private mode */
        }
      });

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
    });
  }

  test('scoreboard report and baseline check', async () => {
    const elapsedSec = (Date.now() - suiteStartMs) / 1000;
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
