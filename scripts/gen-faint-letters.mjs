// Faint-letter sheet generator: the same seven-row alphabet sheet drawn twice,
// with a set of its letters and digits in gray and everything else in black.
// The maker reads a sheet through two darkness cutoffs (128 to find the cells,
// 104 to redraw them at high detail), so gray 115 sits between the two and
// gray 60 sits under both. See ADR 0098.
//
// The PNG files are committed, so the tests never depend on installed fonts.
//
// Usage: node scripts/gen-faint-letters.mjs   (rerun to regenerate; commits decide)
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const OUT = 'e2e/fixtures';
const FACE = { family: 'Arial', weight: 700 };
const W = 1774;
const H = 887;
const ROWS = [
  'ABCDEFGHIJKLM',
  'NOPQRSTUVWXYZ',
  'abcdefghijklm',
  'nopqrstuvwxyz',
  '0123456789',
  '!?@#$%^&*()-_+=[',
  ']{};:\'",.<>/\\|~`',
];
const FAINT = 'CDEFLMSTUcdeiklmstuy2345';
const SHEETS = { 'faint-letters-115': 115, 'faint-letters-060': 60 };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 100, height: 100 } });
await page.setContent('<body></body>');

const made = await page.evaluate(
  ({ face, W, H, rows, faint, sheets }) => {
    const probe = document.createElement('canvas').getContext('2d');
    const widthOf = (font) => {
      probe.font = font;
      return probe.measureText('mWQil10').width;
    };
    const faceWidth = widthOf(`100px '${face.family}', monospace`);
    if (Math.abs(faceWidth - widthOf('100px monospace')) < 0.5) return null;

    const out = {};
    for (const [name, gray] of Object.entries(sheets)) {
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.font = `${face.weight} 84px '${face.family}'`;
      const rowH = H / rows.length;
      rows.forEach((row, r) => {
        const cellW = W / row.length;
        for (let i = 0; i < row.length; i++) {
          ctx.fillStyle = faint.includes(row[i]) ? `rgb(${gray}, ${gray}, ${gray})` : '#000000';
          ctx.fillText(row[i], i * cellW + cellW / 2, r * rowH + rowH * 0.74);
        }
      });
      out[name] = canvas.toDataURL('image/png').split(',')[1];
    }
    return out;
  },
  { face: FACE, W, H, rows: ROWS, faint: FAINT, sheets: SHEETS },
);

await browser.close();
if (!made) {
  console.error(`face not installed: ${FACE.family}`);
  process.exit(1);
}
for (const [name, b64] of Object.entries(made)) {
  writeFileSync(`${OUT}/${name}.png`, Buffer.from(b64, 'base64'));
}
console.log(`written: ${Object.keys(made).join(', ')}`);
