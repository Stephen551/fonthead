import { test, expect } from '@playwright/test';
import { MARK_PRESET_ROWS } from '../src/lib/charsets';
import { guessCharsetFromRows } from '../src/lib/maker';

const SIX_STANDARD_ROWS = [
  'ABCDEFGHIJKLM',
  'NOPQRSTUVWXYZ',
  'abcdefghijklm',
  'nopqrstuvwxyz',
  '0123456789',
  ".,!?:;'-&@#",
];

test.beforeEach(async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('fh-maker-tour-seen', '1');
      localStorage.setItem('fh-analytics-exclude', '1');
      localStorage.removeItem('fh-gen-charset');
      localStorage.removeItem('fh-gen-charset-supplement');
      localStorage.removeItem('fh-test-reader-shadow');
    } catch {
      /* private mode */
    }
  });
});

test('titled-georgia leaves out title/caption rows, names all six standard rows, and builds cleanly', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/titled-georgia.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  await expect(page.locator('#maker-charset')).toHaveValue(SIX_STANDARD_ROWS.join('\n'));
  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toHaveCount(0);
  const notice = page.locator('#maker-charset').locator('..').locator('p[role="status"]');
  await expect(notice).toContainText(/left out \d+ rows? of text that (?:is|are) not characters/i);
});

test('black-script without a preset names all six MARK_PRESET_ROWS and builds', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/black-script.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  await expect(page.locator('#maker-charset')).toHaveValue(MARK_PRESET_ROWS.join('\n'));
});

test('when /reader/ requests fail, black-script falls back to guessCharsetFromRows and still builds', async ({ page }) => {
  await page.route('**/reader/**', (route) => route.abort('failed'));
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/black-script.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  const expected = guessCharsetFromRows([13, 13, 13, 13, 10, 12]);
  await expect(page.locator('#maker-charset')).toHaveValue(expected.join('\n'));
});

test('a trusted sheet (corpus/mono-consolas) never requests anything under /reader/', async ({ page }) => {
  const readerRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/reader/')) readerRequests.push(req.url());
  });

  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/mono-consolas.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  expect(readerRequests).toEqual([]);
});

test('logo-title leaves out the one-word logo and the caption above the first row, and builds', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/logo-title-condensed-impact.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  await expect(page.locator('#maker-charset')).toHaveValue(SIX_STANDARD_ROWS.join('\n'));
  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toHaveCount(0);
  const notice = page.locator('#maker-charset').locator('..').locator('p[role="status"]');
  await expect(notice).toContainText('left out 2 rows of text that are not characters');
});
