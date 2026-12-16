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
const unknown = args.filter((a) => a !== '--check' && a !== '--reader');
if (unknown.length > 0) {
  console.error(`Unknown argument(s): ${unknown.join(' ')}. Supported: --check, --reader`);
  process.exit(2);
}
if (check && reader) {
  console.error('Cannot combine --check and --reader.');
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
    },
  },
);

process.exit(result.status ?? 1);
