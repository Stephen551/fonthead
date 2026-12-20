import { describe, expect, it } from 'vitest';
import { UNASSIGNED_CHAR } from '../src/lib/maker-checks';
import { checkSymbolRowShapes, nameSymbolRows, withMemberBands } from '../src/lib/sheet-reader-plan';
import type { ClassifiedRow, DetectedRowBand } from '../src/lib/sheet-reader-plan';
import { checkSymbolShape, isLookAlike, measureSymbolCell, type SymbolShape } from '../src/lib/symbol-shape';

/** Two blobs, one above the other, with the lower one ratio times as tall. */
const stackedPair = (ratio: number): SymbolShape => ({
  stacked: [100, 100 * ratio],
  sideBySide: 1,
  width: 100,
  height: 300,
});
/** One blob, ratio times as tall as it is wide. */
const oneBlob = (ratio: number): SymbolShape => ({
  stacked: [100 * ratio],
  sideBySide: 1,
  width: 100,
  height: 100 * ratio,
});
const pieces = (stacked: number, sideBySide: number): SymbolShape => ({
  stacked: new Array(stacked).fill(20),
  sideBySide,
  width: 100,
  height: 100,
});
/** Verdicts for both characters of a pair on the same cell. */
const both = (pair: string, shape: SymbolShape) => Array.from(pair).map((ch) => checkSymbolShape(ch, shape));

const FIRST = ['agrees', 'disagrees'];
const SECOND = ['disagrees', 'agrees'];
const NEITHER = ['cannot tell', 'cannot tell'];

describe('checkSymbolShape', () => {
  it('tells : from ; by the height of the lower blob', () => {
    expect(both(':;', stackedPair(0.96))).toEqual(FIRST);
    expect(both(':;', stackedPair(1.15))).toEqual(FIRST);
    expect(both(':;', stackedPair(1.16))).toEqual(NEITHER);
    expect(both(':;', stackedPair(1.2))).toEqual(NEITHER);
    expect(both(':;', stackedPair(1.24))).toEqual(NEITHER);
    expect(both(':;', stackedPair(1.25))).toEqual(SECOND);
    expect(both(':;', stackedPair(3.1))).toEqual(SECOND);
  });

  it('cannot tell : from ; without exactly two stacked blobs', () => {
    for (const n of [0, 1, 3]) expect(both(':;', pieces(n, 1))).toEqual(NEITHER);
  });

  it('tells . from , by how tall the blob is for its width', () => {
    expect(both('.,', oneBlob(0.75))).toEqual(FIRST);
    expect(both('.,', oneBlob(1.08))).toEqual(FIRST);
    expect(both('.,', oneBlob(1.09))).toEqual(NEITHER);
    expect(both('.,', oneBlob(1.14))).toEqual(NEITHER);
    expect(both('.,', oneBlob(1.15))).toEqual(SECOND);
    expect(both('.,', oneBlob(1.94))).toEqual(SECOND);
  });

  it('cannot tell . from , without exactly one blob', () => {
    expect(both('.,', pieces(0, 0))).toEqual(NEITHER);
    expect(both('.,', pieces(2, 1))).toEqual(NEITHER);
    expect(both('.,', pieces(1, 2))).toEqual(NEITHER);
  });

  it('tells \' from " by the blobs side by side', () => {
    expect(both('\'"', pieces(1, 1))).toEqual(FIRST);
    expect(both('\'"', pieces(1, 2))).toEqual(SECOND);
    for (const n of [0, 3]) expect(both('\'"', pieces(1, n))).toEqual(NEITHER);
  });

  it('tells ! from | by the stacked blobs', () => {
    expect(both('!|', pieces(2, 1))).toEqual(FIRST);
    expect(both('!|', pieces(1, 1))).toEqual(SECOND);
    for (const n of [0, 3]) expect(both('!|', pieces(n, 1))).toEqual(NEITHER);
  });

  it('knows only the eight characters of the four pairs', () => {
    const ascii = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i));
    expect(ascii.filter(isLookAlike).sort().join('')).toBe(Array.from(':;.,\'"!|').sort().join(''));
    expect(checkSymbolShape('?', pieces(2, 1))).toBe('cannot tell');
  });
});

describe('measureSymbolCell', () => {
  /** Build ink from rows of text, # being ink, with a row and column of margin. */
  const inkOf = (rows: string[]) => {
    const w = rows[0].length;
    const data = new Uint8ClampedArray(w * rows.length * 4).fill(255);
    rows.forEach((row, y) => Array.from(row).forEach((c, x) => c === '#' && data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3)));
    return { data, w, h: rows.length };
  };

  it('measures stacked blobs, side by side blobs and the ink box', () => {
    const ink = inkOf([
      '.......',
      '..##.#.',
      '..##.#.',
      '.......',
      '..#....',
      '.......',
    ]);
    expect(measureSymbolCell(ink, 0, 0, 7, 6)).toEqual({ stacked: [2, 1], sideBySide: 2, width: 4, height: 4 });
  });

  it('looks only inside the cell, and finds nothing on blank paper', () => {
    const ink = inkOf(['#..#', '#..#', '#..#']);
    expect(measureSymbolCell(ink, 1, 0, 3, 3)).toEqual({ stacked: [], sideBySide: 0, width: 0, height: 0 });
    expect(measureSymbolCell(ink, 3, 0, 4, 2)).toEqual({ stacked: [2], sideBySide: 1, width: 1, height: 2 });
  });
});

describe('checkSymbolRowShapes', () => {
  it('blanks the cell that failed in ADR 0097: named : with a lower blob 1.36 times as tall', () => {
    expect(checkSymbolRowShapes(':', [stackedPair(1.36)])).toBe(UNASSIGNED_CHAR);
  });

  it('keeps what agrees, blanks what does not, and leaves other characters alone', () => {
    const shapes = [stackedPair(1), stackedPair(1), stackedPair(1.2), pieces(5, 5), pieces(1, 1)];
    expect(checkSymbolRowShapes(':;:@' + UNASSIGNED_CHAR, shapes)).toBe(
      ':' + UNASSIGNED_CHAR + UNASSIGNED_CHAR + '@' + UNASSIGNED_CHAR,
    );
  });

  it('blanks a look-alike whose cell has no measurement', () => {
    expect(checkSymbolRowShapes('?:', [])).toBe('?' + UNASSIGNED_CHAR);
  });
});

describe('nameSymbolRows', () => {
  const blank = (n: number) => UNASSIGNED_CHAR.repeat(n);
  const bands: DetectedRowBand[] = [3, 3, 2].map((cells, i) => ({ y0: i * 200, y1: i * 200 + 100, cells }));
  const groupedRows = withMemberBands(bands, bands);
  const classified: ClassifiedRow[] = [
    { kind: 'known', line: 'ABC' },
    { kind: 'unnamed', line: blank(3) },
    { kind: 'unnamed', line: blank(2) },
  ];
  const readings = [
    { text: 'ABC', score: 0.99 },
    { text: '#:+', score: 0.9 },
    { text: ':%', score: 0.9 },
  ];
  const lines = classified.map((r) => (r as { line: string }).line);

  it('names qualifying rows and drops a name its cell contradicts', () => {
    // The first : is drawn as ; so only the second row may keep the name.
    const shapesOf = (row: DetectedRowBand) => new Array(row.cells).fill(stackedPair(row === groupedRows[1] ? 1.36 : 1));
    expect(nameSymbolRows({ lines, classified, groupedRows, readings, shapesOf })).toEqual(['ABC', `#${UNASSIGNED_CHAR}+`, ':%']);
  });

  it('keeps the name and blocks the repeat when the check is left out', () => {
    expect(nameSymbolRows({ lines, classified, groupedRows, readings, shapesOf: null })).toEqual([
      'ABC',
      '#:+',
      `${UNASSIGNED_CHAR}%`,
    ]);
  });

  it('skips words rows, rows already filled from the guess, and unsure readings', () => {
    const shapesOf = () => [];
    const withWords: ClassifiedRow[] = [{ kind: 'words' }, ...classified.slice(1)];
    expect(nameSymbolRows({ lines: ['123', blank(2)], classified: withWords, groupedRows, readings, shapesOf })).toEqual([
      '123',
      `${UNASSIGNED_CHAR}%`,
    ]);
    const unsure = readings.map((r) => ({ ...r, score: 0.7 }));
    expect(nameSymbolRows({ lines, classified, groupedRows, readings: unsure, shapesOf })).toEqual(lines);
  });
});
