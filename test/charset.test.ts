import { describe, it, expect } from 'vitest';
import { parseCharset, guessCharset, guessCharsetFromRows, mergeNarrowRuns, DEFAULT_CHAR_LINES } from '../src/lib/maker';
import { mappingProblems, UNASSIGNED_CHAR } from '../src/lib/maker-checks';

describe('parseCharset', () => {
  it('splits lines, trims trailing space, drops blanks', () => {
    expect(parseCharset('ABC\nabc\n\n123  ')).toEqual(['ABC', 'abc', '123']);
  });
  it('handles CRLF', () => {
    expect(parseCharset('ABC\r\nabc')).toEqual(['ABC', 'abc']);
  });
});

describe('guessCharset', () => {
  it('four split-layout rows map to the A-M / N-Z split (the fire-sheet shape)', () => {
    expect(guessCharset(4, 13)).toEqual([
      'ABCDEFGHIJKLM',
      'NOPQRSTUVWXYZ',
      'abcdefghijklm',
      'nopqrstuvwxyz',
    ]);
  });

  it('four wide rows map to AZ / az / digits / punctuation', () => {
    expect(guessCharset(4, 26)).toEqual([
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      'abcdefghijklmnopqrstuvwxyz',
      '0123456789',
      ".,!?:;'-&@#",
    ]);
  });

  it('five split rows add the digit row', () => {
    expect(guessCharset(5, 13)).toEqual([
      'ABCDEFGHIJKLM',
      'NOPQRSTUVWXYZ',
      'abcdefghijklm',
      'nopqrstuvwxyz',
      '0123456789',
    ]);
  });

  // Regression: non-split 5/6-row sheets must not produce duplicate, colliding
  // punctuation rows; they fall back to the default lines so the row-mismatch
  // warning fires instead.
  it('non-split five and six row sheets fall back to the default lines', () => {
    expect(guessCharset(5, 26)).toEqual(DEFAULT_CHAR_LINES);
    expect(guessCharset(6, 26)).toEqual(DEFAULT_CHAR_LINES);
  });
});

describe('guessCharsetFromRows (per-row cell counts)', () => {
  it('keeps consecutive capitals on a short-row alphabet instead of inventing lowercase and digits', () => {
    expect(guessCharsetFromRows([4, 4, 4, 4, 4, 4, 3])).toEqual([
      'ABCD', 'EFGH', 'IJKL', 'MNOP', 'QRST', 'UVWX', 'YZ□',
    ]);
    expect(guessCharsetFromRows([9, 9, 8])).toEqual(['ABCDEFGHI', 'JKLMNOPQR', 'STUVWXYZ']);
    expect(guessCharsetFromRows([10, 10, 6])).toEqual(['ABCDEFGHIJ', 'KLMNOPQRST', 'UVWXYZ']);
    expect(guessCharsetFromRows([14, 12])).toEqual(['ABCDEFGHIJKLMN', 'OPQRSTUVWXYZ']);
  });
  it('recognizes uppercase alphabets followed by digits without inventing lowercase', () => {
    expect(guessCharsetFromRows([26, 10])).toEqual(['ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789']);
    expect(guessCharsetFromRows([13, 13, 10])).toEqual(['ABCDEFGHIJKLM', 'NOPQRSTUVWXYZ', '0123456789']);
  });
  it('uses the standard punctuation order for a single default-sized row', () => {
    expect(guessCharsetFromRows([13, 13, 13, 13, 10, 11])[5]).toBe(DEFAULT_CHAR_LINES[3]);
    expect(guessCharsetFromRows([26, 26, 10, 11])[3]).toBe(DEFAULT_CHAR_LINES[3]);
  });
  it('keeps the standard seven-row punctuation mapping when decorations add cells', () => {
    for (const cells of [[13, 13, 13, 13, 12, 20, 13], [13, 13, 12, 13, 10, 17, 13]]) {
      expect(guessCharsetFromRows(cells).slice(4)).toEqual([
        '0123456789', '!?@#$%^&*()-_+=[]', '{};:\'",.<>/\\|',
      ]);
    }
  });

  it('always returns one line per detected row', () => {
    expect(guessCharsetFromRows([13, 13, 13, 13, 10, 17, 14])).toHaveLength(7);
    expect(guessCharsetFromRows([13, 13, 13, 13]).length).toBe(4);
  });

  it('maps a 4-row split sheet (the fire sheet) exactly', () => {
    expect(guessCharsetFromRows([13, 13, 13, 13])).toEqual([
      'ABCDEFGHIJKLM',
      'NOPQRSTUVWXYZ',
      'abcdefghijklm',
      'nopqrstuvwxyz',
    ]);
  });

  it('pins letters and digits on a 6-row sheet (the slime sheet), punctuation sized to the row', () => {
    const r = guessCharsetFromRows([13, 13, 13, 13, 10, 12]);
    expect(r.slice(0, 5)).toEqual([
      'ABCDEFGHIJKLM',
      'NOPQRSTUVWXYZ',
      'abcdefghijklm',
      'nopqrstuvwxyz',
      '0123456789',
    ]);
    expect(r[5]).toHaveLength(12);
    expect(r[5].startsWith('!?@#')).toBe(true);
  });

  it('handles a 7-row sheet with two punctuation rows that do not collide', () => {
    const r = guessCharsetFromRows([13, 13, 13, 13, 10, 17, 14]);
    expect(r[4]).toBe('0123456789');
    expect(r[5]).toHaveLength(17);
    expect(r[6]).toHaveLength(14);
    // the second punctuation row continues the bank instead of repeating it
    expect(r[6].startsWith('!')).toBe(false);
    expect(r[5][0]).toBe('!');
  });

  it('maps a full-row layout (26 per row)', () => {
    expect(guessCharsetFromRows([26, 26, 10])).toEqual([
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      'abcdefghijklmnopqrstuvwxyz',
      '0123456789',
    ]);
  });

  it('labels the digit row by position even when the trace over-reads it', () => {
    // a real shadowed sheet reads the digit row at 11-12 cells (10 digits plus a
    // shadow-split), overlapping the 12-13 of the letter/punctuation rows. The
    // digit row must still be the digit row, not mislabeled as punctuation.
    for (const cells of [
      [12, 12, 13, 13, 12, 12],
      [12, 12, 13, 13, 11, 13],
    ]) {
      const r = guessCharsetFromRows(cells);
      expect(r.slice(0, 5)).toEqual(['ABCDEFGHIJKLM', 'NOPQRSTUVWXYZ', 'abcdefghijklm', 'nopqrstuvwxyz', '0123456789']);
      expect(r).toHaveLength(6);
    }
  });

  it('marks overflow symbol cells unassigned on the reported 12-row sheet shape (Test A)', () => {
    const cells = [8, 60, 13, 13, 13, 13, 10, 15, 17, 16, 18, 13];
    expect(mappingProblems(guessCharsetFromRows(cells))).toEqual([
      'Replace each □ with the character shown in that cell.',
    ]);
  });

  it('uses each bank symbol once and pads overflow rows with □ (Test B)', () => {
    const bank = "!?@#$%^&*()-_+=[]{};:'\",.<>/\\|~`";
    const cells = [13, 13, 13, 13, 10, 17, 18, 13];
    expect(guessCharsetFromRows(cells)).toEqual([
      'ABCDEFGHIJKLM',
      'NOPQRSTUVWXYZ',
      'abcdefghijklm',
      'nopqrstuvwxyz',
      '0123456789',
      bank.slice(0, 17),
      bank.slice(17) + UNASSIGNED_CHAR.repeat(3),
      UNASSIGNED_CHAR.repeat(13),
    ]);
  });

  it('never repeats a non-blank character across 2,000 seeded row shapes (Test C)', () => {
    // Mulberry32 PRNG with fixed seed for repeatability.
    let state = 0x5eed1234;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let trial = 0; trial < 2000; trial++) {
      const rows = 1 + Math.floor(rand() * 14);
      const cells = Array.from({ length: rows }, () => 1 + Math.floor(rand() * 40));
      const result = guessCharsetFromRows(cells);
      expect(result, `trial ${trial} cells=${JSON.stringify(cells)}`).toHaveLength(rows);
      const seen = new Set<string>();
      for (const ch of result.join('')) {
        if (ch === UNASSIGNED_CHAR) continue;
        expect(seen.has(ch), `duplicate "${ch}" on trial ${trial} cells=${JSON.stringify(cells)}`).toBe(false);
        seen.add(ch);
      }
      const problems = mappingProblems(result);
      expect(
        problems.some((p) => /Repeated:|more than once/i.test(p)),
        `repeat problem on trial ${trial} cells=${JSON.stringify(cells)}: ${problems.join('; ')}`,
      ).toBe(false);
    }
  });
});

describe('mergeNarrowRuns (slicer over-count fix)', () => {
  it('rejoins a glyph whose split leaves an outlier gap among normal spacing', () => {
    // four glyphs, the third split by a 4px gap while real gaps are 30px
    expect(mergeNarrowRuns([[0, 20], [50, 70], [100, 110], [114, 130], [160, 180]])).toEqual([
      [0, 20],
      [50, 70],
      [100, 130],
      [160, 180],
    ]);
  });

  it('keeps even spacing separate', () => {
    expect(mergeNarrowRuns([[0, 20], [50, 70], [100, 120]])).toEqual([[0, 20], [50, 70], [100, 120]]);
  });

  it('leaves a tight but evenly spaced row alone (no false merges)', () => {
    // small uniform gaps are real separators, not intra-glyph splits
    expect(mergeNarrowRuns([[0, 20], [28, 48], [56, 76], [84, 104]])).toHaveLength(4);
  });

  it('leaves fewer than three runs untouched', () => {
    expect(mergeNarrowRuns([[0, 20]])).toEqual([[0, 20]]);
    expect(mergeNarrowRuns([[0, 20], [40, 60]])).toEqual([[0, 20], [40, 60]]);
    expect(mergeNarrowRuns([])).toEqual([]);
  });

  it('collapses a 17-run ornate row back to 16 cells', () => {
    const runs: number[][] = [];
    let x = 0;
    for (let i = 0; i < 16; i++) {
      if (i === 7) {
        runs.push([x, x + 9]);
        runs.push([x + 11, x + 20]); // same glyph split by a 2px internal gap
      } else {
        runs.push([x, x + 20]);
      }
      x += 32;
    }
    expect(runs).toHaveLength(17);
    expect(mergeNarrowRuns(runs)).toHaveLength(16);
  });
});
