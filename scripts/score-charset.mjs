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
const unknown = args.filter((a) => a !== '--check' && a !== '--reader' && a !== '--tuning');
if (unknown.length > 0) {
  console.error(`Unknown argument(s): ${unknown.join(' ')}. Supported: --check, --reader, --tuning`);
  process.exit(2);
}
if (check && reader) {
  console.error('Cannot combine --check and --reader.');
  process.exit(2);
}
if (tuning && !reader) {
  console.error('--tuning can only be used with --reader.');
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
      CHARSET_SCORE_FILTER: tuning ? 'tuning' : '',
    },
  },
);

process.exit(result.status ?? 1);
