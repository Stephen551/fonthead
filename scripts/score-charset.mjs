// Runner for the charset naming scoreboard.
// Usage:
//   npm run score:charset              (score all sheets and write baselines)
//   npm run score:charset -- --check   (score all sheets and fail on regressions)
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const check = args.includes('--check');
const unknown = args.filter((a) => a !== '--check');
if (unknown.length > 0) {
  console.error(`Unknown argument(s): ${unknown.join(' ')}. Supported: --check`);
  process.exit(2);
}

const playwrightCli = resolve('node_modules/@playwright/test/cli.js');
const result = spawnSync(
  process.execPath,
  [playwrightCli, 'test', '-c', 'playwright.corpus.config.ts', 'e2e-corpus/charset-score.spec.ts'],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      CHARSET_SCORE_MODE: check ? 'check' : 'write',
    },
  },
);

process.exit(result.status ?? 1);
