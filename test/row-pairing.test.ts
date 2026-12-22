import { describe, expect, it } from 'vitest';
import { pairRowsWithLines, pictureSpan, type DetectedRow } from '../src/lib/row-pairing';

const cells = (n: number): [number, number][] => Array.from({ length: n }, (_, i) => [i * 100, i * 100 + 60]);
const row = (y0: number, y1: number, n: number): DetectedRow => ({ y0, y1, cells: cells(n) });

// two plain rows, then two rows of accented letters whose marks are bands of their own
const ACCENTED = [row(0, 100, 3), row(200, 300, 3), row(400, 430, 2), row(440, 540, 3), row(640, 670, 4), row(680, 780, 3)];

describe('pairRowsWithLines', () => {
  it('pairs a plain sheet row for row', () => {
    const rows = [row(0, 100, 3), row(200, 300, 2)];
    expect(pairRowsWithLines(rows, ['ABC', 'D□'])).toEqual(rows.map((r) => ({ ...r, reach: 0 })));
  });

  it('joins a detached accent strip to its letters: full height, the letters\' cells', () => {
    for (const lines of [['ABC', 'abc', '□□□', '□□□'], ['ABC', 'abc', 'ÁÀÂ', 'áàâ']]) {
      const paired = pairRowsWithLines(ACCENTED, lines)!;
      expect(paired.map((r) => [r.y0, r.y1])).toEqual([[0, 100], [200, 300], [400, 540], [640, 780]]);
      expect(paired.map((r) => r.cells.length)).toEqual([3, 3, 3, 3]);
      expect(paired.map((r) => r.reach)).toEqual([0, 0, 15, 15]);
    }
  });

  it('returns no pairing when the row count does not match', () => {
    expect(pairRowsWithLines([row(0, 100, 3), row(200, 300, 3)], ['ABC'])).toBeNull();
    expect(pairRowsWithLines([row(0, 100, 3)], ['ABC', 'DEF'])).toBeNull();
  });

  it('still pairs a row whose cell count and line length differ, so the grid can say so', () => {
    const paired = pairRowsWithLines([row(0, 100, 3), row(200, 300, 2)], ['ABC', 'DEF'])!;
    expect(paired[1].cells).toHaveLength(2);
  });

  it('keeps the last pairing while a half filled row does not pair', () => {
    const last = pairRowsWithLines(ACCENTED, ['ABC', 'abc', '□□□', '□□□']);
    const half = ['ABC', 'abc', 'Ç□□', '□□□'];
    expect(pairRowsWithLines(ACCENTED, half)).toBeNull();
    expect(pairRowsWithLines(ACCENTED, half, last)).toBe(last);
    expect(pairRowsWithLines(ACCENTED, ['ABC', 'abc', 'Ç□□'], last)).toBeNull();
  });
});

describe('pictureSpan', () => {
  it('widens a joined row, up to the middle of the gap', () => {
    const r = { ...row(0, 100, 3), reach: 15 };
    expect(pictureSpan(r, 1)).toEqual([85, 175]);
    expect(pictureSpan({ ...r, reach: 50 }, 1)).toEqual([80, 180]);
    expect(pictureSpan({ ...r, reach: 0 }, 1)).toEqual([100, 160]);
  });
});
