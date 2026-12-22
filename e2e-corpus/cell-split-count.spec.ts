import { test, expect } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

// Counting only (ADR 0105). Lists every cell the split rule would cut in two on
// the committed sheets. The maker does not use the rule. Each cell below was
// looked at: it holds the two drawings named here. A cell in neither this list
// nor FALSE_SPLITS is a possible false split and fails the test.
const HOLDS_TWO: Record<string, string> = {
  'black-script r1c6': 'FG',
  'black-script r2c1': 'NO',
  'black-script r2c9': 'WX',
  'corpus/accents-script-gabriola r2c4': 'QR',
  'corpus/connected-cursive-2 r1c11': 'KL',
  'corpus/connected-cursive-3 r1c6': 'FG',
  'corpus/connected-cursive-3 r2c10': 'WX',
  'corpus/overlap-italic-parens r6c6': '()',
  'corpus/overlap-italic-parens r7c3': '//',
  'corpus/script-gabriola r2c4': 'QR',
  'corpus/titled-georgia r1c20': 'ab',
  'elegant-calligraphy-sheet r1c6': 'FG',
  'luxury-serif-sheet r1c11': 'KL',
  'luxury-serif-sheet r2c11': 'XY',
  'ornate-serif-sheet r2c9': 'WX',
  'smooth-script-sheet r2c10': 'WX',
};

// False splits: each cell holds one character. The rule stays off because of them.
const FALSE_SPLITS: Record<string, string> = {
  'corpus/split-fresh-heavy-cooper r6c9': '™',
  'corpus/split-fresh-inline-colonna r6c9': '™',
};

const FIXTURES = join(process.cwd(), 'e2e', 'fixtures');

function sheets(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'private' ? [] : sheets(full);
    return ['.png', '.jpg', '.jpeg', '.webp'].includes(extname(e.name).toLowerCase()) ? [full] : [];
  });
}

test('cells the split rule would cut on the committed sheets', async ({ page }) => {
  await page.goto('/make');
  await page.waitForFunction(() => !!(window as unknown as { TracerCore?: unknown }).TracerCore);
  const found: string[] = [];
  for (const path of sheets(FIXTURES)) {
    const ext = extname(path);
    const name = relative(FIXTURES, path.slice(0, -ext.length)).replace(/\\/g, '/');
    const mime = ext.toLowerCase() === '.jpg' ? 'jpeg' : ext.slice(1).toLowerCase();
    const url = `data:image/${mime};base64,${readFileSync(path).toString('base64')}`;
    const hits = await page.evaluate(async (src) => {
      // the dev server serves these paths, so import() must not resolve them here
      const load = (p: string) => import(/* @vite-ignore */ p);
      const { detectGeometry } = await load('/src/lib/maker.ts');
      const { measureCellSplit } = await load('/src/lib/cell-split.ts');
      const img = new Image();
      img.src = src;
      await img.decode();
      const g = detectGeometry(img, false, 0, true);
      const out: { at: string; text: string }[] = [];
      g.rows.forEach((row: { y0: number; y1: number; cells: [number, number][] }, ri: number) => {
        const widths = row.cells.map(([a, b]) => b - a).sort((a, b) => a - b);
        const median = widths[widths.length >> 1];
        row.cells.forEach(([x0, x1], ci) => {
          const w = x1 - x0;
          const h = row.y1 - row.y0;
          const ink = new Uint8Array(w * h);
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) ink[y * w + x] = g.ink.data[((row.y0 + y) * g.ink.w + x0 + x) * 4] === 0 ? 1 : 0;
          }
          const m = measureCellSplit(ink, w, h, median);
          if (m?.split) {
            out.push({
              at: `r${ri + 1}c${ci + 1}`,
              text: `heights ${m.leftHeight.toFixed(2)} ${m.rightHeight.toFixed(2)} overlap ${m.overlap.toFixed(2)} width ${m.widthRatio.toFixed(2)}`,
            });
          }
        });
      });
      return out;
    }, url);
    for (const hit of hits) {
      const key = `${name} ${hit.at}`;
      found.push(key);
      console.log(`${key} holds ${HOLDS_TWO[key] ?? (FALSE_SPLITS[key] ? `${FALSE_SPLITS[key]} (FALSE SPLIT)` : 'NOT REVIEWED')} ${hit.text}`);
    }
  }
  expect(found.sort()).toEqual([...Object.keys(HOLDS_TWO), ...Object.keys(FALSE_SPLITS)].sort());
});
