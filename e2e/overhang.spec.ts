import { test, expect, type Page } from '@playwright/test';
import { openFont } from './pair-gap';

// Skip the maker onboarding modal so it does not block the flow. This spec tests
// the flourish-overhang path on a chancery (script) sheet, so disable connect
// auto-detect or the sheet would auto-connect and the overhang toggle would be
// off-limits.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('fh-maker-tour-seen', '1');
      localStorage.setItem('fh-test-no-autoconnect', '1');
    } catch {
      /* private mode */
    }
  });
});

// The flourish-overhang toggle, on the real sheet that exposed the bug: a
// chancery italic whose swash tails ride inside bbox-derived advances as dead
// air ("H and mad e S pacin g"). With the toggle on, advances come from the
// dense letter body and the tails overhang the neighbor (negative bearings).

async function downloadOtf(page: Page, to: string): Promise<string> {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'download otf' }).click(),
  ]);
  const p = test.info().outputPath(to);
  await download.saveAs(p);
  return p;
}

test('flourish overhang fits a chancery sheet on body advances by default', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/make');

  // the default build carries the overhang fit
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/chancery-sheet.png');
  await expect(page.getByRole('button', { name: 'download otf' })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText('7 rows · 13 cells in row 1')).toBeVisible();
  const onPath = await downloadOtf(page, 'on.otf');

  // switch it off, rebuild: the historical bbox advances
  await page.getByRole('button', { name: /advanced/ }).click();
  await page.getByRole('button', { name: /flourish overhang/ }).click();
  await page.evaluate(() => {
    (window as unknown as { __b0?: unknown; __lastBuild?: unknown }).__b0 = (window as unknown as { __lastBuild?: unknown }).__lastBuild;
  });
  await page.getByRole('button', { name: 'rebuild with these settings' }).click();
  await page.waitForFunction(
    () => {
      const w = window as unknown as { __b0?: unknown; __lastBuild?: unknown };
      return w.__lastBuild !== w.__b0;
    },
    undefined,
    { timeout: 120_000 },
  );
  await expect(page.getByRole('button', { name: 'download otf' })).toBeEnabled({ timeout: 15_000 });
  const offPath = await downloadOtf(page, 'off.otf');

  // Since ADR 0108 a leaning sheet is spaced with its letters stood upright, so
  // this checks what a reader sees in the downloaded font, not single widths.
  const onFont = openFont(onPath), offFont = openFont(offPath);
  // capitals and digits never lie on top of each other
  for (const pair of ['TH', 'HE', 'EN', 'ND', 'NG', 'AV', 'VA', 'Wa', 'To', 'Ch', 'Gh', '12', '23', '34', '56', '78', '89']) {
    expect(onFont.gap(pair), pair).toBeGreaterThan(0);
  }
  // a script face gets the wider word space so swash overhangs cannot eat
  // word breaks (0.38em vs the 0.28em default)
  expect(onFont.width(' ')).toBe(380);
  // r followed by n stays wider than an m
  expect(onFont.inkWidth('rn')).toBeGreaterThan(onFont.inkWidth('m') * 1.1);
  // and the swash tails still leave no dead air: text sets tighter than with
  // the overhang off
  expect(onFont.width('Handmade Spacing')).toBeLessThan(offFont.width('Handmade Spacing'));
});
