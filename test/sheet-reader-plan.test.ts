import { describe, expect, it } from 'vitest';
import { MARK_PRESET_ROWS, SPLIT_ALPHABET_ROWS, SYMBOL_PRESET_ROWS } from '../src/lib/charsets';
import { DEFAULT_CHAR_LINES, guessCharsetDetail, guessCharsetFromRows } from '../src/lib/maker';
import { UNASSIGNED_CHAR } from '../src/lib/maker-checks';
import { mergeAccentBands } from '../src/lib/accents';
import { classifyRows, groupMarkBands, mergePlanWithGuess } from '../src/lib/sheet-reader-plan';
import { guessContradicted } from '../src/lib/sheet-reader-plan';
import {
  markTitleBlock,
  nameSymbolRow,
  SYMBOL_ROW_MIN_SCORE,
  symbolRowQualifies,
  withMemberBands,
} from '../src/lib/sheet-reader-plan';
import type { ClassifiedRow, DetectedRowBand } from '../src/lib/sheet-reader-plan';

const blanks = (n: number) => UNASSIGNED_CHAR.repeat(n);

describe('groupMarkBands', () => {
  // Bands from corpus/accents-test-rounded-comic-y (ADR 0106): the second mark
  // band is 0.556 of its letter row's height.
  it('joins an accent band just over half the height of its letters, as the font build does', () => {
    const raw = [[150, 189, 12], [194, 316, 13], [444, 489, 14], [497, 578, 14], [724, 764, 12], [767, 902, 13], [1013, 1181, 14]];
    const rows = [[150, 316], [444, 578], [724, 902], [1013, 1181]];
    const grouped = groupMarkBands(raw.map(([y0, y1, cells]) => ({ y0, y1, cells })));
    expect(grouped.map((b) => [b.y0, b.y1])).toEqual(rows);
    expect(grouped.map((b) => b.cells)).toEqual([13, 14, 13, 14]);
    const built = mergeAccentBands(raw.map(([y0, y1]) => [y0, y1]), grouped.map((b) => blanks(b.cells)));
    expect(built).toEqual(rows);
  });

  // The closest pair the rule must leave alone, from smooth-script-sheet.
  it('leaves a band three quarters the height of the row below', () => {
    const raw = [{ y0: 0, y1: 140, cells: 10 }, { y0: 195, y1: 380, cells: 13 }];
    expect(groupMarkBands(raw)).toEqual(raw);
  });

  it('joins thin detached accent bands with the letter row directly below them', () => {
    const raw: [number, number, number][] = [
      [153, 292, 3],
      [315, 352, 72],
      [468, 567, 13],
      [644, 766, 13],
      [863, 993, 13],
      [1056, 1164, 13],
      [1254, 1339, 10],
      [1443, 1463, 14],
      [1468, 1578, 17],
      [1653, 1672, 16],
      [1678, 1746, 18],
      [1814, 1917, 12],
    ];
    const grouped = groupMarkBands(raw.map(([y0, y1, cells]) => ({ y0, y1, cells })));
    expect(grouped).toHaveLength(10);
    expect(grouped[7]).toEqual({ y0: 1443, y1: 1578, cells: 17 });
    expect(grouped[8]).toEqual({ y0: 1653, y1: 1746, cells: 18 });
    expect(grouped.map((b) => [b.y0, b.y1, b.cells])).toEqual([
      [153, 292, 3],
      [315, 352, 72],
      [468, 567, 13],
      [644, 766, 13],
      [863, 993, 13],
      [1056, 1164, 13],
      [1254, 1339, 10],
      [1443, 1578, 17],
      [1653, 1746, 18],
      [1814, 1917, 12],
    ]);
  });
});

describe('classifyRows', () => {
  it('Case A: classifies title, five standard rows, and two unnamed rows', () => {
    const res = classifyRows([
      { text: 'My Handwriting Font Alphabet', cells: 5 },
      { text: 'ABCDEFGHIJKLM', cells: 13 },
      { text: 'NOPQRSTUVWXYZ', cells: 13 },
      { text: 'aBCDefGhIjklm', cells: 13 },
      { text: 'nopqrstuvwxyz', cells: 13 },
      { text: '0123456789', cells: 10 },
      { text: 'ÁAĀÃEEEIÖÖUÜÇÑ', cells: 17 },
      { text: '.:!?-\'"(&', cells: 12 },
    ]);
    expect(res).toEqual([
      { kind: 'words' },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[1] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[2] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[3] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[4] },
      { kind: 'unnamed', line: blanks(17) },
      { kind: 'unnamed', line: blanks(12) },
    ]);
  });

  it('Case B: matches five standard rows plus row 6 of MARK_PRESET_ROWS', () => {
    const res = classifyRows([
      { text: SPLIT_ALPHABET_ROWS[0], cells: 13 },
      { text: SPLIT_ALPHABET_ROWS[1], cells: 13 },
      { text: SPLIT_ALPHABET_ROWS[2], cells: 13 },
      { text: SPLIT_ALPHABET_ROWS[3], cells: 13 },
      { text: SPLIT_ALPHABET_ROWS[4], cells: 10 },
      { text: '.,!?:;\'"-&@#', cells: 12 },
    ]);
    expect(res).toEqual([
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[1] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[2] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[3] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[4] },
      { kind: 'known', line: MARK_PRESET_ROWS[5] },
    ]);
  });

  it('Case C: matches DEFAULT_CHAR_LINES[3]', () => {
    expect(classifyRows([{ text: ".,!?:;'-&@#", cells: 11 }])).toEqual([
      { kind: 'known', line: DEFAULT_CHAR_LINES[3] },
    ]);
  });

  it('Case D: treats an accent row with adjacent base repeats as unnamed, not words', () => {
    expect(classifyRows([{ text: 'EEEEEILIIILNOOOOO', cells: 17 }])).toEqual([
      { kind: 'unnamed', line: blanks(17) },
    ]);
  });

  it('Case E: treats a one-word title as unnamed (known limit)', () => {
    expect(classifyRows([{ text: 'Alphabet', cells: 8 }])).toEqual([
      { kind: 'unnamed', line: blanks(8) },
    ]);
  });

  it('Case F: places capitals, then lowercase, then unnamed when A-M appears three times', () => {
    expect(
      classifyRows([
        { text: 'ABCDEFGHIJKLM', cells: 13 },
        { text: 'ABCDEFGHIJKLM', cells: 13 },
        { text: 'ABCDEFGHIJKLM', cells: 13 },
      ]),
    ).toEqual([
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[2] },
      { kind: 'unnamed', line: blanks(13) },
    ]);
  });

  it('Case G: accepts a near-perfect reading even when the cell count is outside tolerance', () => {
    expect(classifyRows([{ text: 'ABCDEFGHIJKLM', cells: 20 }])).toEqual([
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[0] },
    ]);
  });

  it('Case L: waives the cell count check when similarity is at least 0.9', () => {
    expect(classifyRows([{ text: 'ABCDEFGHIFKLM', cells: 9 }])).toEqual([
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[0] },
    ]);
  });

  it('Case M: still enforces the cell count check when similarity is below 0.9', () => {
    expect(classifyRows([{ text: 'ABCDEFGXXXKLM', cells: 9 }])).toEqual([
      { kind: 'unnamed', line: blanks(9) },
    ]);
  });

  it('Case H: matches rows 6 and 7 of SYMBOL_PRESET_ROWS from the constant', () => {
    expect(
      classifyRows([
        { text: SYMBOL_PRESET_ROWS[5], cells: 17 },
        { text: SYMBOL_PRESET_ROWS[6], cells: 13 },
      ]),
    ).toEqual([
      { kind: 'known', line: SYMBOL_PRESET_ROWS[5] },
      { kind: 'known', line: SYMBOL_PRESET_ROWS[6] },
    ]);
  });

  it('Case I: matches full 26-letter capital and lowercase rows', () => {
    expect(
      classifyRows([
        { text: DEFAULT_CHAR_LINES[0], cells: 26 },
        { text: DEFAULT_CHAR_LINES[1], cells: 26 },
      ]),
    ).toEqual([
      { kind: 'known', line: DEFAULT_CHAR_LINES[0] },
      { kind: 'known', line: DEFAULT_CHAR_LINES[1] },
    ]);
  });

  it('Case J: matches digits with two trailing extra characters', () => {
    expect(classifyRows([{ text: '012345678993', cells: 10 }])).toEqual([
      { kind: 'known', line: SPLIT_ALPHABET_ROWS[4] },
    ]);
  });

  it('Case K: classifies a subtitle line as words', () => {
    expect(classifyRows([{ text: 'Letters, Numbers & Multilingual Diacritics', cells: 40 }])).toEqual([
      { kind: 'words' },
    ]);
  });
});

describe('mergePlanWithGuess', () => {
  it('P1: falls back to guess when all rows are unnamed', () => {
    expect(
      mergePlanWithGuess(
        [
          { kind: 'unnamed', line: blanks(17) },
          { kind: 'unnamed', line: blanks(17) },
        ],
        2,
        2,
        ['ABCDEFGHIJKLM', 'NOPQRSTUVWXYZ'],
      ),
    ).toEqual({ use: 'guess' });
  });

  it('P2: fills an unnamed row from a letter/digit guess when counts match and no words rows exist', () => {
    const classified = [
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'unnamed' as const, line: blanks(13) },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[2] },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[3] },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[4] },
      { kind: 'known' as const, line: MARK_PRESET_ROWS[5] },
    ];
    const guess = [
      SPLIT_ALPHABET_ROWS[0],
      SPLIT_ALPHABET_ROWS[1],
      SPLIT_ALPHABET_ROWS[2],
      SPLIT_ALPHABET_ROWS[3],
      SPLIT_ALPHABET_ROWS[4],
      '!?@#$%^&*()-',
    ];
    expect(mergePlanWithGuess(classified, 6, 6, guess)).toEqual({
      use: 'reader',
      lines: [
        SPLIT_ALPHABET_ROWS[0],
        SPLIT_ALPHABET_ROWS[1],
        SPLIT_ALPHABET_ROWS[2],
        SPLIT_ALPHABET_ROWS[3],
        SPLIT_ALPHABET_ROWS[4],
        MARK_PRESET_ROWS[5],
      ],
      wordsRows: [],
    });
  });

  it('P3: keeps an unnamed row blank when the guess for that row is symbols', () => {
    const classified = [
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'unnamed' as const, line: blanks(13) },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[2] },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[3] },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[4] },
      { kind: 'known' as const, line: MARK_PRESET_ROWS[5] },
    ];
    const guess = [
      SPLIT_ALPHABET_ROWS[0],
      '!?@#$%^&*()-_',
      SPLIT_ALPHABET_ROWS[2],
      SPLIT_ALPHABET_ROWS[3],
      SPLIT_ALPHABET_ROWS[4],
      '!?@#$%^&*()-',
    ];
    expect(mergePlanWithGuess(classified, 6, 6, guess)).toEqual({
      use: 'reader',
      lines: [
        SPLIT_ALPHABET_ROWS[0],
        blanks(13),
        SPLIT_ALPHABET_ROWS[2],
        SPLIT_ALPHABET_ROWS[3],
        SPLIT_ALPHABET_ROWS[4],
        MARK_PRESET_ROWS[5],
      ],
      wordsRows: [],
    });
  });

  it('P4: keeps unnamed rows blank and reports wordsRows when grouped and detected counts differ', () => {
    const classified = [
      { kind: 'words' as const },
      { kind: 'words' as const },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[1] },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[2] },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[3] },
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[4] },
      { kind: 'unnamed' as const, line: blanks(17) },
      { kind: 'unnamed' as const, line: blanks(18) },
      { kind: 'unnamed' as const, line: blanks(12) },
    ];
    expect(mergePlanWithGuess(classified, 10, 12, SPLIT_ALPHABET_ROWS)).toEqual({
      use: 'reader',
      lines: [
        ...SPLIT_ALPHABET_ROWS,
        blanks(17),
        blanks(18),
        blanks(12),
      ],
      wordsRows: [0, 1],
    });
  });

  it('P5: keeps an unnamed row blank when the guess collides with an already placed known row', () => {
    const classified = [
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'unnamed' as const, line: blanks(13) },
    ];
    expect(
      mergePlanWithGuess(classified, 2, 2, [SPLIT_ALPHABET_ROWS[0], SPLIT_ALPHABET_ROWS[0]]),
    ).toEqual({
      use: 'reader',
      lines: [SPLIT_ALPHABET_ROWS[0], blanks(13)],
      wordsRows: [],
    });
  });

  it('P6: keeps an unnamed row of 17 cells blank when the guess line is 26 lowercase letters', () => {
    const classified = [
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'unnamed' as const, line: blanks(17) },
    ];
    expect(
      mergePlanWithGuess(classified, 2, 2, [SPLIT_ALPHABET_ROWS[0], DEFAULT_CHAR_LINES[1]]),
    ).toEqual({
      use: 'reader',
      lines: [SPLIT_ALPHABET_ROWS[0], blanks(17)],
      wordsRows: [],
    });
  });

  it('P7: fills an unnamed row of 13 cells when the guess line is NOPQRSTUVWXYZ', () => {
    const classified = [
      { kind: 'known' as const, line: SPLIT_ALPHABET_ROWS[0] },
      { kind: 'unnamed' as const, line: blanks(13) },
    ];
    expect(
      mergePlanWithGuess(classified, 2, 2, [SPLIT_ALPHABET_ROWS[0], SPLIT_ALPHABET_ROWS[1]]),
    ).toEqual({
      use: 'reader',
      lines: [SPLIT_ALPHABET_ROWS[0], SPLIT_ALPHABET_ROWS[1]],
      wordsRows: [],
    });
  });
});

describe('guessCharsetDetail', () => {
  it('matches guessCharsetFromRows and reports whether the PUNCT_BANK loop ran', () => {
    const trustedShapes = [
      [13, 13, 13, 13, 10, 11],
      [13, 13, 13, 13, 10, 17, 13],
      [26, 26, 10],
      [13, 13, 13, 13],
    ];
    for (const cells of trustedShapes) {
      const detail = guessCharsetDetail(cells);
      expect(detail.lines).toEqual(guessCharsetFromRows(cells));
      expect(detail.bankGuessed).toBe(false);
    }

    const bankShapes = [
      [13, 13, 13, 13, 10, 12],
      [13, 13, 13, 13, 10, 17, 18, 13],
    ];
    for (const cells of bankShapes) {
      const detail = guessCharsetDetail(cells);
      expect(detail.lines).toEqual(guessCharsetFromRows(cells));
      expect(detail.bankGuessed).toBe(true);
    }
  });
});

describe('guessContradicted', () => {
  const standardSeven = guessCharsetFromRows([13, 13, 13, 13, 10, 13, 14]);
  const standardSix = [...SPLIT_ALPHABET_ROWS, MARK_PRESET_ROWS[5]];
  const sixCells = standardSix.map((line) => ({ cells: Array.from(line).length }));
  const unrelatedSix = [
    'ZXQWVPLKJHGFE',
    'MNBVCXASDFGHJ',
    'qwertzuiopasd',
    'lkjhgfdsayxcv',
    '9876543210',
    '@@@@@@@@@@@@',
  ];

  it('G1: flags marks treated as rows when grouped < detected and guess has no accented Latin', () => {
    expect(
      guessContradicted({
        detectedRowCount: 7,
        groupedRows: [{ cells: 13 }, { cells: 14 }, { cells: 13 }, { cells: 14 }],
        readings: [
          { text: 'ooooooooooooo', score: 0.7 },
          { text: 'aaaaaaaaaaaaaa', score: 0.7 },
          { text: 'OOOOOOOOOOOOO', score: 0.7 },
          { text: 'AAAAAAAAAAAAAA', score: 0.7 },
        ],
        guessLines: standardSeven,
      }),
    ).toEqual({ contradicted: true, reason: 'marks' });
  });

  it('G2: does not flag marks when guess lines already contain accented Latin (Á)', () => {
    expect(
      guessContradicted({
        detectedRowCount: 7,
        groupedRows: [{ cells: 13 }, { cells: 14 }, { cells: 13 }, { cells: 14 }],
        readings: [
          { text: 'ÁÀÂÃÄÅÉÈÊËÍÌÎÏ', score: 0.8 },
          { text: 'ÓÒÔÕÖÚÙÛÜÝŸÑÇ', score: 0.8 },
          { text: 'áàâãäåéèêëíìîï', score: 0.8 },
          { text: 'óòôõöúùûüýÿñç', score: 0.8 },
        ],
        guessLines: ['ÁÀÂÃÄÅÉÈÊËÍÌÎÏ', 'ÓÒÔÕÖÚÙÛÜÝŸÑÇ', 'áàâãäåéèêëíìîï', 'óòôõöúùûüýÿñç'],
      }),
    ).toEqual({ contradicted: false, reason: null });
  });

  it('G3: does not flag when confident readings match the guess', () => {
    expect(
      guessContradicted({
        detectedRowCount: 6,
        groupedRows: sixCells,
        readings: standardSix.map((text) => ({ text, score: 0.95 })),
        guessLines: standardSix,
      }),
    ).toEqual({ contradicted: false, reason: null });
  });

  it('G4: flags readings when confident full-length readings disagree with the five letter/digit rows', () => {
    expect(
      guessContradicted({
        detectedRowCount: 6,
        groupedRows: sixCells,
        readings: unrelatedSix.map((text) => ({ text, score: 0.95 })),
        guessLines: standardSix,
      }),
    ).toEqual({ contradicted: true, reason: 'readings' });
  });

  it('G5: does not flag when reading scores are below 0.8 (0.4)', () => {
    expect(
      guessContradicted({
        detectedRowCount: 6,
        groupedRows: sixCells,
        readings: unrelatedSix.map((text) => ({ text, score: 0.4 })),
        guessLines: standardSix,
      }),
    ).toEqual({ contradicted: false, reason: null });
  });

  it('G6: does not flag when readings are too short (2 chars for a 13-cell row)', () => {
    expect(
      guessContradicted({
        detectedRowCount: 6,
        groupedRows: sixCells,
        readings: unrelatedSix.map((text) => ({ text: text.slice(0, 2), score: 0.95 })),
        guessLines: standardSix,
      }),
    ).toEqual({ contradicted: false, reason: null });
  });

  it('G7: does not flag when only one of the five letter/digit rows disagrees', () => {
    const readings = standardSix.map((text, idx) => ({
      text: idx === 0 ? unrelatedSix[0] : text,
      score: 0.95,
    }));
    expect(
      guessContradicted({
        detectedRowCount: 6,
        groupedRows: sixCells,
        readings,
        guessLines: standardSix,
      }),
    ).toEqual({ contradicted: false, reason: null });
  });
});

describe('markTitleBlock', () => {
  const standardFive: ClassifiedRow[] = SPLIT_ALPHABET_ROWS.map((line) => ({ kind: 'known', line }));
  const unnamed = (cells: number): ClassifiedRow => ({ kind: 'unnamed', line: blanks(cells) });
  const rowAt = (i: number, cells: number): DetectedRowBand => ({ y0: i * 200, y1: i * 200 + 100, cells });
  // One detected band per row, spaced too far apart for groupMarkBands to join.
  const separateRows = (cells: number[]) => {
    const detected = cells.map((n, i) => rowAt(i, n));
    return withMemberBands(groupMarkBands(detected), detected);
  };

  it('T1: marks an unnamed row of 2 cells above the five standard rows as words', () => {
    const rows = separateRows([2, 13, 13, 13, 13, 10]);
    const res = markTitleBlock([unnamed(2), ...standardFive], rows);
    expect(res.classified).toEqual([{ kind: 'words' }, ...standardFive]);
    expect(res.groupedRows).toEqual(rows);
  });

  it('T2: leaves an unnamed row of 13 cells above the five standard rows unchanged', () => {
    const rows = separateRows([13, 13, 13, 13, 13, 10]);
    const classified = [unnamed(13), ...standardFive];
    expect(markTitleBlock(classified, rows)).toEqual({ classified, groupedRows: rows });
  });

  it('T3: leaves an unnamed row of 2 cells unchanged when only one letter row is known', () => {
    const rows = separateRows([2, 13, 10]);
    const classified = [unnamed(2), standardFive[0], standardFive[4]];
    expect(markTitleBlock(classified, rows)).toEqual({ classified, groupedRows: rows });
  });

  it('T4: leaves an unnamed row of 2 cells below the five standard rows unchanged', () => {
    const rows = separateRows([13, 13, 13, 13, 10, 2]);
    const classified = [...standardFive, unnamed(2)];
    expect(markTitleBlock(classified, rows)).toEqual({ classified, groupedRows: rows });
  });

  it('T5: splits a thin band joined above the first known letter row into its own words row', () => {
    const detected: DetectedRowBand[] = [
      { y0: 150, y1: 180, cells: 17 },
      ...[13, 13, 13, 13, 10].map((n, i) => rowAt(i + 1, n)),
    ];
    const grouped = groupMarkBands(detected);
    expect(grouped).toHaveLength(5);
    expect(grouped[0]).toEqual({ y0: 150, y1: 300, cells: 13 });

    const res = markTitleBlock(standardFive, withMemberBands(grouped, detected));
    expect(res.classified).toEqual([{ kind: 'words' }, ...standardFive]);
    expect(res.groupedRows.map(({ y0, y1, cells }) => ({ y0, y1, cells }))).toEqual(detected);
    expect(res.groupedRows.map((r) => r.readingIndex)).toEqual([null, 0, 1, 2, 3, 4]);
  });
});

describe('nameSymbolRow', () => {
  const none = new Set<string>();
  const SIXTEEN = '@#$%^&*+-=_/\\|<>';

  it('S1: blanks both copies of a repeated mark and keeps the rest', () => {
    expect(nameSymbolRow('.,:;!?,"()[]{}', 14, none)).toBe('.□:;!?□"()[]{}');
  });

  it('S2: returns a correctly read 16-symbol row whole, ignoring spaces', () => {
    expect(nameSymbolRow(SIXTEEN, 16, none)).toBe(SIXTEEN);
    expect(nameSymbolRow(Array.from(SIXTEEN).join(' '), 16, none)).toBe(SIXTEEN);
  });

  it('S3: blanks a letter read in place of a symbol', () => {
    expect(nameSymbolRow(SIXTEEN.replace('|', 'l'), 16, none)).toBe(SIXTEEN.replace('|', '□'));
  });

  it('S4: blanks the whole row when the reading length is not the cell count', () => {
    expect(nameSymbolRow(SIXTEEN.slice(0, 15), 16, none)).toBe(blanks(16));
  });

  it('S5: blanks a symbol already used on the sheet', () => {
    expect(nameSymbolRow(SIXTEEN, 16, new Set(['&']))).toBe(SIXTEEN.replace('&', '□'));
  });

  it('S6: turns curly quotes into straight ones before naming', () => {
    expect(nameSymbolRow('.\u2019\u201D!', 4, none)).toBe('.\'"!');
  });
});

describe('symbolRowQualifies', () => {
  const band: DetectedRowBand = { y0: 0, y1: 100, cells: 14 };
  const [single] = withMemberBands([band], [band]);
  const [joined] = withMemberBands([{ ...band, y0: -30 }], [{ y0: -30, y1: -10, cells: 14 }, band]);
  const unnamed: ClassifiedRow = { kind: 'unnamed', line: blanks(14) };

  it('takes only an unnamed, confidently read row with no joined mark band', () => {
    expect(symbolRowQualifies(unnamed, single, SYMBOL_ROW_MIN_SCORE)).toBe(true);
    expect(symbolRowQualifies(unnamed, single, SYMBOL_ROW_MIN_SCORE - 0.01)).toBe(false);
    expect(symbolRowQualifies(unnamed, joined, 1)).toBe(false);
    expect(symbolRowQualifies({ kind: 'known', line: SPLIT_ALPHABET_ROWS[0] }, single, 1)).toBe(false);
  });
});
