// Shape check for guarded symbols (ADR 0099, ADR 0100, ADR 0101). Thin strokes and dots
// are the marks the sheet reader mixes up, and a wrong one passes every other
// check. So a guarded character keeps its name only when the ink in its cell
// confirms it. The check only removes names. It never supplies one, and it
// never swaps one character for another.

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
  /** Mean inked column of the top third of the ink box minus that of the bottom
   *  third, divided by the box width. Positive leans like /, negative like \. */
  slant?: number;
  /** Top and bottom of the ink box as a share of the row band height, 0 at the
   *  top of the band and 1 at the bottom. */
  top?: number;
  bottom?: number;
  /** Ink pixels in the ink box divided by the area of the ink box. */
  fill?: number;
}

export type ShapeVerdict = 'agrees' | 'disagrees' | 'cannot tell';

/** Characters kept only when their shape confirms them. */
export const GUARDED_SYMBOLS = '|/\\!:;.,\'"-_`~';
const GUARDED = new Set(GUARDED_SYMBOLS);

/** Characters that are always blank: no rule was measured for them. */
const NEVER = new Set('`~');

// A row is tall enough for position rules when its band is at least this share
// of the median band height of the known letter rows.
export const ROW_TALL_ENOUGH_RATIO = 0.6;

// |: slant within this either side of 0, width over height at most this.
export const BAR_MAX_SLANT = 0.15;
export const BAR_MAX_WIDTH_RATIO = 0.2;
// / at least this slant, \ at most minus this.
export const SLASH_MIN_SLANT = 0.3;
// !: upper blob height over lower blob height at least this.
export const BANG_MIN_RATIO = 2.0;
// Lower blob height over upper blob height, for : and ;
export const COLON_MAX_RATIO = 1.15;
export const SEMICOLON_MIN_RATIO = 1.25;
// ' and ": bottom of the ink at most this far down the row.
export const QUOTE_MAX_BOTTOM = 0.5;
// ': slant at least this, and height over width at least this, so that a ` is
// not kept as ' (ADR 0101).
export const QUOTE_MIN_SLANT = -0.15;
export const QUOTE_MIN_HEIGHT_RATIO = 1.3;
// -: height over width at most this, centre between these.
export const HYPHEN_MAX_HEIGHT_RATIO = 0.7;
export const HYPHEN_MIN_CENTRE = 0.35;
export const HYPHEN_MAX_CENTRE = 0.65;
// -: ink fill at least this, so that a ~ is not kept as - (ADR 0101).
export const HYPHEN_MIN_FILL = 0.7;
// _: height over width at most this, centre at least this.
export const UNDERSCORE_MAX_HEIGHT_RATIO = 0.25;
export const UNDERSCORE_MIN_CENTRE = 0.68;
// . and , pair: top of each at least this, comma height over period height at least this.
export const PAIR_MIN_TOP = 0.5;
export const COMMA_MIN_HEIGHT_RATIO = 1.25;

/** Whether a character is in the guarded set. */
export function isGuarded(ch: string): boolean {
  return GUARDED.has(ch);
}

const oneBlob = (s: SymbolShape) => s.stacked.length === 1;
const twoStacked = (s: SymbolShape) => s.stacked.length === 2;

/** The verdict from a list of conditions that must all hold. */
const allOf = (...conditions: boolean[]): ShapeVerdict => (conditions.every(Boolean) ? 'agrees' : 'disagrees');

/** Check a guarded character against the ink in its cell. tallEnough says
 *  whether the row holds tall symbols, so that position in it means something.
 *  . and , answer 'cannot tell' here: only checkPeriodCommaPair can keep them.
 *  A character outside the guarded set is always 'cannot tell'. */
export function checkSymbolShape(ch: string, shape: SymbolShape, tallEnough = false): ShapeVerdict {
  if (!GUARDED.has(ch) || NEVER.has(ch) || ch === '.' || ch === ',') return 'cannot tell';
  const { slant, top, bottom } = shape;
  const positioned = tallEnough && top !== undefined && bottom !== undefined;
  const centre = positioned ? (top! + bottom!) / 2 : 0;
  switch (ch) {
    case '|':
      if (slant === undefined) return 'cannot tell';
      return allOf(oneBlob(shape), Math.abs(slant) <= BAR_MAX_SLANT, shape.width / shape.height <= BAR_MAX_WIDTH_RATIO);
    case '/':
      if (slant === undefined) return 'cannot tell';
      return allOf(oneBlob(shape), slant >= SLASH_MIN_SLANT);
    case '\\':
      if (slant === undefined) return 'cannot tell';
      return allOf(oneBlob(shape), slant <= -SLASH_MIN_SLANT);
    case '!':
      return allOf(twoStacked(shape) && shape.stacked[0] / shape.stacked[1] >= BANG_MIN_RATIO);
    case ':':
      return allOf(twoStacked(shape) && shape.stacked[1] / shape.stacked[0] <= COLON_MAX_RATIO);
    case ';':
      return allOf(twoStacked(shape) && shape.stacked[1] / shape.stacked[0] >= SEMICOLON_MIN_RATIO);
    case "'":
      if (!positioned || slant === undefined) return 'cannot tell';
      return allOf(
        oneBlob(shape),
        shape.sideBySide === 1,
        bottom! <= QUOTE_MAX_BOTTOM,
        slant >= QUOTE_MIN_SLANT,
        shape.height / shape.width >= QUOTE_MIN_HEIGHT_RATIO,
      );
    case '"':
      if (!positioned) return 'cannot tell';
      return allOf(shape.sideBySide === 2, bottom! <= QUOTE_MAX_BOTTOM);
    case '-':
      if (!positioned) return 'cannot tell';
      return allOf(
        oneBlob(shape),
        shape.height / shape.width <= HYPHEN_MAX_HEIGHT_RATIO,
        centre >= HYPHEN_MIN_CENTRE && centre <= HYPHEN_MAX_CENTRE,
        // measureGuardedCell always gives fill with top and bottom. A shape built
        // without it is checked on the other conditions only.
        shape.fill === undefined || shape.fill >= HYPHEN_MIN_FILL,
      );
    case '_':
      if (!positioned) return 'cannot tell';
      return allOf(oneBlob(shape), shape.height / shape.width <= UNDERSCORE_MAX_HEIGHT_RATIO, centre >= UNDERSCORE_MIN_CENTRE);
  }
  return 'cannot tell';
}

/** One cell the symbol rule named . or , with its shape and its row. */
export interface PairCell {
  ch: string;
  shape: SymbolShape | undefined;
  tallEnough: boolean;
}

/** The . and , rule: one cell cannot tell a period from a comma, so both are
 *  named together or not at all. Every cell the rule named . or , on the sheet
 *  is passed in. True keeps both; false blanks every one of them. */
export function checkPeriodCommaPair(cells: readonly PairCell[]): boolean {
  const periods = cells.filter((c) => c.ch === '.');
  const commas = cells.filter((c) => c.ch === ',');
  if (periods.length !== 1 || commas.length !== 1) return false;
  const fits = (c: PairCell) =>
    !!c.shape &&
    c.tallEnough &&
    oneBlob(c.shape) &&
    c.shape.sideBySide === 1 &&
    c.shape.top !== undefined &&
    c.shape.top >= PAIR_MIN_TOP;
  const [period, comma] = [periods[0], commas[0]];
  if (!fits(period) || !fits(comma)) return false;
  // If the reader had swapped the two names, the taller cell would be the one named .
  return comma.shape!.height / period.shape!.height >= COMMA_MIN_HEIGHT_RATIO;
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

/** measureSymbolCell plus slant, place in the row and ink fill, for the guarded set. The
 *  cell's rows y0 up to y1 must be the detected row band, since top and bottom
 *  are shares of it. A cell with no ink gets no slant, top, bottom or fill.
 *  Every cell with ink gets all four. */
export function measureGuardedCell(ink: SheetInk, x0: number, y0: number, x1: number, y1: number): SymbolShape {
  const base = measureSymbolCell(ink, x0, y0, x1, y1);
  if (base.height === 0 || base.width === 0) return base;
  const isInk = (x: number, y: number) => ink.data[(y * ink.w + x) * 4] === 0;
  const rowHasInk = (y: number) => {
    for (let x = x0; x < x1; x++) if (isInk(x, y)) return true;
    return false;
  };
  let inked = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (isInk(x, y)) inked++;
  let first = y0;
  while (!rowHasInk(first)) first++;
  let last = y1 - 1;
  while (!rowHasInk(last)) last--;
  const third = Math.max(1, Math.floor(base.height / 3));
  // Mean of the columns that have any ink in rows from up to to.
  const meanInkedColumn = (from: number, to: number) => {
    let sum = 0;
    let n = 0;
    for (let x = x0; x < x1; x++) {
      for (let y = from; y < to; y++) {
        if (isInk(x, y)) {
          sum += x;
          n++;
          break;
        }
      }
    }
    return n ? sum / n : 0;
  };
  const topMean = meanInkedColumn(first, first + third);
  const bottomMean = meanInkedColumn(last + 1 - third, last + 1);
  const band = y1 - y0;
  return {
    ...base,
    slant: (topMean - bottomMean) / base.width,
    top: (first - y0) / band,
    bottom: (last + 1 - y0) / band,
    fill: inked / (base.width * base.height),
  };
}
