import { describe, expect, it } from 'vitest';
import { UNASSIGNED_CHAR } from '../src/lib/maker-checks';
import { checkSymbolRowShapes, nameSymbolRows, withMemberBands } from '../src/lib/sheet-reader-plan';
import type { ClassifiedRow, DetectedRowBand } from '../src/lib/sheet-reader-plan';
import {
  checkPeriodCommaPair,
  checkSymbolShape,
  isGuarded,
  measureGuardedCell,
  measureSymbolCell,
  type PairCell,
  type SymbolShape,
} from '../src/lib/symbol-shape';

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
  /** One blob: a stroke of the given size, slant and place in the row. */
  const stroke = (width: number, height: number, slant: number, top = 0.1, bottom = 0.9): SymbolShape => ({
    stacked: [height],
    sideBySide: 1,
    width,
    height,
    slant,
    top,
    bottom,
  });
  const stack = (upper: number, lower: number): SymbolShape => ({
    stacked: [upper, lower],
    sideBySide: 1,
    width: 20,
    height: upper + lower + 20,
    slant: 0,
    top: 0.1,
    bottom: 0.9,
  });
  const at = (shape: SymbolShape, top: number, bottom: number): SymbolShape => ({ ...shape, top, bottom });
  const check = (ch: string, shape: SymbolShape) => checkSymbolShape(ch, shape, true);

  it('| needs one upright blob, thin for its height', () => {
    expect(check('|', stroke(10, 100, 0.08))).toBe('agrees');
    expect(check('|', stroke(20, 100, 0.15))).toBe('agrees');
    expect(check('|', stroke(20, 100, -0.15))).toBe('agrees');
    expect(check('|', stroke(10, 100, 0.16))).toBe('disagrees');
    expect(check('|', stroke(10, 100, -0.16))).toBe('disagrees');
    expect(check('|', stroke(21, 100, 0))).toBe('disagrees');
    expect(check('|', { ...stroke(10, 100, 0), stacked: [40, 50] })).toBe('disagrees');
  });

  it('/ needs one blob leaning right by at least 0.3', () => {
    expect(check('/', stroke(40, 100, 0.3))).toBe('agrees');
    expect(check('/', stroke(40, 100, 0.6))).toBe('agrees');
    expect(check('/', stroke(40, 100, 0.29))).toBe('disagrees');
    expect(check('/', stroke(40, 100, -0.5))).toBe('disagrees');
    expect(check('/', { ...stroke(40, 100, 0.5), stacked: [40, 50] })).toBe('disagrees');
  });

  it('\\ needs one blob leaning left by at least 0.3', () => {
    expect(check('\\', stroke(40, 100, -0.3))).toBe('agrees');
    expect(check('\\', stroke(40, 100, -0.6))).toBe('agrees');
    expect(check('\\', stroke(40, 100, -0.29))).toBe('disagrees');
    expect(check('\\', stroke(40, 100, 0.5))).toBe('disagrees');
    expect(check('\\', { ...stroke(40, 100, -0.5), stacked: [40, 50] })).toBe('disagrees');
  });

  it('! needs two stacked blobs, the upper at least twice as tall', () => {
    expect(check('!', stack(200, 100))).toBe('agrees');
    expect(check('!', stack(660, 100))).toBe('agrees');
    expect(check('!', stack(199, 100))).toBe('disagrees');
    expect(check('!', stroke(10, 100, 0))).toBe('disagrees');
    expect(check('!', { ...stack(200, 100), stacked: [200, 20, 100] })).toBe('disagrees');
  });

  it(': needs two stacked blobs, the lower at most 1.15 times the upper', () => {
    expect(check(':', stack(100, 96))).toBe('agrees');
    expect(check(':', stack(100, 115))).toBe('agrees');
    expect(check(':', stack(100, 116))).toBe('disagrees');
    expect(check(':', stroke(20, 20, 0))).toBe('disagrees');
    expect(check(':', { ...stack(100, 100), stacked: [100, 100, 100] })).toBe('disagrees');
  });

  it('; needs two stacked blobs, the lower at least 1.25 times the upper', () => {
    expect(check(';', stack(100, 125))).toBe('agrees');
    expect(check(';', stack(100, 310))).toBe('agrees');
    expect(check(';', stack(100, 124))).toBe('disagrees');
    expect(check(';', stroke(20, 60, 0))).toBe('disagrees');
    expect(check(';', { ...stack(100, 200), stacked: [100, 100, 100] })).toBe('disagrees');
  });

  it("' needs one blob in the upper half of a tall enough row", () => {
    const tick = stroke(10, 30, 0, 0.1, 0.35);
    expect(check("'", tick)).toBe('agrees');
    expect(check("'", at(tick, 0.2, 0.5))).toBe('agrees');
    expect(check("'", at(tick, 0.2, 0.51))).toBe('disagrees');
    expect(check("'", { ...tick, sideBySide: 2 })).toBe('disagrees');
    expect(check("'", { ...tick, stacked: [10, 10] })).toBe('disagrees');
  });

  it('" needs two blobs side by side in the upper half of a tall enough row', () => {
    const ticks: SymbolShape = { stacked: [30], sideBySide: 2, width: 30, height: 30, slant: 0, top: 0.1, bottom: 0.35 };
    expect(check('"', ticks)).toBe('agrees');
    expect(check('"', at(ticks, 0.2, 0.5))).toBe('agrees');
    expect(check('"', at(ticks, 0.2, 0.51))).toBe('disagrees');
    expect(check('"', { ...ticks, sideBySide: 1 })).toBe('disagrees');
    expect(check('"', { ...ticks, sideBySide: 3 })).toBe('disagrees');
  });

  it('- needs one flat blob centred in a tall enough row', () => {
    const dash = stroke(100, 20, 0, 0.45, 0.55);
    expect(check('-', dash)).toBe('agrees');
    expect(check('-', stroke(100, 70, 0, 0.45, 0.55))).toBe('agrees');
    expect(check('-', stroke(100, 71, 0, 0.45, 0.55))).toBe('disagrees');
    expect(check('-', at(dash, 0.3, 0.42))).toBe('agrees');
    expect(check('-', at(dash, 0.3, 0.38))).toBe('disagrees');
    expect(check('-', at(dash, 0.6, 0.68))).toBe('agrees');
    expect(check('-', at(dash, 0.62, 0.7))).toBe('disagrees');
    expect(check('-', { ...dash, stacked: [10, 10] })).toBe('disagrees');
  });

  it('_ needs one very flat blob low in a tall enough row', () => {
    const line = stroke(100, 10, 0, 0.8, 0.9);
    expect(check('_', line)).toBe('agrees');
    expect(check('_', stroke(100, 25, 0, 0.8, 0.9))).toBe('agrees');
    expect(check('_', stroke(100, 26, 0, 0.8, 0.9))).toBe('disagrees');
    expect(check('_', at(line, 0.66, 0.72))).toBe('agrees');
    expect(check('_', at(line, 0.62, 0.72))).toBe('disagrees');
    expect(check('_', { ...line, stacked: [5, 5] })).toBe('disagrees');
  });

  it('cannot tell a position rule in a row that is not tall enough', () => {
    expect(checkSymbolShape("'", stroke(10, 30, 0, 0.1, 0.35), false)).toBe('cannot tell');
    expect(checkSymbolShape('-', stroke(100, 20, 0, 0.45, 0.55), false)).toBe('cannot tell');
    expect(checkSymbolShape('|', stroke(10, 100, 0), false)).toBe('agrees');
  });

  it('cannot tell without the measurements a rule needs', () => {
    const bare: SymbolShape = { stacked: [100], sideBySide: 1, width: 10, height: 100 };
    expect(check('|', bare)).toBe('cannot tell');
    expect(check('/', bare)).toBe('cannot tell');
    expect(check("'", bare)).toBe('cannot tell');
  });

  it('guards exactly 14 characters; ` and ~ never agree, . and , only by the pair rule', () => {
    const ascii = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i));
    expect(ascii.filter(isGuarded).sort().join('')).toBe(Array.from('|/\\!:;.,\'"-_`~').sort().join(''));
    const shapes = [stroke(10, 100, 0), stroke(100, 20, 0, 0.45, 0.55), stroke(20, 20, 0, 0.7, 0.8), stack(100, 100)];
    for (const ch of '`~.,') for (const s of shapes) expect(check(ch, s)).toBe('cannot tell');
    expect(check('?', stack(200, 100))).toBe('cannot tell');
  });
});

describe('checkPeriodCommaPair', () => {
  const dot = (height: number, top = 0.7, extra: Partial<SymbolShape> = {}): SymbolShape => ({
    stacked: [height],
    sideBySide: 1,
    width: 20,
    height,
    slant: 0,
    top,
    bottom: top + 0.1,
    ...extra,
  });
  const period = (shape = dot(20), tallEnough = true): PairCell => ({ ch: '.', shape, tallEnough });
  const comma = (shape = dot(40), tallEnough = true): PairCell => ({ ch: ',', shape, tallEnough });

  it('keeps both when each is one low blob and the comma is at least 1.25 times as tall', () => {
    expect(checkPeriodCommaPair([period(), comma()])).toBe(true);
    expect(checkPeriodCommaPair([period(dot(20)), comma(dot(25))])).toBe(true);
    expect(checkPeriodCommaPair([comma(dot(25, 0.5)), period(dot(20, 0.5))])).toBe(true);
  });

  it('blanks both when the names are swapped', () => {
    expect(checkPeriodCommaPair([period(dot(40)), comma(dot(20))])).toBe(false);
    expect(checkPeriodCommaPair([period(dot(20)), comma(dot(24))])).toBe(false);
  });

  it('blanks when only one of them is on the sheet', () => {
    expect(checkPeriodCommaPair([period()])).toBe(false);
    expect(checkPeriodCommaPair([comma()])).toBe(false);
    expect(checkPeriodCommaPair([])).toBe(false);
  });

  it('blanks when two cells are named the same', () => {
    expect(checkPeriodCommaPair([period(), period(), comma()])).toBe(false);
    expect(checkPeriodCommaPair([period(), comma(), comma()])).toBe(false);
  });

  it('blanks when either is not one low blob in a tall enough row', () => {
    expect(checkPeriodCommaPair([period(dot(20), false), comma()])).toBe(false);
    expect(checkPeriodCommaPair([period(), comma(dot(40), false)])).toBe(false);
    expect(checkPeriodCommaPair([period(dot(20, 0.49)), comma()])).toBe(false);
    expect(checkPeriodCommaPair([period(), comma(dot(40, 0.49))])).toBe(false);
    expect(checkPeriodCommaPair([period(dot(20, 0.7, { stacked: [8, 8] })), comma()])).toBe(false);
    expect(checkPeriodCommaPair([period(), comma(dot(40, 0.7, { sideBySide: 2 }))])).toBe(false);
    expect(checkPeriodCommaPair([{ ch: '.', shape: undefined, tallEnough: true }, comma()])).toBe(false);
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

describe('measureGuardedCell', () => {
  const inkOf = (rows: string[]) => {
    const w = rows[0].length;
    const data = new Uint8ClampedArray(w * rows.length * 4).fill(255);
    rows.forEach((row, y) => Array.from(row).forEach((c, x) => c === '#' && data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3)));
    return { data, w, h: rows.length };
  };

  it('gives / a positive slant, \\ a negative one and | none, with top and bottom as shares of the band', () => {
    const slash = measureGuardedCell(inkOf(['.....', '...#.', '..#..', '.#...', '.....', '.....']), 0, 0, 5, 6);
    expect(slash).toMatchObject({ stacked: [3], width: 3, height: 3, slant: 2 / 3, top: 1 / 6, bottom: 4 / 6 });
    const back = measureGuardedCell(inkOf(['.....', '.#...', '..#..', '...#.', '.....', '.....']), 0, 0, 5, 6);
    expect(back.slant).toBe(-2 / 3);
    const bar = measureGuardedCell(inkOf(['..#..', '..#..', '..#..', '..#..']), 0, 0, 5, 4);
    expect(bar).toMatchObject({ slant: 0, top: 0, bottom: 1, width: 1, height: 4 });
  });

  it('adds nothing to a cell with no ink', () => {
    expect(measureGuardedCell(inkOf(['...', '...']), 0, 0, 3, 2)).toEqual({ stacked: [], sideBySide: 0, width: 0, height: 0 });
  });
});

describe('the guarded set on whole rows', () => {
  /** Shapes that agree with each guarded character in a tall enough row. */
  const agreeing: Record<string, SymbolShape> = {
    "'": { stacked: [30], sideBySide: 1, width: 10, height: 30, slant: 0, top: 0.1, bottom: 0.35 },
    '"': { stacked: [30], sideBySide: 2, width: 30, height: 30, slant: 0, top: 0.1, bottom: 0.35 },
    '-': { stacked: [20], sideBySide: 1, width: 100, height: 20, slant: 0, top: 0.45, bottom: 0.55 },
    _: { stacked: [10], sideBySide: 1, width: 100, height: 10, slant: 0, top: 0.8, bottom: 0.9 },
    '.': { stacked: [20], sideBySide: 1, width: 20, height: 20, slant: 0, top: 0.75, bottom: 0.9 },
    ',': { stacked: [40], sideBySide: 1, width: 20, height: 40, slant: 0, top: 0.75, bottom: 1 },
  };

  it('blanks the cell that failed in ADR 0099: named |, one blob 34 wide and 111 tall, slant -0.43', () => {
    const shape: SymbolShape = { stacked: [111], sideBySide: 1, width: 34, height: 111, slant: -0.43, top: 0.05, bottom: 0.95 };
    expect(checkSymbolRowShapes('|', [shape], true)).toBe(UNASSIGNED_CHAR);
  });

  it('always blanks ` and ~', () => {
    const shapes = Object.values(agreeing);
    for (const s of shapes) {
      expect(checkSymbolRowShapes('`~', [s, s], true)).toBe(UNASSIGNED_CHAR.repeat(2));
      expect(checkSymbolRowShapes('`~', [s, s], false)).toBe(UNASSIGNED_CHAR.repeat(2));
    }
  });

  it("keeps ' \" - _ in a tall enough row and blanks them in one that is not", () => {
    const line = `'"-_`;
    const shapes = Array.from(line).map((ch) => agreeing[ch]);
    expect(checkSymbolRowShapes(line, shapes, true)).toBe(line);
    expect(checkSymbolRowShapes(line, shapes, false)).toBe(UNASSIGNED_CHAR.repeat(4));
  });

  describe('through nameSymbolRows', () => {
    const blank = (n: number) => UNASSIGNED_CHAR.repeat(n);
    /** A known letter row 100 high, then a symbol row of the given height. */
    const sheet = (symbolHeight: number, text: string) => {
      const bands: DetectedRowBand[] = [
        { y0: 0, y1: 100, cells: 3 },
        { y0: 200, y1: 200 + symbolHeight, cells: Array.from(text).length },
      ];
      const groupedRows = withMemberBands(bands, bands);
      const classified: ClassifiedRow[] = [
        { kind: 'known', line: 'ABC' },
        { kind: 'unnamed', line: blank(bands[1].cells) },
      ];
      return {
        lines: ['ABC', blank(bands[1].cells)],
        classified,
        groupedRows,
        readings: [
          { text: 'ABC', score: 0.99 },
          { text, score: 0.9 },
        ],
        shapesOf: (row: DetectedRowBand) =>
          row === groupedRows[1] ? Array.from(text).map((ch) => agreeing[ch] ?? agreeing['-']) : [],
      };
    };

    it("keeps ' \" - _ . , in a row at least 0.6 times as tall as the letter rows", () => {
      expect(nameSymbolRows(sheet(60, `'"-_.,`))[1]).toBe(`'"-_.,`);
    });

    it("blanks ' \" - _ . , in a row that is not tall enough", () => {
      expect(nameSymbolRows(sheet(59, `'"-_.,`))[1]).toBe(blank(6));
    });

    it('keeps . and , only together', () => {
      expect(nameSymbolRows(sheet(100, '.#,'))[1]).toBe('.#,');
      expect(nameSymbolRows(sheet(100, '.#+'))[1]).toBe(`${UNASSIGNED_CHAR}#+`);
      expect(nameSymbolRows(sheet(100, '#,+'))[1]).toBe(`#${UNASSIGNED_CHAR}+`);
    });

    it('blanks both when the reader swapped them', () => {
      const s = sheet(100, ',#.');
      // The cell named , holds the short dot and the cell named . the tall comma.
      const swapped = { ...s, shapesOf: (row: DetectedRowBand) => (row === s.groupedRows[1] ? [agreeing['.'], agreeing['-'], agreeing[',']] : []) };
      expect(nameSymbolRows(swapped)[1]).toBe(`${UNASSIGNED_CHAR}#${UNASSIGNED_CHAR}`);
    });

    it('names no guarded character without shapes', () => {
      expect(nameSymbolRows({ ...sheet(100, '.#,|'), shapesOf: () => [] })[1]).toBe(`${UNASSIGNED_CHAR}#${UNASSIGNED_CHAR}${UNASSIGNED_CHAR}`);
    });
  });
});

describe('the two conditions from ADR 0101', () => {
  /** One blob of the given size and place in the row, with slant and fill. */
  const blob = (width: number, height: number, top: number, bottom: number, slant: number, fill?: number): SymbolShape => ({
    stacked: [height],
    sideBySide: 1,
    width,
    height,
    slant,
    top,
    bottom,
    ...(fill === undefined ? {} : { fill }),
  });

  it('- needs ink fill of at least 0.7', () => {
    expect(checkSymbolShape('-', blob(100, 20, 0.45, 0.55, 0, 0.7), true)).toBe('agrees');
    expect(checkSymbolShape('-', blob(100, 20, 0.45, 0.55, 0, 1), true)).toBe('agrees');
    expect(checkSymbolShape('-', blob(100, 20, 0.45, 0.55, 0, 0.69), true)).toBe('disagrees');
  });

  it("' needs slant of at least -0.15", () => {
    expect(checkSymbolShape("'", blob(10, 30, 0.1, 0.35, -0.15), true)).toBe('agrees');
    expect(checkSymbolShape("'", blob(10, 30, 0.1, 0.35, 0.28), true)).toBe('agrees');
    expect(checkSymbolShape("'", blob(10, 30, 0.1, 0.35, -0.16), true)).toBe('disagrees');
  });

  it("' needs height over width of at least 1.3", () => {
    expect(checkSymbolShape("'", blob(100, 130, 0.1, 0.35, 0), true)).toBe('agrees');
    expect(checkSymbolShape("'", blob(100, 129, 0.1, 0.35, 0), true)).toBe('disagrees');
  });

  it("cannot tell ' without a slant", () => {
    const { slant: _unused, ...noSlant } = blob(10, 30, 0.1, 0.35, 0);
    expect(checkSymbolShape("'", noSlant, true)).toBe('cannot tell');
  });

  it('blanks the first hole in ADR 0100: named -, one flat centred blob, ink fill 0.55', () => {
    const tilde = blob(67, 25, 0.38, 0.59, -0.07, 0.55);
    expect(checkSymbolShape('-', { ...tilde, fill: 1 }, true)).toBe('agrees');
    expect(checkSymbolRowShapes('-', [tilde], true)).toBe(UNASSIGNED_CHAR);
  });

  it("blanks the second hole in ADR 0100: named ', one blob high in the row, slant -0.42, height over width 0.9", () => {
    const backtick = blob(30, 27, 0.0, 0.25, -0.42);
    expect(checkSymbolShape("'", { ...backtick, slant: 0, height: 60, stacked: [60] }, true)).toBe('agrees');
    expect(checkSymbolRowShapes("'", [backtick], true)).toBe(UNASSIGNED_CHAR);
  });

  it('measureGuardedCell gives ink fill: ink pixels over the area of the ink box', () => {
    const inkOf = (rows: string[]) => {
      const w = rows[0].length;
      const data = new Uint8ClampedArray(w * rows.length * 4).fill(255);
      rows.forEach((row, y) => Array.from(row).forEach((c, x) => c === '#' && data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3)));
      return { data, w, h: rows.length };
    };
    const bar = measureGuardedCell(inkOf(['......', '.####.', '.####.', '......']), 0, 0, 6, 4);
    expect(bar).toMatchObject({ width: 4, height: 2, fill: 1 });
    const slash = measureGuardedCell(inkOf(['.....', '...#.', '..#..', '.#...', '.....']), 0, 0, 5, 5);
    expect(slash.fill).toBe(3 / 9);
    const wave = measureGuardedCell(inkOf(['.##...', '#..#.#', '....#.']), 0, 0, 6, 3);
    expect(wave.fill).toBe(6 / 18);
    for (const cell of [bar, slash, wave]) {
      expect(cell.top).toBeDefined();
      expect(cell.bottom).toBeDefined();
      expect(cell.fill).toBeDefined();
    }
  });

  it('always gives a real measured cell with ink a fill value, with top and bottom', () => {
    // Every cell measureGuardedCell measures from ink gets fill. Only shapes
    // built by hand in these tests can lack it.
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let n = 0; n < 200; n++) {
      const w = 1 + Math.floor(next() * 12);
      const h = 1 + Math.floor(next() * 12);
      const density = next();
      const data = new Uint8ClampedArray(w * h * 4).fill(255);
      let inked = 0;
      for (let p = 0; p < w * h; p++) {
        if (next() < density) {
          data.fill(0, p * 4, p * 4 + 3);
          inked++;
        }
      }
      const cell = measureGuardedCell({ data, w, h }, 0, 0, w, h);
      if (inked === 0) continue;
      expect(cell.fill).toBeGreaterThan(0);
      expect(cell.fill).toBeLessThanOrEqual(1);
      expect(cell.fill).toBe(inked / (cell.width * cell.height));
      expect(cell.top).toBeDefined();
      expect(cell.bottom).toBeDefined();
    }
  });
});
