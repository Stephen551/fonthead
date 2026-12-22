/** Counting only (ADR 0105): decides whether a detected cell holds two drawings
 * that overlap by columns. Nothing in the maker calls this. */

/** Each piece must span at least this share of the cell's ink height. */
export const SPLIT_MIN_PIECE_HEIGHT = 0.65;
/** The pieces must share less than this much of the narrower piece's width. */
export const SPLIT_MAX_OVERLAP = 0.35;
/** The cell must be at least this many times the median cell width of its row. */
export const SPLIT_MIN_WIDTH_RATIO = 1.75;

export interface PieceBox {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export interface CellSplit {
  left: PieceBox;
  right: PieceBox;
  leftHeight: number;
  rightHeight: number;
  overlap: number;
  widthRatio: number;
  split: boolean;
}

/** Connected pieces of ink (diagonal neighbours count), with inclusive boxes. */
export function inkPieces(ink: ArrayLike<number>, w: number, h: number): PieceBox[] {
  const seen = new Uint8Array(w * h);
  const pieces: PieceBox[] = [];
  for (let start = 0; start < w * h; start++) {
    if (!ink[start] || seen[start]) continue;
    seen[start] = 1;
    const stack = [start];
    const box = { x0: w, x1: -1, y0: h, y1: -1 };
    while (stack.length) {
      const at = stack.pop()!;
      const x = at % w;
      const y = (at - x) / w;
      box.x0 = Math.min(box.x0, x);
      box.x1 = Math.max(box.x1, x);
      box.y0 = Math.min(box.y0, y);
      box.y1 = Math.max(box.y1, y);
      for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
          const next = ny * w + nx;
          if (ink[next] && !seen[next]) {
            seen[next] = 1;
            stack.push(next);
          }
        }
      }
    }
    pieces.push(box);
  }
  return pieces;
}

/** Measure one cell. Null when its ink is not exactly two pieces. */
export function measureCellSplit(ink: ArrayLike<number>, w: number, h: number, medianCellWidth: number): CellSplit | null {
  const pieces = inkPieces(ink, w, h);
  if (pieces.length !== 2) return null;
  const [left, right] = pieces.sort((a, b) => a.x0 - b.x0);
  const inkHeight = Math.max(left.y1, right.y1) - Math.min(left.y0, right.y0) + 1;
  const leftHeight = (left.y1 - left.y0 + 1) / inkHeight;
  const rightHeight = (right.y1 - right.y0 + 1) / inkHeight;
  const shared = Math.max(0, Math.min(left.x1, right.x1) - right.x0 + 1);
  const overlap = shared / Math.min(left.x1 - left.x0 + 1, right.x1 - right.x0 + 1);
  const widthRatio = w / medianCellWidth;
  const split =
    leftHeight >= SPLIT_MIN_PIECE_HEIGHT &&
    rightHeight >= SPLIT_MIN_PIECE_HEIGHT &&
    overlap < SPLIT_MAX_OVERLAP &&
    widthRatio >= SPLIT_MIN_WIDTH_RATIO;
  return { left, right, leftHeight, rightHeight, overlap, widthRatio, split };
}
