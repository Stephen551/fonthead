import { test, expect } from '@playwright/test';

const GUARD_ALERT =
  'This sheet does not look like the rows Fonthead guessed. Check the list against your sheet, then build.';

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

test('1. accents-test-light-segoe-y holds on upload with the contradiction alert, button stays enabled, and pressing it builds', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/accents-test-light-segoe-y.png');

  await page.waitForFunction(
    () => {
      const progress = document.querySelector('[role="status"][aria-label="Build progress"]');
      const statusText = progress?.querySelector('div span:last-child')?.textContent?.trim() ?? '';
      const alert = document.getElementById('maker-charset')?.parentElement?.querySelector('[role="alert"]') as HTMLElement | null;
      return !!alert && alert.offsetParent !== null && statusText === 'idle';
    },
    undefined,
    { timeout: 150_000 },
  );

  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toBeVisible();
  await expect(charsetAlert).toHaveText(GUARD_ALERT);
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toHaveCount(0);

  const buildBtn = page.getByRole('button', { name: 'build with this mapping', exact: true });
  await expect(buildBtn).toBeVisible();
  await expect(buildBtn).toBeEnabled();

  await buildBtn.click();
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  await expect(charsetAlert).toHaveCount(0);
});

test('2. a trusted sheet (corpus/mono-consolas) builds on upload with no contradiction alert', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/mono-consolas.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toHaveCount(0);
});

test('3. black-script (reader result used) builds on upload with no contradiction alert', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/black-script.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toHaveCount(0);
});

test('4. when /reader/ requests fail, accents-test-light-segoe-y behaves like master with no contradiction alert', async ({ page }) => {
  await page.route('**/reader/**', (route) => route.abort('failed'));
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/accents-test-light-segoe-y.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toHaveCount(0);
});
