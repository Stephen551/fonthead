import { test, expect, type Page } from '@playwright/test';
import * as fontkitNs from 'fontkit';
import { readFileSync } from 'node:fs';

// Letters drawn in a gray between the maker's two darkness cutoffs used to be
// found on the sheet and then come out empty (ADR 0098).

const fontkit: any = (fontkitNs as any).create ? fontkitNs : (fontkitNs as any).default;

const SHEET_ROWS = [
  'ABCDEFGHIJKLM',
  'NOPQRSTUVWXYZ',
  'abcdefghijklm',
  'nopqrstuvwxyz',
  '0123456789',
  '!?@#$%^&*()-_+=[',
  ']{};:\'",.<>/\\|~`',
];
const FAINT = 'CDEFLMSTUcdeiklmstuy2345';

type LastBuild = { retraced: number; retracedBy: Record<string, number> };

async function upload(page: Page, sheet: string, charset?: string[]) {
  test.setTimeout(180_000);
  await page.addInitScript((rows) => {
    localStorage.setItem('fh-maker-tour-seen', '1');
    localStorage.setItem('fh-analytics-exclude', '1');
    if (rows) localStorage.setItem('fh-gen-charset', JSON.stringify(rows));
    else localStorage.removeItem('fh-gen-charset');
  }, charset ?? null);
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles(`e2e/fixtures/${sheet}.png`);
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  return page.evaluate(() => (window as unknown as { __lastBuild: LastBuild }).__lastBuild);
}

test('letters too light for the fine-detail cutoff get a second try and all build', async ({ page }) => {
  const build = await upload(page, 'faint-letters-115', SHEET_ROWS);
  await expect(page.getByRole('alert').filter({ hasText: 'came out empty' })).toHaveCount(0);
  expect(build.retraced).toBeGreaterThanOrEqual(24);
  for (const c of FAINT) expect(build.retracedBy[c], `${c} needed a later try`).toBeGreaterThanOrEqual(2);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'download otf', exact: true }).click(),
  ]);
  const font = fontkit.create(readFileSync((await download.path())!));
  for (const c of FAINT) {
    expect(font.glyphForCodePoint(c.codePointAt(0)!).path.commands.length, `${c} has an outline`).toBeGreaterThan(0);
  }
});

test('a normal black sheet never uses the second or third try', async ({ page }) => {
  const build = await upload(page, 'black-script');
  expect(build.retraced).toBe(0);
});

test('a character with nothing drawn in its place is reported as empty, with what to do', async ({ page }) => {
  // One character too many for the sixth row: its 16 drawings are cut into 17
  // places, and the place for * lands on blank paper.
  const charset = [...SHEET_ROWS.slice(0, 5), '!?@#$%^&*()-_+=[]', '{};:\'",.<>/\\|'];
  await upload(page, 'faint-letters-060', charset);
  await expect(page.getByRole('alert').filter({ hasText: 'came out empty' })).toHaveText(
    'These characters came out empty: *. They may be too faint on your sheet, or your list may have more characters than that row. Make them darker and upload again, or take them out of the list and build again.',
  );
});
