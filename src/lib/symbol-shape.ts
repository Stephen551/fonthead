// Shape check for look-alike symbols (ADR 0099). The sheet reader can mix up
// marks that differ only by a small feature of shape, such as : and ;. Counting
// and measuring the separate pieces of ink in the cell settles those pairs.
// The check only removes names. It never supplies one.

/** A black and white sheet as binarizeFull returns it: RGBA bytes, ink is 0. */
export interface SheetInk {
  data: ArrayLike<number>;
  w: number;
  h: number;
}

export interface SymbolShape {
  /** Heights of the pieces of ink split by empty pixel rows, top to bottom. */
  stacked: number[];
  /** How many pieces of ink empty pixel columns split the cell into. */
  sideBySide: number;
  /** Size of the box around all the ink in the cell. */
  width: number;
  height: number;
}

export type ShapeVerdict = 'agrees' | 'disagrees' | 'cannot tell';

// Height of the lower blob divided by height of the upper blob, for : and ;
export const COLON_MAX_RATIO = 1.15;
export const SEMICOLON_MIN_RATIO = 1.25;
// Height divided by width of the single blob, for . and ,
export const PERIOD_MAX_RATIO = 1.08;
export const COMMA_MIN_RATIO = 1.15;

const LOOK_ALIKES = new Set(':;.,\'"!|');

/** Whether a character belongs to one of the four pairs the check knows. */
export function isLookAlike(ch: string): boolean {
  return LOOK_ALIKES.has(ch);
}

/** The measure that tells the character's pair apart, or null when the cell does
 *  not have the pieces that measure needs. */
export function lookAlikeMeasure(ch: string, shape: SymbolShape): number | null {
  if (ch === ':' || ch === ';') {
    return shape.stacked.length === 2 ? shape.stacked[1] / shape.stacked[0] : null;
  }
  if (ch === '.' || ch === ',') {
    return shape.stacked.length === 1 && shape.sideBySide === 1 ? shape.height / shape.width : null;
  }
  if (ch === "'" || ch === '"') return shape.sideBySide;
  if (ch === '!' || ch === '|') return shape.stacked.length;
  return null;
}

/** Which of the pair the shape shows, or null when it cannot decide. */
function shapeSays(ch: string, shape: SymbolShape): string | null {
  const m = lookAlikeMeasure(ch, shape);
  if (m === null) return null;
  if (ch === ':' || ch === ';') return m <= COLON_MAX_RATIO ? ':' : m >= SEMICOLON_MIN_RATIO ? ';' : null;
  if (ch === '.' || ch === ',') return m <= PERIOD_MAX_RATIO ? '.' : m >= COMMA_MIN_RATIO ? ',' : null;
  if (ch === "'" || ch === '"') return m === 1 ? "'" : m === 2 ? '"' : null;
  return m === 2 ? '!' : m === 1 ? '|' : null;
}

/** Check a look-alike character against the ink in its cell. A character outside
 *  the four pairs is always 'cannot tell'; callers ask isLookAlike first. */
export function checkSymbolShape(ch: string, shape: SymbolShape): ShapeVerdict {
  const says = isLookAlike(ch) ? shapeSays(ch, shape) : null;
  if (says === null) return 'cannot tell';
  return says === ch ? 'agrees' : 'disagrees';
}

/** Lengths of the runs of true values. */
function runLengths(on: boolean[]): number[] {
  const out: number[] = [];
  let run = 0;
  for (const v of on) {
    if (v) run++;
    else if (run) {
      out.push(run);
      run = 0;
    }
  }
  if (run) out.push(run);
  return out;
}

/** Measure the ink in one cell: columns x0 up to x1, rows y0 up to y1. */
export function measureSymbolCell(ink: SheetInk, x0: number, y0: number, x1: number, y1: number): SymbolShape {
  const rows = new Array<boolean>(Math.max(0, y1 - y0)).fill(false);
  const cols = new Array<boolean>(Math.max(0, x1 - x0)).fill(false);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (ink.data[(y * ink.w + x) * 4] === 0) {
        rows[y - y0] = true;
        cols[x - x0] = true;
      }
    }
  }
  const extent = (on: boolean[]) => (on.includes(true) ? on.lastIndexOf(true) - on.indexOf(true) + 1 : 0);
  return {
    stacked: runLengths(rows),
    sideBySide: runLengths(cols).length,
    width: extent(cols),
    height: extent(rows),
  };
}
