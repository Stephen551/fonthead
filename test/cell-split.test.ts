import { describe, expect, it } from 'vitest';
import { inkPieces, measureCellSplit } from '../src/lib/cell-split';

const cell = (rows: string[]) => ({
  ink: rows.flatMap((r) => [...r].map((c) => (c === '#' ? 1 : 0))),
  w: rows[0].length,
  h: rows.length,
});
const measure = (rows: string[], median: number) => {
  const c = cell(rows);
  return measureCellSplit(c.ink, c.w, c.h, median);
};

// two strokes that lean the same way and share one of their five columns
const SLASHES = ['....#...#', '...#...#.', '..#...#..', '.#...#...', '#...#....'];

describe('measureCellSplit', () => {
  it('splits two tall drawings that share columns without touching', () => {
    const m = measure(SLASHES, 5)!;
    expect(m.overlap).toBeCloseTo(0.2);
    expect(m.split).toBe(true);
    expect([m.left.x0, m.left.x1, m.right.x0, m.right.x1]).toEqual([0, 4, 4, 8]);
  });

  it('keeps a cell that is not wide for its row', () => {
    expect(measure(SLASHES, 9)!.split).toBe(false);
  });

  it('keeps a cell whose second piece is short', () => {
    expect(measure(['#........', '#........', '#........', '#.......#', '#.......#'], 4)!.split).toBe(false);
  });

  it('keeps a piece drawn inside the other', () => {
    expect(measure(['#########', '#.......#', '#...#...#', '#...#...#', '#...#...#', '#...#...#', '#.......#', '#########'], 4)!.split).toBe(false);
  });

  it('measures only cells with exactly two pieces, joining diagonals', () => {
    expect(measure(['#.#.#'], 2)).toBeNull();
    expect(measure(['###'], 2)).toBeNull();
    const d = cell(['#..', '.#.', '..#']);
    expect(inkPieces(d.ink, d.w, d.h)).toHaveLength(1);
  });
});
