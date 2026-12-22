// Runner for the charset naming scoreboard.
// Usage:
//   npm run score:charset              (score all sheets and write baselines)
//   npm run score:charset -- --check   (score all sheets and fail on regressions)
//   npm run score:charset:reader       (score TODAY vs READER vs COMBINED in shadow mode)
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const check = args.includes('--check');
const reader = args.includes('--reader');
const tuning = args.includes('--tuning');
const regression = args.includes('--regression');
const freshTest = args.includes('--fresh-test');
const accentsFresh = args.includes('--accents-fresh');
const symbolsTuning = args.includes('--symbols-tuning');
const symbolsTest = args.includes('--symbols-test');
const symbolsFresh = args.includes('--symbols-fresh');
const symbolsFresh2 = args.includes('--symbols-fresh2');
const symbolsFresh3 = args.includes('--symbols-fresh3');
const knownFlags = new Set(['--check', '--reader', '--tuning', '--regression', '--fresh-test', '--accents-fresh', '--symbols-tuning', '--symbols-test', '--symbols-fresh', '--symbols-fresh2', '--symbols-fresh3']);
const unknown = args.filter((a) => !knownFlags.has(a));
if (unknown.length > 0) {
  console.error(`Unknown argument(s): ${unknown.join(' ')}. Supported: --check, --reader, --tuning, --regression, --fresh-test, --accents-fresh, --symbols-tuning, --symbols-test, --symbols-fresh, --symbols-fresh2, --symbols-fresh3`);
  process.exit(2);
}
if (check && reader) {
  console.error('Cannot combine --check and --reader.');
  process.exit(2);
}
const filterFlags = [tuning ? 'tuning' : '', regression ? 'regression' : '', freshTest ? 'fresh-test' : '', accentsFresh ? 'accents-fresh' : '', symbolsTuning ? 'symbols-tuning' : '', symbolsTest ? 'symbols-test' : '', symbolsFresh ? 'symbols-fresh' : '', symbolsFresh2 ? 'symbols-fresh2' : '', symbolsFresh3 ? 'symbols-fresh3' : ''].filter(Boolean);
if (filterFlags.length > 0 && !reader) {
  console.error('Filter flags can only be used with --reader.');
  process.exit(2);
}

const mode = reader ? 'reader' : check ? 'check' : 'write';
const playwrightCli = resolve('node_modules/@playwright/test/cli.js');
const result = spawnSync(
  process.execPath,
  [playwrightCli, 'test', '-c', 'playwright.corpus.config.ts', 'e2e-corpus/charset-score.spec.ts'],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      CHARSET_SCORE_MODE: mode,
      CHARSET_SCORE_FILTER: filterFlags.join(','),
    },
  },
);

process.exit(result.status ?? 1);
