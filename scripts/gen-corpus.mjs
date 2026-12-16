// Corpus sheet generator: renders tracer-compatible alphabet sheets from
// system faces into e2e/fixtures/corpus/. Each face that exists on this
// machine becomes one committed PNG fixture spanning a typographic class
// (script, calligraphic, marker, blackletter, serif, condensed, mono...).
// The layout mirrors the printable grid / charset guess: 6 rows of
// A-M / N-Z / a-m / n-z / digits / punctuation, white paper, dark ink.
//
// Usage: node scripts/gen-corpus.mjs   (rerun to regenerate; commits decide)
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'e2e/fixtures/corpus';
mkdirSync(OUT, { recursive: true });

// name -> { family, style?, weight? }. Probed at runtime; missing faces skip.
const FACES = {
  'script-gabriola': { family: 'Gabriola' },
  'script-segoe': { family: 'Segoe Script' },
  'script-corsiva': { family: 'Monotype Corsiva' },
  'script-brush': { family: 'Brush Script MT' },
  'marker-inkfree': { family: 'Ink Free' },
  'hand-segoeprint': { family: 'Segoe Print' },
  'rounded-comic': { family: 'Comic Sans MS' },
  'serif-georgia': { family: 'Georgia' },
  'serif-italic-times': { family: 'Times New Roman', style: 'italic' },
  'blackletter-oldenglish': { family: 'Old English Text MT' },
  'condensed-impact': { family: 'Impact' },
  'narrow-arial': { family: 'Arial Narrow' },
  'mono-consolas': { family: 'Consolas' },
  'light-segoe': { family: 'Segoe UI Light', weight: 300 },
};

const ROWS = ['ABCDEFGHIJKLM', 'NOPQRSTUVWXYZ', 'abcdefghijklm', 'nopqrstuvwxyz', '0123456789', ".,!?:;'-&@#"];

// Titled sheets: a title line, a smaller caption line, then the six standard
// ROWS, using faces already in FACES. Truth files mark the two header lines ~.
const TITLED_TITLE = 'My Handwriting Font Alphabet';
const TITLED_CAPTION = 'Letters, Numbers and Punctuation';
const TITLED_FACES = {
  'titled-georgia': FACES['serif-georgia'],
  'titled-script': FACES['script-segoe'],
};
const TITLED_TRUTH = ['~', '~', ...ROWS];

// Accented tuning sheets: the five standard letter and digit rows followed by
// four accented Latin rows, spanning serif, script, hand, and mono faces.
const ACCENT_EXTRA_ROWS = [
  'ÁÀÂÃÄÅÉÈÊËÍÌÎÏ',
  'ÓÒÔÕÖÚÙÛÜÝŸÑÇ',
  'áàâãäåéèêëíìîï',
  'óòôõöúùûüýÿñç',
];
const ACCENT_ROWS = [...ROWS.slice(0, 5), ...ACCENT_EXTRA_ROWS];
const ACCENT_FACES = {
  'accents-serif-georgia': FACES['serif-georgia'],
  'accents-script-gabriola': FACES['script-gabriola'],
  'accents-hand-segoeprint': FACES['hand-segoeprint'],
  'accents-mono-consolas': FACES['mono-consolas'],
};

// Fresh accented test set (Prompt 7 Part C): three faces not used in the tuning
// set, each in Layout X (five standard rows + four accent rows, lowercase before
// capitals) and Layout Y (only those four accent rows, no height reference).
const ACCENT_TEST_EXTRA_ROWS = [
  'óòôõöúùûüýÿñç',
  'áàâãäåéèêëíìîï',
  'ÓÒÔÕÖÚÙÛÜÝŸÑÇ',
  'ÁÀÂÃÄÅÉÈÊËÍÌÎÏ',
];
const ACCENT_TEST_LAYOUT_X = [...ROWS.slice(0, 5), ...ACCENT_TEST_EXTRA_ROWS];
const ACCENT_TEST_LAYOUT_Y = [...ACCENT_TEST_EXTRA_ROWS];
const ACCENT_TEST_FACES = {
  'serif-italic-times': FACES['serif-italic-times'],
  'rounded-comic': FACES['rounded-comic'],
  'light-segoe': FACES['light-segoe'],
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 100, height: 100 } });
await page.setContent('<body></body>');

const results = await page.evaluate(
  async ({
    faces,
    rows,
    titledFaces,
    titleText,
    captionText,
    accentFaces,
    accentRows,
    accentTestFaces,
    accentTestLayoutX,
    accentTestLayoutY,
  }) => {
    const made = {};
    const skipped = [];
    const hasFace = (family) => {
      // probe: a real face measures differently from the generic fallback
      const probeCanvas = document.createElement('canvas');
      const pctx = probeCanvas.getContext('2d');
      const probeStr = 'mWQil10';
      pctx.font = `100px '${family}'`;
      const a = pctx.measureText(probeStr).width;
      pctx.font = `100px serif`;
      const b = pctx.measureText(probeStr).width;
      pctx.font = `100px sans-serif`;
      const c = pctx.measureText(probeStr).width;
      return !(Math.abs(a - b) < 0.5 && Math.abs(a - c) < 0.5);
    };

    const renderSheet = (spec, header, sheetRows = rows, rowH = 265, baselineFrac = 0.62) => {
      const W = 2200;
      const headerH = header ? 390 : 0;
      const top = 70 + headerH;
      const H = top + sheetRows.length * rowH + 40;
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#000000';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      const style = spec.style || 'normal';
      const weight = spec.weight || 700;

      if (header) {
        let titleSize = 120;
        ctx.font = `${style} ${weight} ${titleSize}px '${spec.family}'`;
        const titleW = ctx.measureText(header.title).width || 1;
        if (titleW > W * 0.86) {
          titleSize = Math.floor((titleSize * W * 0.86) / titleW);
          ctx.font = `${style} ${weight} ${titleSize}px '${spec.family}'`;
        }
        ctx.fillText(header.title, W / 2, 185);

        let capSize = 72;
        ctx.font = `normal 400 ${capSize}px sans-serif`;
        const capW = ctx.measureText(header.caption).width || 1;
        if (capW > W * 0.84) {
          capSize = Math.floor((capSize * W * 0.84) / capW);
          ctx.font = `normal 400 ${capSize}px sans-serif`;
        }
        ctx.fillText(header.caption, W / 2, 315);
      }

      sheetRows.forEach((row, r) => {
        const baseline = top + r * rowH + rowH * baselineFrac;
        const n = row.length;
        const cellW = W / n;
        // size the row so its widest glyph leaves a clear slicing gap
        let size = 150;
        ctx.font = `${style} ${weight} ${size}px '${spec.family}'`;
        const widest = Math.max(...[...row].map((ch) => ctx.measureText(ch).width)) || 1;
        const maxGlyphW = cellW * 0.68;
        if (widest > maxGlyphW) {
          size = Math.max(48, Math.floor((size * maxGlyphW) / widest));
          ctx.font = `${style} ${weight} ${size}px '${spec.family}'`;
        }
        for (let i = 0; i < n; i++) {
          ctx.fillText(row[i], i * cellW + cellW / 2, baseline);
        }
      });
      return canvas.toDataURL('image/png').split(',')[1];
    };

    for (const [name, spec] of Object.entries(faces)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      made[name] = renderSheet(spec, null);
    }
    const madeTitled = {};
    for (const [name, spec] of Object.entries(titledFaces)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      madeTitled[name] = renderSheet(spec, { title: titleText, caption: captionText });
    }
    const madeAccents = {};
    for (const [name, spec] of Object.entries(accentFaces)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      madeAccents[name] = renderSheet(spec, null, accentRows, 300, 0.68);
    }
    const madeAccentTests = {};
    for (const [faceKey, spec] of Object.entries(accentTestFaces)) {
      if (!hasFace(spec.family)) {
        skipped.push(`accents-test-${faceKey}`);
        continue;
      }
      madeAccentTests[`accents-test-${faceKey}-x`] = {
        b64: renderSheet(spec, null, accentTestLayoutX, 300, 0.68),
        truth: accentTestLayoutX,
      };
      madeAccentTests[`accents-test-${faceKey}-y`] = {
        b64: renderSheet(spec, null, accentTestLayoutY, 300, 0.68),
        truth: accentTestLayoutY,
      };
    }
    return { made, madeTitled, madeAccents, madeAccentTests, skipped };
  },
  {
    faces: FACES,
    rows: ROWS,
    titledFaces: TITLED_FACES,
    titleText: TITLED_TITLE,
    captionText: TITLED_CAPTION,
    accentFaces: ACCENT_FACES,
    accentRows: ACCENT_ROWS,
    accentTestFaces: ACCENT_TEST_FACES,
    accentTestLayoutX: ACCENT_TEST_LAYOUT_X,
    accentTestLayoutY: ACCENT_TEST_LAYOUT_Y,
  },
);

const titledOnly = process.argv.includes('--titled-only');
const accentsOnly = process.argv.includes('--accents-only');
const accentsTestOnly = process.argv.includes('--accents-test-only');
const anySubset = titledOnly || accentsOnly || accentsTestOnly;
const written = [];
if (!anySubset) {
  for (const [name, b64] of Object.entries(results.made)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(b64, 'base64'));
    written.push(name);
  }
}
if (!anySubset || titledOnly) {
  for (const [name, b64] of Object.entries(results.madeTitled)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, TITLED_TRUTH.join('\n') + '\n', 'utf8');
    written.push(name);
  }
}
if (!anySubset || accentsOnly) {
  for (const [name, b64] of Object.entries(results.madeAccents)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, ACCENT_ROWS.join('\n') + '\n', 'utf8');
    written.push(name);
  }
}
if (!anySubset || accentsTestOnly) {
  for (const [name, entry] of Object.entries(results.madeAccentTests)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(entry.b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, entry.truth.join('\n') + '\n', 'utf8');
    written.push(name);
  }
}
console.log(`written: ${written.join(', ')}`);
if (results.skipped.length) console.log(`skipped (face not installed): ${results.skipped.join(', ')}`);
await browser.close();
