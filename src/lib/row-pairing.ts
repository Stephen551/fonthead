import { mergeAccentBands } from './accents';

export interface DetectedRow {
  y0: number;
  y1: number;
  cells: [number, number][];
}

/** A row of the sheet as the review grid shows it. */
export interface PictureRow extends DetectedRow {
  /** How far a picture may reach past each side of its cell. More than 0 only
   * where an accent strip was joined: the cells are the letters', and an accent
   * can be wider than its letter. */
  reach: number;
}

const ACCENT_REACH = 0.15;

/** The picture row for each line of the list (ADR 0107). Accent strips are
 * joined to their letters by mergeAccentBands, the same rule sheetRowCount and
 * the font build use, so the pictures and the list count rows alike. A joined
 * row runs from its first band to its last and takes the cells of its tallest
 * band. Null when the rows and the lines do not match one to one.
 *
 * `last` is the pairing this sheet had before the list was edited. The joining
 * rule needs a line that is all blank or holds a letter with a mark above it, so
 * a row that starts with Ç stops pairing until the next letter is typed. The last
 * pairing is kept through that, as long as the number of lines is the same. */
export function pairRowsWithLines(rows: DetectedRow[], lines: string[], last: PictureRow[] | null = null): PictureRow[] | null {
  const joined = mergeAccentBands(rows.map((r) => [r.y0, r.y1]), lines.map((l) => l.normalize('NFC')));
  if (joined.length !== lines.length) return last?.length === lines.length ? last : null;
  return joined.map(([y0, y1]) => {
    const bands = rows.filter((r) => r.y0 >= y0 && r.y1 <= y1);
    const body = bands.reduce((a, b) => (b.y1 - b.y0 > a.y1 - a.y0 ? b : a));
    return { y0, y1, cells: body.cells, reach: bands.length > 1 ? Math.round((body.y1 - body.y0) * ACCENT_REACH) : 0 };
  });
}

/** Left and right edges of one picture: the cell widened by the row's reach,
 * never past the middle of the gap to its neighbour. */
export function pictureSpan(row: PictureRow, cell: number): [number, number] {
  const [x0, x1] = row.cells[cell];
  const left = cell > 0 ? (x0 - row.cells[cell - 1][1]) / 2 : Infinity;
  const right = cell + 1 < row.cells.length ? (row.cells[cell + 1][0] - x1) / 2 : Infinity;
  return [x0 - Math.max(0, Math.min(row.reach, left)), x1 + Math.max(0, Math.min(row.reach, right))];
}
