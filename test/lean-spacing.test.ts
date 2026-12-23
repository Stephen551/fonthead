import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { flattenPath, leanDegrees, MAX_ADJUSTMENTS, MIN_ADJUSTMENT, spaceLeaning, splitSteps, type LeanOutline, type LeanSpacing, type Point } from '../src/lib/lean-spacing';

// A plain block alphabet: every letter is made of rectangles, 700 units tall for
// capitals and 460 for small letters.
type Box = [x0: number, y0: number, x1: number, y1: number];
const box = ([x0, y0, x1, y1]: Box): Point[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const SHAPES: Record<string, Box[]> = {
  H: [[0, 0, 80, 700], [80, 310, 320, 390], [320, 0, 400, 700]],
  I: [[0, 0, 80, 700]],
  L: [[0, 0, 80, 700], [80, 0, 300, 80]],
  T: [[0, 620, 400, 700], [160, 0, 240, 620]],
  h: [[0, 0, 70, 700], [70, 380, 250, 460], [250, 0, 320, 460]],
  n: [[0, 0, 70, 460], [70, 380, 250, 460], [250, 0, 320, 460]],
  u: [[0, 0, 70, 460], [70, 0, 250, 80], [250, 0, 320, 460]],
  i: [[0, 0, 70, 460], [0, 560, 70, 640]],
  l: [[0, 0, 70, 700]],
  x: [[0, 0, 300, 460]],
  o: [[0, 0, 70, 460], [70, 0, 250, 80], [70, 380, 250, 460], [250, 0, 320, 460]],
  e: [[0, 0, 70, 460], [70, 0, 300, 80], [70, 200, 300, 260], [70, 380, 300, 460], [230, 260, 300, 380]],
  1: [[0, 0, 80, 700]],
  '-': [[0, 220, 200, 290]],
};
const ACUTE: Box = [120, 540, 200, 660];
const slant = (contours: Point[][], degrees: number): Point[][] =>
  contours.map((c) => c.map(([x, y]) => [x + y * Math.tan((degrees * Math.PI) / 180), y] as Point));
const alphabet = (degrees = 0, extra: Record<string, Box[]> = {}): LeanOutline[] =>
  Object.entries({ ...SHAPES, ...extra }).map(([char, boxes]) => ({ char, contours: slant(boxes.map(box), degrees) }));

/** From one drawing's origin to the next, as a reader sees it. */
const stepOf = (s: LeanSpacing, a: string, b: string, pairs = true) =>
  s.placements.get(a)!.advance - s.placements.get(a)!.shift + s.placements.get(b)!.shift +
  (pairs ? s.pairs.find((p) => p.leftChar === a && p.rightChar === b)?.value ?? 0 : 0);
const uprightGap = (s: LeanSpacing, outlines: LeanOutline[], degrees: number, a: string, b: string) => {
  const t = Math.tan((degrees * Math.PI) / 180);
  const edge = (c: string) => {
    const xs = outlines.find((o) => o.char === c)!.contours.flat().map(([x, y]) => x - y * t);
    return { left: Math.min(...xs), right: Math.max(...xs) };
  };
  return stepOf(s, a, b) + edge(b).left - edge(a).right;
};

describe('the lean', () => {
  it('is about 0 for an upright alphabet', () => expect(Math.abs(leanDegrees(alphabet()))).toBeLessThanOrEqual(1));
  it('is about 20 for the same alphabet slanted by 20 degrees', () => expect(Math.abs(leanDegrees(alphabet(20)) - 20)).toBeLessThanOrEqual(1));
});

describe('leaning spacing', () => {
  it('keeps the gap between stood up letters when the alphabet is slanted', () => {
    const upright = alphabet(), slanted = alphabet(20);
    const a = spaceLeaning(upright, 4)!, b = spaceLeaning(slanted, 4)!;
    // Pairs the floor holds apart, such as TH, are left out: it compares rows up to
    // 24 units apart, and slanting moves those rows sideways of each other.
    for (const [l, r] of ['HI', 'IH', 'HH', 'nn', 'nu', 'ul', 'lo', 'oo', 'Hi', 'xe']) {
      expect(Math.abs(uprightGap(a, upright, 0, l, r) - uprightGap(b, slanted, 20, l, r)), l + r).toBeLessThan(5);
    }
  });

  it('puts the wanted step into widths and adjustments, and leaves small ones out', () => {
    const chars = ['a', 'b', 'c'];
    const exact = [[10, 20, 30], [15, 25, 35], [5, 15, 25]]; // right 0 5 -5, left 10 20 30
    const { right, left } = splitSteps(chars, exact);
    exact.forEach((row, i) => row.forEach((v, j) => expect(right[i] + left[j]).toBeCloseTo(v)));

    const s = spaceLeaning(alphabet(15), 4)!;
    expect(s.pairs.every((p) => Math.abs(p.value) >= MIN_ADJUSTMENT)).toBe(true);
    // Straight stems side by side need no adjustment: the widths carry them.
    for (const pair of ['nn', 'nu', 'un']) expect(s.pairs.some((p) => p.leftChar + p.rightChar === pair), pair).toBe(false);
  });

  it('spaces an accented letter like its plain letter, wherever it was drawn', () => {
    const e = SHAPES.e.map(([a, b, c, d]) => [a + 37, b, c + 37, d] as Box);
    const s = spaceLeaning(alphabet(15, { 'é': [...e, [ACUTE[0] + 37, ACUTE[1], ACUTE[2] + 37, ACUTE[3]]] }), 4)!;
    expect(s.placements.get('é')!.advance).toBeCloseTo(s.placements.get('e')!.advance, 0);
    expect(s.placements.get('é')!.shift + 37).toBeCloseTo(s.placements.get('e')!.shift, 0);
    for (const c of ['n', 'o', 'u', 'x', 'H']) {
      expect(stepOf(s, 'é', c) - 37, `é${c}`).toBeCloseTo(stepOf(s, 'e', c), -1);
      expect(stepOf(s, c, 'é') + 37, `${c}é`).toBeCloseTo(stepOf(s, c, 'e'), -1);
    }
  });

  it('checks the floor on the accented letter\'s own ink', () => {
    // An accent reaching far to the right of its capital must not meet an l stem.
    const wide: Box = [60, 740, 330, 800];
    const s = spaceLeaning(alphabet(0, { 'Í': [...SHAPES.I, wide], F: [[0, 0, 80, 700], [80, 720, 90, 800]], b: [[0, 0, 70, 800]] }), 4)!;
    expect(stepOf(s, 'Í', 'b')).toBeGreaterThan(330);
  });

  it('never hands the font engine more pairs than its table can hold', () => {
    // 340 further characters: a stem with an arm on each side, at odd heights.
    const many = Object.fromEntries(Array.from({ length: 340 }, (_, i) => [
      String.fromCodePoint(0x400 + i), [[400, 0, 460, 700], [460, (i * 53) % 640, 560 + (i * 37) % 300, (i * 53) % 640 + 60], [300 - (i * 91) % 300, (i * 71) % 640, 400, (i * 71) % 640 + 60]] as Box[],
    ]));
    const s = spaceLeaning(alphabet(15, many), 4)!;
    expect(s.pairs.length).toBe(MAX_ADJUSTMENTS);
    const engine: any = {};
    new Function('self', readFileSync(join(__dirname, '..', 'public/assets/vendor/font-engine-gpos.js'), 'utf8'))(engine);
    const index = new Map([...s.placements.keys()].map((c, i) => [c.codePointAt(0)!, i + 1]));
    expect(engine.buildGposKern(s.pairs, index).length).toBeGreaterThan(100_000);
  });

  it('needs an H and an x', () => {
    expect(spaceLeaning(alphabet().filter((o) => o.char !== 'H'), 4)).toBeNull();
    expect(spaceLeaning(alphabet().filter((o) => o.char !== 'x'), 4)).toBeNull();
  });

  it('flattens curves and closes each contour', () => {
    const [c] = flattenPath([{ type: 'M', x: 0, y: 0 }, { type: 'Q', x1: 50, y1: 100, x: 100, y: 0 }, { type: 'Z' }]);
    expect(c[0]).toEqual([0, 0]);
    expect(Math.max(...c.map(([, y]) => y))).toBeCloseTo(50, -1);
    expect(c[c.length - 1]).toEqual([100, 0]);
  });
});
