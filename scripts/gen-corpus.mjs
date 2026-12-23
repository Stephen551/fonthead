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
  'sans-verdana': { family: 'Verdana' },
  'mono-courier': { family: 'Courier New' },
  'serif-cambria': { family: 'Cambria' },
  'sans-arial': { family: 'Arial' },
  'sans-calibri': { family: 'Calibri' },
  'sans-tahoma': { family: 'Tahoma' },
  'sans-trebuchet': { family: 'Trebuchet MS' },
  'serif-palatino': { family: 'Palatino Linotype' },
  'geometric-centurygothic': { family: 'Century Gothic' },
  'mono-lucida': { family: 'Lucida Console' },
  'gothic-franklin': { family: 'Franklin Gothic Medium' },
  'hand-lucida': { family: 'Lucida Handwriting' },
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

// Logo-titled sheets: one large word at twice the size of the first row, a small
// caption close under it and close above the first row, then the six standard
// ROWS. Unlike the titled sheets, the one word has too few repeated letters for
// the words rule, and the caption sits near enough to the first row to look like
// a band of accent marks.
const LOGO_TITLE = 'SKYLARK';
const LOGO_CAPTION = 'FONT SPECIMEN SHEET';
const LOGO_FACES = {
  'logo-title-condensed-impact': FACES['condensed-impact'],
  'logo-title-serif-georgia': FACES['serif-georgia'],
};
const LOGO_TRUTH = ['~', '~', ...ROWS];

// Symbol tuning sheets: the five standard letter and digit rows, then two symbol
// rows in an order no known row uses.
const SYMBOL_ROWS = [...ROWS.slice(0, 5), '.,:;!?\'"()[]{}', '@#$%^&*+-=_/\\|<>'];
const SYMBOL_FACES = {
  'symbols-serif-georgia': FACES['serif-georgia'],
  'symbols-hand-segoeprint': FACES['hand-segoeprint'],
  'symbols-mono-consolas': FACES['mono-consolas'],
};

// Fresh symbol test set: three faces not used for tuning, the same 30 symbols in
// another order, split 12 and 18. Committed before it was scored (ADR 0097).
const SYMBOL_TEST_ROWS = [...ROWS.slice(0, 5), '&{?/;]*"<=@,', "$|)-.}^!_>(#'+\\:[%"];
const SYMBOL_TEST_FACES = {
  'symbols-test-light-segoe': FACES['light-segoe'],
  'symbols-test-rounded-comic': FACES['rounded-comic'],
  'symbols-test-serif-italic-times': FACES['serif-italic-times'],
};

// Second fresh symbol test set (ADR 0099): three faces no other symbols-* sheet
// uses, with each look-alike pair split across the two rows. Committed before
// the shape check was run on it.
const SYMBOL_FRESH_ROWS = [...ROWS.slice(0, 5), ';_"}#.>/!*(=$[\\', ":-'{@,<|?^)+%]&"];
const SYMBOL_FRESH_FACES = {
  'symbols-fresh-narrow-arial': FACES['narrow-arial'],
  'symbols-fresh-marker-inkfree': FACES['marker-inkfree'],
  'symbols-fresh-condensed-impact': FACES['condensed-impact'],
};

// Fresh symbol test set 2 (ADR 0100): all 32 ASCII symbols, including ` and ~,
// in an order fixed by the owner so it is not chosen to suit the rules.
// Committed before the guarded set was run on it.
const SYMBOL_FRESH2_ROWS = [...ROWS.slice(0, 5), "|?.)#;_{'+>\\&[~$", ',(!:-@/"}*`<]=^%'];
const SYMBOL_FRESH2_FACES = {
  'symbols-fresh2-script-segoe': FACES['script-segoe'],
  'symbols-fresh2-sans-verdana': FACES['sans-verdana'],
  'symbols-fresh2-mono-courier': FACES['mono-courier'],
  'symbols-fresh2-serif-cambria': FACES['serif-cambria'],
};

// Fresh symbol test set 3 (ADR 0101): all 32 ASCII symbols on ten faces, in an
// order fixed by the owner so it is not chosen to suit the rules. Committed
// before the two new conditions were run on it.
const SYMBOL_FRESH3_ROWS = [...ROWS.slice(0, 5), '-")~|%:[,>^\'{!_&', ';(`/.]@*\\}#<+?$='];
const SYMBOL_FRESH3_FACES = {
  'symbols-fresh3-sans-arial': FACES['sans-arial'],
  'symbols-fresh3-sans-calibri': FACES['sans-calibri'],
  'symbols-fresh3-sans-tahoma': FACES['sans-tahoma'],
  'symbols-fresh3-sans-trebuchet': FACES['sans-trebuchet'],
  'symbols-fresh3-serif-palatino': FACES['serif-palatino'],
  'symbols-fresh3-geometric-centurygothic': FACES['geometric-centurygothic'],
  'symbols-fresh3-mono-lucida': FACES['mono-lucida'],
  'symbols-fresh3-gothic-franklin': FACES['gothic-franklin'],
  'symbols-fresh3-script-corsiva': FACES['script-corsiva'],
  'symbols-fresh3-hand-lucida': FACES['hand-lucida'],
};

// Overlapping pair sheet (ADR 0105): an italic face with two pairs drawn so close
// that they share columns without touching, so no straight cut separates them.
// A slash and a backslash lean opposite ways and touch before they share a
// column, so the second pair is two slashes.
const OVERLAP_ROWS = [...ROWS.slice(0, 5), '.,:;!()\'"-', '|*//[]?+'];
const OVERLAP_PAIRS = ['()', '//'];
const OVERLAP_SHARE = 0.2; // shared columns, as a share of the narrower drawing
const OVERLAP_FACES = {
  'overlap-italic-parens': { family: 'Georgia', style: 'italic', weight: 400 },
};

// Fresh sheets for the split rule (ADR 0105): four faces no other sheet uses, two
// of them with broken strokes (a stencil and an inline face), drawn with no
// overlap so every split of a one character cell is false. Weight 400 keeps the
// breaks open: a synthetic bold can close them. Committed before the count ran.
const SPLIT_FRESH_ROWS = [...ROWS.slice(0, 5), '%"=:;!?÷™', 'MWmw&@#$'];
const SPLIT_FRESH_FACES = {
  'split-fresh-stencil': { family: 'Stencil', weight: 400 },
  'split-fresh-inline-colonna': { family: 'Colonna MT', weight: 400 },
  'split-fresh-heavy-cooper': { family: 'Cooper Black', weight: 400 },
  'split-fresh-script-magneto': { family: 'Magneto', weight: 400 },
};

// Fresh sheets for leaning spacing (ADR 0108): two plain italics and two scripts,
// in faces no other sheet uses, with the standard rows. Committed before the
// method was written.
const LEAN_FRESH_FACES = {
  'lean-fresh-italic-palatino': { family: 'Palatino Linotype', style: 'italic', weight: 400 },
  'lean-fresh-italic-constantia': { family: 'Constantia', style: 'italic', weight: 400 },
  'lean-fresh-script-freestyle': { family: 'Freestyle Script', weight: 400 },
  'lean-fresh-script-french': { family: 'French Script MT', weight: 400 },
};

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

// Fresh accented test set 2 (ADR 0103): six faces no accent sheet has used. Layout
// Z is the five standard rows, then layout X's accent rows with the rows and the
// characters of each row both reversed, an order fixed by the owner so it is not
// chosen to suit the rules. Committed before the thin stem rule was run on it.
const ACCENT_FRESH_ROWS = [
  ...ROWS.slice(0, 5),
  ...[...ACCENT_TEST_EXTRA_ROWS].reverse().map((row) => [...row].reverse().join('')),
];
const ACCENT_FRESH_SHEETS = Object.fromEntries(
  ['sans-arial', 'sans-calibri', 'sans-verdana', 'serif-cambria', 'serif-palatino', 'geometric-centurygothic'].map((face) => [
    `accents-fresh-${face}-z`,
    { spec: FACES[face], truth: ACCENT_FRESH_ROWS },
  ]),
);

const SYMBOL_SHEETS = Object.fromEntries([
  ...Object.entries(SYMBOL_FACES).map(([name, spec]) => [name, { spec, truth: SYMBOL_ROWS }]),
  ...Object.entries(SYMBOL_TEST_FACES).map(([name, spec]) => [name, { spec, truth: SYMBOL_TEST_ROWS }]),
  ...Object.entries(SYMBOL_FRESH_FACES).map(([name, spec]) => [name, { spec, truth: SYMBOL_FRESH_ROWS }]),
  ...Object.entries(SYMBOL_FRESH2_FACES).map(([name, spec]) => [name, { spec, truth: SYMBOL_FRESH2_ROWS }]),
  ...Object.entries(SYMBOL_FRESH3_FACES).map(([name, spec]) => [name, { spec, truth: SYMBOL_FRESH3_ROWS }]),
]);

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
    logoFaces,
    logoTitle,
    logoCaption,
    symbolSheets,
    accentFaces,
    accentRows,
    accentTestFaces,
    accentTestLayoutX,
    accentTestLayoutY,
    accentFreshSheets,
    overlapFaces,
    overlapRows,
    overlapPairs,
    overlapShare,
    splitFreshFaces,
    splitFreshRows,
    leanFreshFaces,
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

    const renderSheet = (spec, header, sheetRows = rows, rowH = 265, baselineFrac = 0.62, tightPairs = []) => {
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
          let x = i * cellW + cellW / 2;
          if (i > 0 && tightPairs.includes(row[i - 1] + row[i])) {
            // pull this drawing back until it shares columns with the one before
            const a = ctx.measureText(row[i - 1]);
            const b = ctx.measureText(row[i]);
            const narrower = Math.min(
              a.actualBoundingBoxLeft + a.actualBoundingBoxRight,
              b.actualBoundingBoxLeft + b.actualBoundingBoxRight,
            );
            x = x - cellW + a.actualBoundingBoxRight + b.actualBoundingBoxLeft - narrower * overlapShare;
          }
          ctx.fillText(row[i], x, baseline);
        }
      });
      return canvas.toDataURL('image/png').split(',')[1];
    };

    const renderLogoSheet = (spec, title, caption) => {
      const W = 2200;
      const rowH = 265;
      const style = spec.style || 'normal';
      const weight = spec.weight || 700;
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      const fontOf = (size) => `${style} ${weight} ${size}px '${spec.family}'`;
      // same row sizing rule as renderSheet
      const sizeOf = (row) => {
        ctx.font = fontOf(150);
        const widest = Math.max(...[...row].map((ch) => ctx.measureText(ch).width)) || 1;
        const maxGlyphW = (W / row.length) * 0.68;
        return widest > maxGlyphW ? Math.max(48, Math.floor((150 * maxGlyphW) / widest)) : 150;
      };
      const firstSize = sizeOf(rows[0]);
      ctx.font = fontOf(firstSize);
      const firstAscent = ctx.measureText(rows[0]).actualBoundingBoxAscent;
      const titleSize = firstSize * 2;
      ctx.font = fontOf(titleSize);
      const titleBaseline = Math.ceil(60 + ctx.measureText(title).actualBoundingBoxAscent);
      const captionFont = `normal 400 ${Math.round(firstSize * 0.36)}px sans-serif`;
      ctx.font = captionFont;
      const captionAscent = ctx.measureText(caption).actualBoundingBoxAscent;
      const captionBaseline = Math.ceil(titleBaseline + captionAscent * 1.8);
      const firstBaseline = Math.ceil(captionBaseline + captionAscent * 0.8 + firstAscent);
      canvas.width = W;
      canvas.height = firstBaseline + (rows.length - 1) * rowH + 140;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, canvas.height);
      ctx.fillStyle = '#000000';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.font = fontOf(titleSize);
      ctx.fillText(title, W / 2, titleBaseline);
      ctx.font = captionFont;
      ctx.fillText(caption, W / 2, captionBaseline);
      rows.forEach((row, r) => {
        const cellW = W / row.length;
        ctx.font = fontOf(sizeOf(row));
        for (let i = 0; i < row.length; i++) {
          ctx.fillText(row[i], i * cellW + cellW / 2, firstBaseline + r * rowH);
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
    const madeLogo = {};
    for (const [name, spec] of Object.entries(logoFaces)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      madeLogo[name] = renderLogoSheet(spec, logoTitle, logoCaption);
    }
    const madeSymbols = {};
    for (const [name, { spec, truth }] of Object.entries(symbolSheets)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      madeSymbols[name] = { b64: renderSheet(spec, null, truth), truth };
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
    const madeAccentFresh = {};
    for (const [name, { spec, truth }] of Object.entries(accentFreshSheets)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      madeAccentFresh[name] = { b64: renderSheet(spec, null, truth, 300, 0.68), truth };
    }
    const madeOverlap = {};
    for (const [name, spec] of Object.entries(overlapFaces)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      madeOverlap[name] = renderSheet(spec, null, overlapRows, 265, 0.62, overlapPairs);
    }
    const madeSplitFresh = {};
    for (const [name, spec] of Object.entries(splitFreshFaces)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      madeSplitFresh[name] = renderSheet(spec, null, splitFreshRows);
    }
    const madeLeanFresh = {};
    for (const [name, spec] of Object.entries(leanFreshFaces)) {
      if (!hasFace(spec.family)) {
        skipped.push(name);
        continue;
      }
      madeLeanFresh[name] = renderSheet(spec, null);
    }
    return { made, madeTitled, madeLogo, madeSymbols, madeAccents, madeAccentTests, madeAccentFresh, madeOverlap, madeSplitFresh, madeLeanFresh, skipped };
  },
  {
    faces: FACES,
    rows: ROWS,
    titledFaces: TITLED_FACES,
    titleText: TITLED_TITLE,
    captionText: TITLED_CAPTION,
    logoFaces: LOGO_FACES,
    logoTitle: LOGO_TITLE,
    logoCaption: LOGO_CAPTION,
    symbolSheets: SYMBOL_SHEETS,
    accentFaces: ACCENT_FACES,
    accentRows: ACCENT_ROWS,
    accentTestFaces: ACCENT_TEST_FACES,
    accentTestLayoutX: ACCENT_TEST_LAYOUT_X,
    accentTestLayoutY: ACCENT_TEST_LAYOUT_Y,
    accentFreshSheets: ACCENT_FRESH_SHEETS,
    overlapFaces: OVERLAP_FACES,
    overlapRows: OVERLAP_ROWS,
    overlapPairs: OVERLAP_PAIRS,
    overlapShare: OVERLAP_SHARE,
    splitFreshFaces: SPLIT_FRESH_FACES,
    splitFreshRows: SPLIT_FRESH_ROWS,
    leanFreshFaces: LEAN_FRESH_FACES,
  },
);

const titledOnly = process.argv.includes('--titled-only');
const accentsOnly = process.argv.includes('--accents-only');
const accentsTestOnly = process.argv.includes('--accents-test-only');
const accentsFreshOnly = process.argv.includes('--accents-fresh-only');
const logoTitleOnly = process.argv.includes('--logo-title-only');
const symbolsOnly = process.argv.includes('--symbols-only');
const overlapOnly = process.argv.includes('--overlap-only');
const splitFreshOnly = process.argv.includes('--split-fresh-only');
const leanFreshOnly = process.argv.includes('--lean-fresh-only');
const anySubset = titledOnly || logoTitleOnly || symbolsOnly || accentsOnly || accentsTestOnly || accentsFreshOnly || overlapOnly || splitFreshOnly || leanFreshOnly;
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
if (!anySubset || logoTitleOnly) {
  for (const [name, b64] of Object.entries(results.madeLogo)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, LOGO_TRUTH.join('\n') + '\n', 'utf8');
    written.push(name);
  }
}
if (!anySubset || symbolsOnly) {
  for (const [name, entry] of Object.entries(results.madeSymbols)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(entry.b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, entry.truth.join('\n') + '\n', 'utf8');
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
if (!anySubset || accentsFreshOnly) {
  for (const [name, entry] of Object.entries(results.madeAccentFresh)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(entry.b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, entry.truth.join('\n') + '\n', 'utf8');
    written.push(name);
  }
}
if (!anySubset || overlapOnly) {
  for (const [name, b64] of Object.entries(results.madeOverlap)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, OVERLAP_ROWS.join('\n') + '\n', 'utf8');
    written.push(name);
  }
}
if (!anySubset || splitFreshOnly) {
  for (const [name, b64] of Object.entries(results.madeSplitFresh)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, SPLIT_FRESH_ROWS.join('\n') + '\n', 'utf8');
    written.push(name);
  }
}
if (!anySubset || leanFreshOnly) {
  for (const [name, b64] of Object.entries(results.madeLeanFresh)) {
    writeFileSync(`${OUT}/${name}.png`, Buffer.from(b64, 'base64'));
    writeFileSync(`${OUT}/${name}.txt`, ROWS.join('\n') + '\n', 'utf8');
    written.push(name);
  }
}
console.log(`written: ${written.join(', ')}`);
if (results.skipped.length) console.log(`skipped (face not installed): ${results.skipped.join(', ')}`);
await browser.close();
