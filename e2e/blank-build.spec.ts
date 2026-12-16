import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

function parseOtf(bytes: Buffer): any {
  const ctx: any = { console, Math, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, Float64Array, ArrayBuffer, DataView };
  ctx.self = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    readFileSync(join(process.cwd(), 'public', 'assets', 'vendor', 'opentype.min.js'), 'utf-8'),
    ctx,
    { filename: 'opentype.min.js' },
  );
  return ctx.opentype.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

async function downloadOtfFont(page: import('@playwright/test').Page): Promise<any> {
  const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
  await page.getByRole('button', { name: 'download otf', exact: true }).click();
  const download = await downloadPromise;
  const path = await download.path();
  expect(path).toBeTruthy();
  return parseOtf(readFileSync(path!));
}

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

test('1. accents-serif-georgia builds automatically with 54 blanks left out and no U+25A1 glyph', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/accents-serif-georgia.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });

  await expect(
    page.getByText(
      'Built with 62 characters. 54 characters are not named yet and were left out. Replace each □ in the list and build again to add them.',
    ),
  ).toBeVisible();

  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toBeVisible();
  await expect(charsetAlert).toContainText('Replace each □ with the character shown in that cell.');

  const blankBtn = page.getByRole('button', { name: 'build without the blank characters', exact: true });
  await expect(blankBtn).toBeEnabled();

  const font = await downloadOtfFont(page);
  expect(font.charToGlyph('A').index).toBeGreaterThan(0);
  expect(font.charToGlyph('z').index).toBeGreaterThan(0);
  expect(font.charToGlyph('\u25a1').index).toBe(0);
});

test('2. replacing every □ with the truth rows and rebuilding adds Á to the font', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/accents-serif-georgia.png');

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });

  const truth = readFileSync('e2e/fixtures/corpus/accents-serif-georgia.txt', 'utf8').trim();
  await page.locator('#maker-charset').fill(truth);

  const rebuildBtn = page.getByRole('button', { name: 'build with this mapping', exact: true });
  await expect(rebuildBtn).toBeEnabled();
  await rebuildBtn.click();

  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  await expect(page.getByText(/not named yet and .* left out/)).toHaveCount(0);

  const font = await downloadOtfFont(page);
  expect(font.charToGlyph('Á').index).toBeGreaterThan(0);
});

test('3. accents-only sheet (extended-latin-sheet) behaves identically to today', async ({ page }) => {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/extended-latin-sheet.png');

  await page.waitForFunction(
    () => {
      const downloadVisible = Array.from(document.querySelectorAll('button')).some(
        (b) => b.textContent?.trim() === 'download otf' && (b as HTMLElement).offsetParent !== null,
      );
      const progress = document.querySelector('[role="status"][aria-label="Build progress"]');
      const statusText = progress?.querySelector('div span:last-child')?.textContent?.trim() ?? '';
      const alert = document.getElementById('maker-charset')?.parentElement?.querySelector('[role="alert"]') as HTMLElement | null;
      return downloadVisible || (!!alert && alert.offsetParent !== null && statusText === 'idle');
    },
    undefined,
    { timeout: 150_000 },
  );

  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toBeVisible();
  await expect(charsetAlert).toContainText('Replace each □');

  const downloadVisible = await page.getByRole('button', { name: 'download otf', exact: true }).isVisible();
  const charsetLines = (await page.locator('#maker-charset').inputValue()).split(/\r?\n/).filter(Boolean);
  const blankCount = [...charsetLines.join('')].filter((c) => c === '□').length;
  const namedCount = [...charsetLines.join('')].filter((c) => c !== '□').length;
  console.log(`TEST3_ACCENTS_ONLY: downloadVisible=${downloadVisible} rows=${charsetLines.length} named=${namedCount} blank=${blankCount}`);
});

test('4. a color build with a □ in the list is still blocked', async ({ page }) => {
  await page.goto('/make');
  await page.getByRole('button', { name: 'color · flat', exact: true }).click();
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/accents-serif-georgia.png');

  await page.waitForFunction(
    () => {
      const progress = document.querySelector('[role="status"][aria-label="Build progress"]');
      const statusText = progress?.querySelector('div span:last-child')?.textContent?.trim() ?? '';
      const alert = document.getElementById('maker-charset')?.parentElement?.querySelector('[role="alert"]') as HTMLElement | null;
      return !!alert && alert.offsetParent !== null && statusText === 'idle';
    },
    undefined,
    { timeout: 60_000 },
  );

  const charsetAlert = page.locator('#maker-charset').locator('..').locator('[role="alert"]');
  await expect(charsetAlert).toBeVisible();
  await expect(charsetAlert).toContainText('Replace each □ with the character shown in that cell.');

  const buildBtn = page.getByRole('button', { name: 'build with this mapping', exact: true });
  await expect(buildBtn).toBeVisible();
  await expect(buildBtn).toBeDisabled();
  await expect(page.getByRole('button', { name: 'build without the blank characters', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toHaveCount(0);
});
