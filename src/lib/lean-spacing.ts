/** Spacing for leaning and script alphabets (ADR 0108).
 *
 * A leaning stroke crosses many upright columns, so column measurements take it
 * for a loose tail. Here every letter is measured stood upright instead, a floor
 * is kept under the closest ink of each pair, and the result is split into letter
 * widths and the few pair adjustments the widths cannot carry.
 *
 * Pure: outlines in, numbers out. Units are font units (1000 per em), y up, with
 * the baseline at 0. */

export type Point = readonly [number, number];

export interface LeanOutline {
  char: string;
  /** Closed contours, curves already flattened. */
  contours: Point[][];
}

/** What a letter needs: how far to move its drawing right, and its width. */
export interface LeanPlacement { shift: number; advance: number }
export interface PairAdjustment { leftChar: string; rightChar: string; value: number }
export interface LeanSpacing {
  lean: number;
  placements: Map<string, LeanPlacement>;
  pairs: PairAdjustment[];
}

/** Units per measured row and column. */
const STEP = 4;
/** Target optical gap, in units for each 1 percent of spacing. */
const GAP_PER_PCT = 25;
/** How deep a hollow may count toward an optical edge, in units. */
const CLIP = 100;
/** Closest ink may come, as a share of the target gap. */
const FLOOR = 0.35;
/** A body column is at least this share of the x-height tall. */
const BODY_EXTENT = 0.45;
/** Body to body, as a share of the x-height and as a multiple of the target gap. */
const BODY_GAP_X = 0.8;
const BODY_GAP_T = 1.35;
/** Rows up to this many apart are compared, so near misses above and below count. */
const ROW_REACH = 6;
/** Pair adjustments smaller than this are left out, in units. */
export const MIN_ADJUSTMENT = 8;
/** The most pair adjustments one font can hold: the engine's pair table is
 * addressed in 16 bits. Past this the smallest are left out. Only an alphabet of
 * about 190 characters or more, such as one with an accents sheet, reaches it. */
export const MAX_ADJUSTMENTS = 28_000;

/** Ink of one letter, row by row. Row 0 is the first above the baseline. */
interface Ink {
  first: number;
  /** For each row from `first`: ink spans as x0, x1, x0, x1. */
  rows: number[][];
}
interface Edges { left: number; right: number }

const rowCentre = (row: number) => (row + 0.5) * STEP;
const slope = (degrees: number) => Math.tan((degrees * Math.PI) / 180);

/** Flatten a path of M, L, C, Q and Z commands into closed contours. */
export function flattenPath(commands: { type: string; x?: number; y?: number; x1?: number; y1?: number; x2?: number; y2?: number }[]): Point[][] {
  const out: Point[][] = [];
  let points: [number, number][] = [];
  const close = () => {
    if (points.length > 2) out.push(points);
    points = [];
  };
  for (const c of commands) {
    if (c.type === 'Z') { close(); continue; }
    const x = c.x!, y = c.y!;
    if (c.type === 'M') { close(); points.push([x, y]); continue; }
    const [x0, y0] = points[points.length - 1] ?? [x, y];
    if (c.type === 'L') { points.push([x, y]); continue; }
    const steps = Math.max(4, Math.min(24, Math.ceil(Math.hypot(x - x0, y - y0) / 12)));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, u = 1 - t;
      points.push(c.type === 'C'
        ? [u * u * u * x0 + 3 * u * u * t * c.x1! + 3 * u * t * t * c.x2! + t * t * t * x, u * u * u * y0 + 3 * u * u * t * c.y1! + 3 * u * t * t * c.y2! + t * t * t * y]
        : [u * u * x0 + 2 * u * t * c.x1! + t * t * x, u * u * y0 + 2 * u * t * c.y1! + t * t * y]);
    }
  }
  close();
  return out;
}

/** Ink spans on one horizontal line, filled the way a font is (nonzero). */
function spansAt(contours: Point[][], y: number): number[] {
  const hits: [number, number][] = [];
  for (const points of contours) {
    let [ax, ay] = points[points.length - 1];
    for (const [bx, by] of points) {
      if (ay <= y !== by <= y) hits.push([ax + ((y - ay) / (by - ay)) * (bx - ax), by > ay ? 1 : -1]);
      ax = bx;
      ay = by;
    }
  }
  hits.sort((a, b) => a[0] - b[0]);
  const spans: number[] = [];
  let winding = 0;
  for (const [x, turn] of hits) {
    if (winding === 0) spans.push(x);
    winding += turn;
    if (winding === 0) spans.push(x);
  }
  return spans;
}

function inkOf(contours: Point[][]): Ink | null {
  let low = Infinity, high = -Infinity;
  for (const c of contours) for (const [, y] of c) { low = Math.min(low, y); high = Math.max(high, y); }
  if (!(high > low)) return null;
  let first = Math.floor(low / STEP);
  const rows: number[][] = [];
  for (let r = first; r * STEP < high; r++) rows.push(spansAt(contours, rowCentre(r)));
  while (rows.length && !rows[0].length) { rows.shift(); first++; }
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  return rows.length ? { first, rows } : null;
}

const topRow = (ink: Ink) => ink.first + ink.rows.length - 1;
const rowSpans = (ink: Ink, row: number) => ink.rows[row - ink.first];

/** The angle, in whole degrees, that stands the straight letters up: the one that
 * packs their ink into the fewest columns. */
function leanOf(inks: Map<string, Ink>): number {
  let best = -Infinity, degrees = 0;
  for (let deg = -5; deg < 45; deg++) {
    const t = slope(deg);
    let score = 0;
    for (const char of 'HIlhnudbmi') {
      const ink = inks.get(char);
      if (!ink) continue;
      const columns = new Map<number, number>();
      let total = 0;
      ink.rows.forEach((spans, i) => {
        const dx = rowCentre(ink.first + i) * t;
        for (let s = 0; s < spans.length; s += 2) {
          const to = Math.round((spans[s + 1] - dx) / STEP);
          for (let x = Math.round((spans[s] - dx) / STEP); x < to; x++) {
            columns.set(x, (columns.get(x) ?? 0) + 1);
            total++;
          }
        }
      });
      if (total) for (const n of columns.values()) score += (n * n) / total;
    }
    if (score >= best) { best = score; degrees = deg; }
  }
  return degrees;
}

export function leanDegrees(outlines: LeanOutline[]): number {
  return leanOf(readInk(outlines));
}

const nfc = (char: string) => char.normalize('NFC');
/** The plain letter under an accented one, or null. */
function plainLetter(char: string): string | null {
  const parts = Array.from(char.normalize('NFD'));
  return parts.length > 1 && /[A-Za-z]/.test(parts[0]) && parts.slice(1).every((p) => /\p{M}/u.test(p)) ? parts[0] : null;
}

function readInk(outlines: LeanOutline[]): Map<string, Ink> {
  const inks = new Map<string, Ink>();
  for (const o of outlines) {
    const ink = inkOf(o.contours);
    if (ink) inks.set(nfc(o.char), ink);
  }
  return inks;
}

/** Rows a letter's optical edges are measured over: the baseline to its own top,
 * at least the x-height and at most the capital height. A symbol uses the rows its
 * own ink covers. */
function zoneOf(char: string, ink: Ink, xTop: number, capTop: number): number[] {
  const rows: number[] = [];
  if (/[\p{L}\p{N}]/u.test(char)) {
    const top = topRow(ink) > xTop ? Math.min(topRow(ink), capTop) : xTop;
    for (let r = 0; r <= top; r++) rows.push(r);
    if (rows.some((r) => rowSpans(ink, r)?.length)) return rows;
    rows.length = 0;
  }
  ink.rows.forEach((spans, i) => { if (spans.length) rows.push(ink.first + i); });
  return rows;
}

/** Optical edges with the letter stood upright: its extreme edge, pulled in by the
 * average depth of the hollows beside it. */
function opticalEdges(ink: Ink, zone: number[], t: number): Edges {
  const l: number[] = [], r: number[] = [];
  let lo = Infinity, hi = -Infinity;
  for (const row of zone) {
    const spans = rowSpans(ink, row);
    if (!spans?.length) { l.push(Infinity); r.push(-Infinity); continue; }
    const dx = rowCentre(row) * t;
    l.push(spans[0] - dx);
    r.push(spans[spans.length - 1] - dx);
    lo = Math.min(lo, l[l.length - 1]);
    hi = Math.max(hi, r[r.length - 1]);
  }
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  return { left: lo + mean(l.map((x) => Math.min(CLIP, x - lo))), right: hi - mean(r.map((x) => Math.min(CLIP, hi - x))) };
}

/** The body of a small letter: the columns tall enough not to be a joining tail. */
function bodyEdges(ink: Ink, xTop: number, t: number): Edges | null {
  const columns = new Map<number, [number, number]>();
  for (let row = 0; row <= xTop; row++) {
    const spans = rowSpans(ink, row);
    if (!spans) continue;
    const dx = rowCentre(row) * t;
    for (let s = 0; s < spans.length; s += 2) {
      const to = Math.round((spans[s + 1] - dx) / STEP);
      for (let x = Math.round((spans[s] - dx) / STEP); x < to; x++) {
        const c = columns.get(x);
        if (c) c[1] = row; // rows are visited from the bottom up
        else columns.set(x, [row, row]);
      }
    }
  }
  if (!columns.size) return null;
  let from = Infinity, to = -Infinity;
  ink.rows.forEach((spans, i) => {
    if (!spans.length) return;
    const dx = rowCentre(ink.first + i) * t;
    from = Math.min(from, Math.round((spans[0] - dx) / STEP));
    to = Math.max(to, Math.round((spans[spans.length - 1] - dx) / STEP) - 1);
  });
  let first = Infinity, last = -Infinity;
  for (let x = from; x <= to; x++) {
    let low = Infinity, high = -Infinity;
    for (let j = x - 3; j <= x + 3; j++) {
      const c = columns.get(j);
      if (c) { low = Math.min(low, c[0]); high = Math.max(high, c[1]); }
    }
    if (high - low >= BODY_EXTENT * (xTop + 1)) { first = Math.min(first, x); last = Math.max(last, x); }
  }
  return last >= first ? { left: first * STEP, right: last * STEP } : null;
}

interface Letter {
  char: string;
  plain: string | null;
  optical: Edges;
  body: Edges | null;
  /** The drawing's own outermost ink on each row, on one shared set of rows. */
  left: Float64Array;
  right: Float64Array;
  /** The furthest right ink within ROW_REACH rows of each row. */
  reach: Float64Array;
  /** How far an accented letter is drawn to the right of its plain letter. */
  offset: number;
}

/** Closest ink between two letters when the second is drawn `step` after the first. */
function closestInk(a: Letter, b: Letter, step: number): number {
  let best = Infinity;
  for (let i = 0; i < b.left.length; i++) {
    const gap = b.left[i] - a.reach[i];
    if (gap < best) best = gap;
  }
  return best + step;
}

const median = (values: number[]) => {
  const v = [...values].sort((a, b) => a - b);
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
};

function measure(inks: Map<string, Ink>, lean: number): Map<string, Letter> {
  const t = slope(lean), xTop = topRow(inks.get('x')!), capTop = topRow(inks.get('H')!);
  const low = Math.min(...[...inks.values()].map((i) => i.first)), high = Math.max(...[...inks.values()].map(topRow));
  const letters = new Map<string, Letter>();
  // Plain letters first: an accented letter takes its edges from its plain one.
  const chars = [...inks.keys()].sort((a, b) => Number(!!plainLetter(a)) - Number(!!plainLetter(b)));
  for (const char of chars) {
    const ink = inks.get(char)!;
    const left = new Float64Array(high - low + 1).fill(Infinity), right = new Float64Array(high - low + 1).fill(-Infinity);
    ink.rows.forEach((spans, i) => {
      if (!spans.length) return;
      left[ink.first + i - low] = spans[0];
      right[ink.first + i - low] = spans[spans.length - 1];
    });
    const reach = right.map((_, i) => Math.max(...right.subarray(Math.max(0, i - ROW_REACH), i + ROW_REACH + 1)));
    const base = letters.get(plainLetter(char) ?? '');
    if (base) {
      // Line the drawing up with its plain letter, over the plain letter's rows.
      const moved: number[][] = [[], []];
      for (let r = Math.max(0, -low); r < left.length && r + low <= topRow(inks.get(base.char)!); r++) {
        if (left[r] < Infinity && base.left[r] < Infinity) {
          moved[0].push(left[r] - base.left[r]);
          moved[1].push(right[r] - base.right[r]);
        }
      }
      if (moved[0].length) {
        const offset = (median(moved[0]) + median(moved[1])) / 2;
        const at = (e: Edges) => ({ left: e.left + offset, right: e.right + offset });
        letters.set(char, { char, plain: base.char, optical: at(base.optical), body: base.body && at(base.body), left, right, reach, offset });
        continue;
      }
    }
    const optical = opticalEdges(ink, zoneOf(char, ink, xTop, capTop), t);
    letters.set(char, { char, plain: null, optical, body: /^[a-z]$/.test(char) ? bodyEdges(ink, xTop, t) ?? optical : null, left, right, reach, offset: 0 });
  }
  return letters;
}

/** How far the second letter is drawn after the first. */
function pairStep(a: Letter, b: Letter, want: number, xHeight: number): number {
  let step = a.optical.right - b.optical.left + want;
  step += Math.max(0, FLOOR * want - closestInk(a, b, step));
  // Small letters: tails may touch, bodies may not.
  if (a.body && b.body) step = Math.min(step, a.body.right - b.body.left + Math.max(BODY_GAP_T * want, BODY_GAP_X * xHeight));
  return step;
}

const kindOf = (char: string) => (/^[a-z]$/.test(char) ? 'small' : /^[A-Z]$/.test(char) ? 'capital' : /^\d$/.test(char) ? 'digit' : 'other');
/** How much a pair counts when the widths are chosen: common pairs count most. */
const PAIR_WEIGHT: Record<string, number> = { 'small small': 10, 'capital small': 4, 'capital capital': 3, 'digit digit': 6 };
const RARE_PAIR_WEIGHT = 0.2;

function weightedMedian(values: number[], weights: number[]): number {
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
  const half = weights.reduce((a, b) => a + b, 0) / 2;
  let sum = 0;
  for (const i of order) if ((sum += weights[i]) >= half) return values[i];
  return values[order[order.length - 1]];
}

/** Split wanted steps into a right part for the first letter and a left part for
 * the second, so the widths carry as much as they can. */
export function splitSteps(chars: string[], steps: number[][]): { right: number[]; left: number[] } {
  const weights = chars.map((a) => chars.map((b) => PAIR_WEIGHT[`${kindOf(a)} ${kindOf(b)}`] ?? RARE_PAIR_WEIGHT));
  const n = chars.map((_, i) => i);
  let right = n.map(() => 0), left = n.map(() => 0);
  for (let pass = 0; pass < 20; pass++) {
    right = n.map((i) => weightedMedian(n.map((j) => steps[i][j] - left[j]), weights[i]));
    left = n.map((j) => weightedMedian(n.map((i) => steps[i][j] - right[i]), n.map((i) => weights[i][j])));
  }
  return { right, left };
}

/** Space an alphabet. Null without an H or an x to measure heights from. */
export function spaceLeaning(outlines: LeanOutline[], pct: number): LeanSpacing | null {
  const inks = readInk(outlines);
  if (!inks.has('H') || !inks.has('x')) return null;
  const lean = leanOf(inks), want = GAP_PER_PCT * pct, xHeight = (topRow(inks.get('x')!) + 1) * STEP;
  const letters = measure(inks, lean);
  const all = [...letters.values()], plain = all.filter((l) => l.plain === null);
  const { right, left } = splitSteps(plain.map((l) => l.char), plain.map((a) => plain.map((b) => pairStep(a, b, want, xHeight))));
  // Only right + left is fixed. Share it so the usual letter has equal room on
  // both sides, which is what the start of a line and a space show.
  const room = (median(plain.map((l, i) => right[i] - l.optical.right)) - median(plain.map((l, i) => l.optical.left + left[i]))) / 2;
  const sides = new Map(plain.map((l, i) => [l.char, { right: right[i] - room, left: left[i] + room }]));
  for (const l of all) {
    if (l.plain === null) continue;
    const s = sides.get(l.plain)!;
    sides.set(l.char, { right: s.right + l.offset, left: s.left - l.offset });
  }
  const pairs: PairAdjustment[] = [];
  for (const a of all) {
    for (const b of all) {
      const value = Math.round(pairStep(a, b, want, xHeight) - sides.get(a.char)!.right - sides.get(b.char)!.left);
      if (Math.abs(value) >= MIN_ADJUSTMENT) pairs.push({ leftChar: a.char, rightChar: b.char, value });
    }
  }
  if (pairs.length > MAX_ADJUSTMENTS) {
    pairs.sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
    pairs.length = MAX_ADJUSTMENTS;
  }
  return { lean, pairs, placements: new Map([...sides].map(([char, s]) => [char, { shift: s.left, advance: s.left + s.right }])) };
}

/** Left and right edge of an outline stood upright. */
export function uprightExtent(contours: Point[][], lean: number): Edges {
  const t = slope(lean);
  let left = Infinity, right = -Infinity;
  for (const c of contours) for (const [x, y] of c) { left = Math.min(left, x - y * t); right = Math.max(right, x - y * t); }
  return { left, right };
}
