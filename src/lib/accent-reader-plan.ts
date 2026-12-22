// Pure composition and mark-shape classification for the shadow accent reader.
// No browser, canvas, or ONNX dependencies so every rule is unit-testable.

export type AccentMark =
  | 'acute'
  | 'grave'
  | 'circumflex'
  | 'tilde'
  | 'diaeresis'
  | 'ring'
  | 'macron'
  | 'dot';

export type MarkClassification = AccentMark | 'unknown';

export interface MarkBitmap {
  w: number;
  h: number;
  /** Row-major binary bitmap (length w * h): non-zero = ink, 0 = background. */
  data: Uint8Array;
}

export interface ConnectedShape {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  h: number;
  area: number;
  /** Flat pixel indices (y * bitmap.w + x) belonging to this shape. */
  pixels: number[];
}

// Starting mark-classification constants (Step 3). Only tuned on the tuning set.
export const MARK_MIN_SHAPE_PIXELS = 4;
export const MARK_MIN_SHAPE_INK_FRAC = 0.04;
export const MARK_DIAERESIS_TOP_DIFF_FRAC = 0.6;
export const MARK_DIAERESIS_AREA_RATIO = 2.5;
export const MARK_DIAERESIS_MAX_ASPECT = 1.6;
export const MARK_RING_HOLE_FRAC = 0.06;
export const MARK_DOT_MAX_ASPECT = 1.35;
export const MARK_DOT_MIN_FILL = 0.6;
export const MARK_MACRON_MIN_ASPECT = 2.2;
export const MARK_MACRON_MAX_SLOPE = 0.12;
export const MARK_MACRON_MAX_RESIDUAL = 0.1;
export const MARK_CURVE_MIN_Q = 0.22;
export const MARK_CURVE_TO_SLOPE_RATIO = 0.9;
export const MARK_TILDE_MIN_ASPECT = 1.6;
export const MARK_TILDE_MIN_RESIDUAL = 0.07;
export const MARK_SLANT_MIN_SLOPE = 0.1;

// Starting row-case decision constants (Prompt 7 Part B). Only tuned on the tuning set.
export const CASE_HEIGHT_MIN_RATIO = 1.2;
export const CASE_VOTE_MIN_COUNT = 3;
export const CASE_VOTE_MIN_AGREE = 0.75;
export const CASE_DISTINCT_LETTERS = new Set('abdefghijlmnqrt'.split(''));

export type RowCase = 'upper' | 'lower';
export type RowCaseDecision = RowCase | 'undecided';

export interface RowCaseInput {
  bareLetters: string[];
  rowMedianBodyH?: number | null;
  capMedianBodyH?: number | null;
  lowMedianBodyH?: number | null;
}

export interface RowCaseResult {
  rowCase: RowCaseDecision;
  heightCase: RowCase | null;
  voteCase: RowCase | null;
  upperVotes: number;
  lowerVotes: number;
}

/** Decide an accent row's case from two independent pieces of evidence:
 *  1) body height relative to known capital and lowercase rows (when capH >= 1.2 * lowH), and
 *  2) a vote of case-distinct bare letters (ignoring c,k,o,p,s,u,v,w,x,y,z) with >= 3 votes and >= 75% agreement.
 *  Disagreement or absence of both returns 'undecided' so the row stays blank. */
export function decideRowCase(input: RowCaseInput): RowCaseResult {
  const { bareLetters, rowMedianBodyH, capMedianBodyH, lowMedianBodyH } = input;

  let heightCase: RowCase | null = null;
  if (
    capMedianBodyH != null &&
    lowMedianBodyH != null &&
    rowMedianBodyH != null &&
    capMedianBodyH > 0 &&
    lowMedianBodyH > 0 &&
    rowMedianBodyH > 0 &&
    capMedianBodyH >= lowMedianBodyH * CASE_HEIGHT_MIN_RATIO
  ) {
    const distCap = Math.abs(rowMedianBodyH - capMedianBodyH);
    const distLow = Math.abs(rowMedianBodyH - lowMedianBodyH);
    if (distCap < distLow) heightCase = 'upper';
    else if (distLow < distCap) heightCase = 'lower';
  }

  let upperVotes = 0;
  let lowerVotes = 0;
  for (const ch of bareLetters) {
    if (!/^[A-Za-z]$/.test(ch)) continue;
    if (!CASE_DISTINCT_LETTERS.has(ch.toLowerCase())) continue;
    if (ch >= 'A' && ch <= 'Z') upperVotes++;
    else lowerVotes++;
  }

  const totalVotes = upperVotes + lowerVotes;
  let voteCase: RowCase | null = null;
  if (
    totalVotes >= CASE_VOTE_MIN_COUNT &&
    Math.max(upperVotes, lowerVotes) / totalVotes >= CASE_VOTE_MIN_AGREE
  ) {
    voteCase = upperVotes > lowerVotes ? 'upper' : 'lower';
  }

  let rowCase: RowCaseDecision;
  if (heightCase !== null && voteCase !== null) {
    rowCase = heightCase === voteCase ? heightCase : 'undecided';
  } else if (heightCase !== null) {
    rowCase = heightCase;
  } else if (voteCase !== null) {
    rowCase = voteCase;
  } else {
    rowCase = 'undecided';
  }

  return { rowCase, heightCase, voteCase, upperVotes, lowerVotes };
}

// The thin stem rule (ADR 0103). A single upright stroke reads much the same
// whether it is l, i or I, so its height has to agree with the reading. Only
// tuned on the tuning set.
export const STEM_LETTERS = new Set(['l', 'i', '\u0131', 'I', 'j', '1', '|', '!']);
export const STEM_MIN_HEIGHT_RATIO = 1.2;
const X_HEIGHT_LETTERS = new Set('acemnorsuvwxz'.split(''));
const TALL_LETTERS = new Set('bdfhkl'.split(''));

export interface StemReference {
  xHeights: number[];
  tallHeights: number[];
}

/** Add one known lowercase row's body heights to the stem reference. A row
 *  whose cells do not line up one to one with its letters says nothing. */
export function addStemReference(ref: StemReference, line: string, bodyHeights: Array<number | null>): void {
  const letters = Array.from(line);
  if (letters.length !== bodyHeights.length) return;
  letters.forEach((ch, i) => {
    const h = bodyHeights[i];
    if (h === null || h <= 0) return;
    if (X_HEIGHT_LETTERS.has(ch)) ref.xHeights.push(h);
    else if (TALL_LETTERS.has(ch)) ref.tallHeights.push(h);
  });
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** May the accent pass compose this bare letter? True for anything that is not
 *  a thin stem. A stem passes only when its height, against the sheet's own
 *  lowercase letters, says the same letter: x-height for i, tall for l. It
 *  never swaps one letter for another. The rule knows only i and l, so a stem
 *  in a capital row is never confirmed. */
export function stemConfirmed(reading: string, bare: string, bodyH: number, ref: StemReference): boolean {
  if (!STEM_LETTERS.has(reading) && !STEM_LETTERS.has(bare)) return true;
  const x = median(ref.xHeights);
  const tall = median(ref.tallHeights);
  if (x === null || tall === null || bodyH <= 0 || tall < x * STEM_MIN_HEIGHT_RATIO) return false;
  const toX = Math.abs(bodyH - x);
  const toTall = Math.abs(bodyH - tall);
  if (toX === toTall) return false;
  return bare === (toX < toTall ? 'i' : 'l');
}

const COMBINING_MARK: Record<AccentMark, string> = {
  acute: '\u0301',
  grave: '\u0300',
  circumflex: '\u0302',
  tilde: '\u0303',
  diaeresis: '\u0308',
  ring: '\u030a',
  macron: '\u0304',
  dot: '\u0307',
};

/** Combine one ASCII letter with an above mark via NFC normalization.
 *  Returns the composed character only if it is a single code point in U+00C0..U+024F. */
export function composeAccent(base: string, mark: AccentMark): string | null {
  if (!/^[A-Za-z]$/.test(base)) return null;
  const comb = COMBINING_MARK[mark];
  if (!comb) return null;
  const composed = (base + comb).normalize('NFC');
  const chars = Array.from(composed);
  if (chars.length !== 1) return null;
  const cp = chars[0].codePointAt(0) ?? 0;
  if (cp < 0x00c0 || cp > 0x024f) return null;
  return composed;
}

/** Find 8-connected ink shapes in a binary bitmap. */
export function findConnectedShapes(bitmap: MarkBitmap): { shapes: ConnectedShape[]; totalInk: number } {
  const { w, h, data } = bitmap;
  if (w <= 0 || h <= 0 || data.length < w * h) {
    return { shapes: [], totalInk: 0 };
  }
  const visited = new Uint8Array(w * h);
  const shapes: ConnectedShape[] = [];
  const queue = new Int32Array(w * h);
  let totalInk = 0;

  for (let i = 0; i < w * h; i++) {
    if (data[i] !== 0) totalInk++;
  }
  if (totalInk === 0) return { shapes, totalInk: 0 };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const start = y * w + x;
      if (data[start] === 0 || visited[start]) continue;

      visited[start] = 1;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;

      let x0 = x;
      let y0 = y;
      let x1 = x;
      let y1 = y;
      const pixels: number[] = [];

      while (head < tail) {
        const idx = queue[head++];
        pixels.push(idx);
        const px = idx % w;
        const py = (idx - px) / w;
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;

        for (let dy = -1; dy <= 1; dy++) {
          const ny = py + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = px + dx;
            if (nx < 0 || nx >= w) continue;
            const nIdx = ny * w + nx;
            if (data[nIdx] !== 0 && !visited[nIdx]) {
              visited[nIdx] = 1;
              queue[tail++] = nIdx;
            }
          }
        }
      }

      shapes.push({
        x0,
        y0,
        x1,
        y1,
        w: x1 - x0 + 1,
        h: y1 - y0 + 1,
        area: pixels.length,
        pixels,
      });
    }
  }

  return { shapes, totalInk };
}

/** Largest 4-connected enclosed background hole inside a single shape's bounding box. */
function largestEnclosedHoleArea(shape: ConnectedShape, bitmapW: number): number {
  const { x0, y0, w, h, pixels } = shape;
  if (w < 3 || h < 3) return 0;

  const mask = new Uint8Array(w * h);
  for (const idx of pixels) {
    const px = idx % bitmapW;
    const py = (idx - px) / bitmapW;
    mask[(py - y0) * w + (px - x0)] = 1;
  }

  // Flood-fill 4-connected background starting from the bounding box perimeter.
  const outside = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  const enqueueBg = (lx: number, ly: number) => {
    const pos = ly * w + lx;
    if (mask[pos] === 0 && outside[pos] === 0) {
      outside[pos] = 1;
      queue[tail++] = pos;
    }
  };

  for (let lx = 0; lx < w; lx++) {
    enqueueBg(lx, 0);
    enqueueBg(lx, h - 1);
  }
  for (let ly = 1; ly < h - 1; ly++) {
    enqueueBg(0, ly);
    enqueueBg(w - 1, ly);
  }

  while (head < tail) {
    const pos = queue[head++];
    const lx = pos % w;
    const ly = (pos - lx) / w;
    if (lx > 0) enqueueBg(lx - 1, ly);
    if (lx + 1 < w) enqueueBg(lx + 1, ly);
    if (ly > 0) enqueueBg(lx, ly - 1);
    if (ly + 1 < h) enqueueBg(lx, ly + 1);
  }

  // Measure the largest remaining enclosed background component.
  let maxHole = 0;
  for (let pos = 0; pos < w * h; pos++) {
    if (mask[pos] !== 0 || outside[pos] !== 0) continue;
    outside[pos] = 1;
    head = 0;
    tail = 0;
    queue[tail++] = pos;
    let holeArea = 0;
    while (head < tail) {
      const cur = queue[head++];
      holeArea++;
      const lx = cur % w;
      const ly = (cur - lx) / w;
      if (lx > 0) enqueueBg(lx - 1, ly);
      if (lx + 1 < w) enqueueBg(lx + 1, ly);
      if (ly > 0) enqueueBg(lx, ly - 1);
      if (ly + 1 < h) enqueueBg(lx, ly + 1);
    }
    if (holeArea > maxHole) maxHole = holeArea;
  }

  return maxHole;
}

interface ProfileFit {
  s: number;
  q: number;
  rl: number;
  rq: number;
}

function solve3x3(m: number[][], rhs: number[]): [number, number, number] | null {
  const a = m.map((row, i) => [...row, rhs[i]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = a[col];
      a[col] = a[pivot];
      a[pivot] = tmp;
    }
    const div = a[col][col];
    for (let j = col; j < 4; j++) a[col][j] /= div;
    for (let row = 0; row < 3; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      for (let j = col; j < 4; j++) a[row][j] -= factor * a[col][j];
    }
  }
  return [a[0][3], a[1][3], a[2][3]];
}

/** Fit a straight line (slope s, RMS residual rl) and parabola (curvature q,
 *  RMS residual rq) to the per-column mean ink row of a single shape. */
function fitTopProfile(shape: ConnectedShape, bitmapW: number): ProfileFit {
  const { x0, y0, x1, w, h, pixels } = shape;
  const colSumY = new Float64Array(w);
  const colCount = new Int32Array(w);

  for (const idx of pixels) {
    const px = idx % bitmapW;
    const py = (idx - px) / bitmapW;
    const lx = px - x0;
    colSumY[lx] += py - y0;
    colCount[lx]++;
  }

  const cx = (x0 + x1) / 2;
  const halfW = Math.max(w / 2, 0.5);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let lx = 0; lx < w; lx++) {
    if (colCount[lx] === 0) continue;
    xs.push((x0 + lx - cx) / halfW);
    ys.push(colSumY[lx] / colCount[lx] / h);
  }

  const n = xs.length;
  if (n < 2) {
    return { s: 0, q: 0, rl: 0, rq: 0 };
  }

  let sx = 0;
  let sx2 = 0;
  let sx3 = 0;
  let sx4 = 0;
  let sy = 0;
  let sxy = 0;
  let sx2y = 0;
  for (let i = 0; i < n; i++) {
    const x = xs[i];
    const y = ys[i];
    const x2 = x * x;
    sx += x;
    sx2 += x2;
    sx3 += x2 * x;
    sx4 += x2 * x2;
    sy += y;
    sxy += x * y;
    sx2y += x2 * y;
  }

  const denomL = n * sx2 - sx * sx;
  const s = Math.abs(denomL) > 1e-12 ? (n * sxy - sx * sy) / denomL : 0;
  const a0 = (sy - s * sx) / n;

  let sseL = 0;
  for (let i = 0; i < n; i++) {
    const err = ys[i] - (a0 + s * xs[i]);
    sseL += err * err;
  }
  const rl = Math.sqrt(sseL / n);

  if (n < 3) {
    return { s, q: 0, rl, rq: rl };
  }

  const quad = solve3x3(
    [
      [n, sx, sx2],
      [sx, sx2, sx3],
      [sx2, sx3, sx4],
    ],
    [sy, sxy, sx2y],
  );
  if (!quad) {
    return { s, q: 0, rl, rq: rl };
  }

  const [c0, c1, q] = quad;
  let sseQ = 0;
  for (let i = 0; i < n; i++) {
    const x = xs[i];
    const err = ys[i] - (c0 + c1 * x + q * x * x);
    sseQ += err * err;
  }
  const rq = Math.sqrt(sseQ / n);
  return { s, q, rl, rq };
}

/** Classify the above-letter mark shapes in a binary bitmap. */
export function classifyMark(bitmap: MarkBitmap): MarkClassification {
  const { shapes: rawShapes, totalInk } = findConnectedShapes(bitmap);
  if (totalInk === 0) return 'unknown';

  const minArea = Math.max(MARK_MIN_SHAPE_PIXELS, totalInk * MARK_MIN_SHAPE_INK_FRAC);
  const shapes = rawShapes.filter((sh) => sh.area >= minArea);

  // Rule 1: zero or more than two shapes.
  if (shapes.length === 0 || shapes.length > 2) return 'unknown';

  // Rules 2 & 3: two shapes.
  if (shapes.length === 2) {
    const [a, b] = shapes;
    const taller = Math.max(a.h, b.h);
    const topDiffOk = Math.abs(a.y0 - b.y0) <= taller * MARK_DIAERESIS_TOP_DIFF_FRAC;
    const areaRatioOk = Math.max(a.area, b.area) / Math.min(a.area, b.area) <= MARK_DIAERESIS_AREA_RATIO;
    const aspectOk = a.h / a.w <= MARK_DIAERESIS_MAX_ASPECT && b.h / b.w <= MARK_DIAERESIS_MAX_ASPECT;
    return topDiffOk && areaRatioOk && aspectOk ? 'diaeresis' : 'unknown';
  }

  // Single shape (Rules 4..11).
  const sh = shapes[0];
  const boxArea = sh.w * sh.h;

  // Rule 4: enclosed hole larger than 6% of its box -> ring.
  const holeArea = largestEnclosedHoleArea(sh, bitmap.w);
  if (holeArea > boxArea * MARK_RING_HOLE_FRAC) {
    return 'ring';
  }

  // Rule 5: roughly square and filling over 60% of its box -> dot.
  const aspectSym = Math.max(sh.w / sh.h, sh.h / sh.w);
  const fill = sh.area / boxArea;
  if (aspectSym <= MARK_DOT_MAX_ASPECT && fill > MARK_DOT_MIN_FILL) {
    return 'dot';
  }

  const { s, q, rl, rq } = fitTopProfile(sh, bitmap.w);
  const aspectWH = sh.w / sh.h;

  // Rule 6: wide, flat, low linear scatter -> macron.
  if (
    aspectWH > MARK_MACRON_MIN_ASPECT &&
    Math.abs(s) < MARK_MACRON_MAX_SLOPE &&
    rl < MARK_MACRON_MAX_RESIDUAL
  ) {
    return 'macron';
  }

  // Rules 7 & 8: strong curvature dominating slope.
  if (Math.abs(q) > MARK_CURVE_MIN_Q && Math.abs(q) >= Math.abs(s) * MARK_CURVE_TO_SLOPE_RATIO) {
    return q > 0 ? 'circumflex' : 'unknown';
  }

  // Rule 9: wide wavy profile with high quadratic scatter -> tilde.
  if (aspectWH > MARK_TILDE_MIN_ASPECT && rq > MARK_TILDE_MIN_RESIDUAL) {
    return 'tilde';
  }

  // Rule 10: slanted stroke -> acute (rising right, s < 0) or grave (falling right, s > 0).
  if (Math.abs(s) > MARK_SLANT_MIN_SLOPE) {
    return s < 0 ? 'acute' : 'grave';
  }

  // Rule 11: anything else.
  return 'unknown';
}
