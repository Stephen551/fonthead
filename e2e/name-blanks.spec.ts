import { test, expect, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

// Naming the blanks in the review grid (ADR 0107). This sheet has nine rows; its
// accent strips are detected as rows of their own, so the grid used to show 12.
const SHEET = 'accents-test-rounded-comic-x';
const COUNTS = [13, 13, 13, 13, 10, 13, 14, 13, 14];

const truthOf = (sheet: string) => readFileSync(`e2e/fixtures/corpus/${sheet}.txt`, 'utf8').trim().split(/\r?\n/);
const TRUTH = truthOf(SHEET);

const list = (page: Page) => page.locator('#maker-charset');
const rows = (page: Page) => page.locator('[data-grid-row]');
const box = (page: Page, row: number, cell: number) => rows(page).nth(row - 1).locator('input').nth(cell - 1);
const nameButton = (page: Page) => page.getByRole('button', { name: 'name the blanks', exact: true });
const blankBuild = (page: Page) => page.getByRole('button', { name: 'build without the blank characters', exact: true });
const lines = async (page: Page) => (await list(page).inputValue()).split('\n');

async function upload(page: Page, sheet = SHEET) {
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles(`e2e/fixtures/corpus/${sheet}.png`);
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
}

test.beforeEach(async ({ page }) => {
  test.setTimeout(240_000);
  await page.addInitScript(() => {
    localStorage.setItem('fh-maker-tour-seen', '1');
    localStorage.setItem('fh-analytics-exclude', '1');
  });
});

test('the grid is open and has one row of boxes for each line of the list', async ({ page }) => {
  await upload(page);
  await expect(rows(page)).toHaveCount(9);
  for (let i = 0; i < 9; i++) await expect(rows(page).nth(i).locator('input')).toHaveCount(COUNTS[i]);
  // Uploading never takes the focus, or a phone would bring up its keyboard.
  await expect(page.locator('[data-grid-row] input:focus')).toHaveCount(0);
  // One build button at a time, and the grid stays shut once folded.
  await expect(blankBuild(page)).toHaveCount(1);
  await page.getByText('Review letters against the sheet', { exact: true }).click();
  await expect(rows(page)).toHaveCount(0);
  await expect(blankBuild(page)).toHaveCount(1);
  await list(page).fill((await list(page).inputValue()).replace('□', 'ó'));
  await expect(rows(page)).toHaveCount(0);
});

test('every blank can be named from the grid alone, and all 116 characters are drawn', async ({ page }) => {
  await upload(page);
  await nameButton(page).click();
  await expect(box(page, 6, 1)).toBeFocused();
  await page.keyboard.type(TRUTH.slice(5).join(''));
  await expect(list(page)).toHaveValue(TRUTH.join('\n'));
  await expect(nameButton(page)).toHaveCount(0);

  const build = page.getByRole('button', { name: 'build with this mapping', exact: true });
  await expect(build).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeHidden();
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  await expect(list(page)).toHaveValue(TRUTH.join('\n'));

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'download otf', exact: true }).click()]);
  const bytes = readFileSync((await download.path())!);
  const ctx: any = { console, Math, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, Float64Array, ArrayBuffer, DataView };
  ctx.self = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(process.cwd(), 'public', 'assets', 'vendor', 'opentype.min.js'), 'utf-8'), ctx);
  const font = ctx.opentype.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const chars = [...TRUTH.join('')];
  expect(chars).toHaveLength(116);
  expect(chars.filter((c) => !(font.charToGlyph(c).index > 0 && font.charToGlyph(c).path.commands.length > 0))).toEqual([]);
});

test('typing moves on, clearing restores the blank, a repeat is refused, and an accent button fills the box', async ({ page }) => {
  await upload(page);
  await box(page, 6, 1).click();
  await page.keyboard.type('ó');
  await expect(box(page, 6, 2)).toBeFocused();
  expect((await lines(page))[5]).toBe('ó' + '□'.repeat(12));

  // A space, an emoji and □ leave the box as it was.
  for (const c of [' ', '😀', '⭐', '□']) {
    await page.keyboard.insertText(c);
    await expect(box(page, 6, 2)).toHaveValue('');
    await expect(box(page, 6, 2)).toBeFocused();
  }

  // Clearing a box, then Backspace in an empty one.
  await box(page, 6, 1).click();
  await page.keyboard.press('Backspace');
  await expect(box(page, 6, 1)).toHaveValue('');
  expect((await lines(page))[5]).toBe('□'.repeat(13));
  await page.keyboard.press('Backspace');
  await expect(box(page, 5, 10)).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(box(page, 6, 1)).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await expect(box(page, 6, 1)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(box(page, 6, 1)).not.toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(box(page, 6, 1)).toBeFocused();

  // A character already in the list is not written and the box keeps the focus.
  await page.keyboard.type('o');
  await expect(rows(page).nth(5).getByText('o is already in your list, in row 4.', { exact: true })).toBeVisible();
  await expect(box(page, 6, 1)).toBeFocused();
  expect((await lines(page))[5]).toBe('□'.repeat(13));

  // An accent button fills the current box and moves on; the button then goes.
  const accents = page.getByRole('group', { name: 'Accented letters' });
  await accents.getByRole('button', { name: 'ó', exact: true }).click();
  await expect(box(page, 6, 1)).toHaveValue('ó');
  await expect(box(page, 6, 2)).toBeFocused();
  await expect(accents.getByRole('button', { name: 'ó', exact: true })).toHaveCount(0);
  await expect(page.getByText(/is already in your list/)).toHaveCount(0);

  // A wrong name can be corrected, and only the first character of a paste is used.
  await box(page, 1, 1).click();
  await page.keyboard.type('?');
  expect((await lines(page))[0]).toBe('?BCDEFGHIJKLM');
  await expect(box(page, 6, 2)).toBeFocused();
  await box(page, 6, 2).evaluate((el) => {
    const data = new DataTransfer();
    data.setData('text', 'òxyz');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  expect((await lines(page))[5]).toBe('óò' + '□'.repeat(11));
});

test('editing the text list updates the grid', async ({ page }) => {
  await upload(page);
  const edited = [...TRUTH.slice(0, 5), 'óòôõöúùûüýÿñ□', ...TRUTH.slice(6)];
  await list(page).fill(edited.join('\n'));
  await expect(page.getByLabel('Row 6, cell 1 maps to ó', { exact: true })).toHaveValue('ó');
  await expect(page.getByLabel('Row 6, cell 13 unassigned', { exact: true })).toHaveValue('');
  // A line that does not fit its pictures has no boxes and says so.
  edited[5] = 'óò';
  await list(page).fill(edited.join('\n'));
  await expect(rows(page).nth(5).locator('input')).toHaveCount(0);
  await expect(page.getByText('This row has 13 drawings and 2 characters in the list. Edit this row in the list above.', { exact: true })).toBeVisible();
  // A different number of lines: pictures only.
  await list(page).fill('ABC\nDEF');
  await expect(page.locator('[data-grid-row] svg').first()).toBeVisible();
  await expect(page.locator('[data-grid-row] input')).toHaveCount(0);
});

test('a composed accent is stored once, when it is finished', async ({ page }) => {
  await upload(page);
  await box(page, 6, 1).click();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: '´', selectionStart: 1, selectionEnd: 1 });
  await expect(box(page, 6, 1)).toHaveValue('´');
  expect((await lines(page))[5]).toBe('□'.repeat(13));
  await cdp.send('Input.insertText', { text: 'é' });
  await expect(box(page, 6, 2)).toBeFocused();
  expect((await lines(page))[5]).toBe('é' + '□'.repeat(12));
  await expect(page.getByText(/is already in your list/)).toHaveCount(0);
});

// Some Android keyboards never commit a letter until the visitor moves on.
test('a letter left in an open composition is stored once and moves on', async ({ page }) => {
  await upload(page);
  await box(page, 6, 1).click();
  const cdp = await page.context().newCDPSession(page);
  const compose = (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  await compose('ñ');
  await expect(box(page, 6, 2)).toBeFocused();
  await expect(box(page, 6, 1)).toHaveValue('ñ');
  await expect(box(page, 6, 2)).toHaveValue('');
  expect((await lines(page))[5]).toBe('ñ' + '□'.repeat(12));
  await compose('ó');
  await expect(box(page, 6, 3)).toBeFocused();
  expect((await lines(page))[5]).toBe('ñó' + '□'.repeat(11));

  // A refused letter does not swallow the one typed after it.
  await compose('o');
  await expect(rows(page).nth(5).getByText('o is already in your list, in row 4.', { exact: true })).toBeVisible();
  await expect(box(page, 6, 3)).toBeFocused();
  await expect(box(page, 6, 3)).toHaveValue('');
  await compose('ô');
  await expect(box(page, 6, 4)).toBeFocused();
  // Nothing arrives late, in the old boxes or the next one.
  await page.waitForTimeout(500);
  await expect(box(page, 6, 4)).toHaveValue('');
  expect((await lines(page))[5]).toBe('ñóô' + '□'.repeat(10));
  await expect(page.getByText(/is already in your list/)).toHaveCount(0);
});

test('at 375 pixels wide the page does not scroll sideways and every box is at least 44 by 44', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await upload(page);
  await expect(page.locator('[data-grid-row] input')).toHaveCount(116);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const small = (l: Locator) => l.evaluateAll((els) => els.filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width < 44 || r.height < 44 || r.left < 0 || r.right > innerWidth || parseFloat(getComputedStyle(e).fontSize) < 16;
  }).length);
  expect(await small(page.locator('[data-grid-row] input'))).toBe(0);
  expect(await small(page.getByRole('group', { name: 'Accented letters' }).getByRole('button'))).toBe(0);
});

test('the boxes stay while a row that starts with Ç is half filled', async ({ page }) => {
  const sheet = 'accents-fresh-sans-arial-z';
  await upload(page, sheet);
  await nameButton(page).click();
  await page.keyboard.type(truthOf(sheet).slice(5).join(''));
  await expect(list(page)).toHaveValue(truthOf(sheet).join('\n'));
});
