import { readFileSync } from 'node:fs';
import * as fontkitNs from 'fontkit';
import { flattenPath } from '../src/lib/lean-spacing';

const fontkit: any = (fontkitNs as any).create ? fontkitNs : (fontkitNs as any).default;
const COMMAND: Record<string, string> = { moveTo: 'M', lineTo: 'L', quadraticCurveTo: 'Q', bezierCurveTo: 'C', closePath: 'Z' };

/** A built font as a reader's app shapes it: real kerning, real outlines. */
export function openFont(path: string) {
  const font = fontkit.create(readFileSync(path));
  const width = (text: string, kern = true): number =>
    font.layout(text, { kern, liga: false, calt: false }).positions.reduce((sum: number, p: { xAdvance: number }) => sum + p.xAdvance, 0);

  /** Outermost ink of a character on each row of 4 units. */
  const rows = (char: string) => {
    const commands = font.glyphForCodePoint(char.codePointAt(0)).path.commands.map((c: { command: string; args: number[] }) => {
      const type = COMMAND[c.command], a = c.args;
      if (type === 'C') return { type, x1: a[0], y1: a[1], x2: a[2], y2: a[3], x: a[4], y: a[5] };
      if (type === 'Q') return { type, x1: a[0], y1: a[1], x: a[2], y: a[3] };
      return { type, x: a[0], y: a[1] };
    });
    const out = new Map<number, [number, number]>();
    for (const contour of flattenPath(commands)) {
      contour.forEach(([bx, by], i) => {
        const [ax, ay] = contour[(i + contour.length - 1) % contour.length];
        for (let row = Math.ceil(Math.min(ay, by) / 4); row * 4 <= Math.max(ay, by); row++) {
          const x = ay === by ? [ax, bx] : [ax + ((row * 4 - ay) / (by - ay)) * (bx - ax)];
          const seen = out.get(row) ?? [Infinity, -Infinity];
          out.set(row, [Math.min(seen[0], ...x), Math.max(seen[1], ...x)]);
        }
      });
    }
    return out;
  };

  /** Closest the ink of two neighbouring characters comes on any shared row.
   * Below 0 they overlap. */
  const gap = (pair: string): number => {
    const [a, b] = Array.from(pair);
    const step = width(pair) - font.glyphForCodePoint(b.codePointAt(0)).advanceWidth;
    const left = rows(a), right = rows(b);
    let best = Infinity;
    for (const [row, [, x1]] of left) if (right.has(row)) best = Math.min(best, step + right.get(row)![0] - x1);
    return best;
  };

  /** Ink width of some text, without the room at either end. */
  const inkWidth = (text: string): number => {
    const chars = Array.from(text), first = chars[0], last = chars[chars.length - 1];
    const edges = (c: string) => [...rows(c).values()];
    return width(text) - font.glyphForCodePoint(last.codePointAt(0)).advanceWidth +
      Math.max(...edges(last).map(([, x]) => x)) - Math.min(...edges(first).map(([x]) => x));
  };
  return { font, width, gap, inkWidth };
}
