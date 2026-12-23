import { test, expect, type Page } from '@playwright/test';
import { openFont } from './pair-gap';

// Leaning and script alphabets are spaced with their letters stood upright
// (ADR 0108), so letters no longer lie on top of each other.

test.beforeEach(async ({ page }) => {
  test.setTimeout(240_000);
  await page.addInitScript(() => {
    localStorage.setItem('fh-maker-tour-seen', '1');
    localStorage.setItem('fh-analytics-exclude', '1');
    localStorage.setItem('fh-test-no-autoconnect', '1');
  });
});

async function build(page: Page, sheet: string) {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles(sheet);
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
}

async function download(page: Page, name: string) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'download otf', exact: true }).click()]);
  const path = test.info().outputPath(name);
  await file.saveAs(path);
  return openFont(path);
}

const leaning = (page: Page) => page.evaluate(() => (window as unknown as { __lastLean?: { degrees: number } | null }).__lastLean);

for (const sheet of ['chancery-sheet', 'elegant-script']) {
  test(`capitals and digits do not overlap on ${sheet}`, async ({ page }) => {
    await build(page, `e2e/fixtures/${sheet}.png`);
    expect((await leaning(page))?.degrees).toBeGreaterThan(5);
    const font = await download(page, `${sheet}.otf`);
    for (const word of ['END', 'NG', 'TH', '12']) {
      const letters = Array.from(word);
      for (let i = 1; i < letters.length; i++) {
        const pair = letters[i - 1] + letters[i];
        expect(font.gap(pair), pair).toBeGreaterThan(0);
      }
    }
    // r followed by n does not close into an m
    expect(font.inkWidth('rn')).toBeGreaterThan(font.inkWidth('m') * 1.1);
  });
}

test('a leaning sheet shows no spacing warning and keeps the wide word space', async ({ page }) => {
  await build(page, 'e2e/fixtures/chancery-sheet.png');
  expect((await leaning(page))?.degrees).toBeGreaterThan(5);
  // the publish checks have rendered, so a missing warning means there is none
  await expect(page.getByText('I checked that each assigned key matches its letter on the sheet.')).toBeVisible();
  await expect(page.getByText(/Spacing needs attention/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'use safe spacing', exact: true })).toHaveCount(0);
  const font = await download(page, 'chancery-space.otf');
  expect(font.width(' ')).toBe(380);
});

test('the spacing slider widens a leaning alphabet', async ({ page }) => {
  await build(page, 'e2e/fixtures/chancery-sheet.png');
  await page.getByRole('button', { name: /advanced/ }).click();
  const widths: number[] = [];
  for (const pct of ['2', '8']) {
    await page.evaluate(() => {
      const w = window as unknown as { __before?: unknown; __lastBuild?: unknown };
      w.__before = w.__lastBuild;
    });
    await page.getByRole('slider', { name: 'spacing', exact: true }).fill(pct);
    await page.getByRole('button', { name: 'rebuild with these settings' }).click();
    await page.waitForFunction(() => {
      const w = window as unknown as { __before?: unknown; __lastBuild?: unknown };
      return w.__lastBuild !== w.__before;
    }, undefined, { timeout: 120_000 });
    await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeEnabled();
    widths.push((await download(page, `chancery-${pct}.otf`)).width('minimum'));
  }
  expect(widths[1]).toBeGreaterThan(widths[0] * 1.1);
});

// The same sheet built before the leaning work, at commit 6e9d1a3.
const ARIAL_WIDTHS: Record<string, number[]> = {
  ABCDEFGHIJKLMNOPQRSTUVWXYZ: [790, 679, 702, 679, 626, 567, 746, 655, 227, 536, 723, 584, 768, 578, 686, 559, 706, 639, 588, 574, 579, 659, 897, 655, 659, 589],
  abcdefghijklmnopqrstuvwxyz: [532, 552, 535, 556, 528, 409, 553, 521, 211, 316, 523, 210, 791, 585, 646, 621, 616, 433, 595, 405, 583, 646, 899, 647, 640, 572],
  '0123456789 ': [582, 425, 601, 595, 637, 602, 596, 589, 592, 599, 280],
};

test('an upright sheet builds the same font as before', async ({ page }) => {
  await build(page, 'e2e/fixtures/corpus/symbols-fresh3-sans-arial.png');
  expect(await leaning(page)).toBeNull();
  const font = await download(page, 'arial.otf');
  // Within 2 units, so another machine's image decoding does not fail it.
  for (const [chars, widths] of Object.entries(ARIAL_WIDTHS)) {
    Array.from(chars).forEach((c, i) => expect(Math.abs(font.width(c) - widths[i]), c).toBeLessThanOrEqual(2));
  }
  // and the engine's own kerning still runs
  expect(Math.abs(font.width('To AVATAR Way Ta Yo') - 9700)).toBeLessThanOrEqual(38);
  expect(Math.abs(font.width('To AVATAR Way Ta Yo', false) - 11062)).toBeLessThanOrEqual(38);
});
