import { UNASSIGNED_CHAR } from './maker-checks';

export type BlankKind = 'letter' | 'digit' | 'accent' | 'symbol';
export type BlankFillEvent = { event: 'blank_fill'; meta: 'all' | 'some' } | { event: 'blank_fill_kind'; meta: BlankKind };

/** The kind of character a blank turned out to be. Any Latin letter outside
 * A to Z counts as an accent, so ø and ß do too. */
export function blankKind(char: string): BlankKind {
  if (/\p{Nd}/u.test(char)) return 'digit';
  if (/[A-Za-z]/.test(char)) return 'letter';
  if (/\p{L}/u.test(char)) return /\p{Script=Latin}/u.test(char) ? 'accent' : 'letter';
  return 'symbol';
}

/** The characters now standing where the list had □. Lines are compared place by
 * place. When the visitor changed how many characters a line has, or how many
 * lines there are, places no longer line up: then, if there are fewer blanks
 * than before, it is every character the list did not have. */
export function filledBlanks(before: string[], after: string[]): string[] {
  const a = before.map((l) => Array.from(l));
  const b = after.map((l) => Array.from(l));
  if (a.length === b.length && a.every((l, i) => l.length === b[i].length)) {
    return a.flatMap((l, i) => l.flatMap((c, j) => (c === UNASSIGNED_CHAR && b[i][j] !== UNASSIGNED_CHAR ? [b[i][j]] : [])));
  }
  const blanks = (rows: string[][]) => rows.flat().filter((c) => c === UNASSIGNED_CHAR).length;
  if (blanks(b) >= blanks(a)) return [];
  const known = new Set(a.flat());
  return b.flat().filter((c) => !known.has(c));
}

/** Counts, once per uploaded sheet, that a visitor filled blanks and built
 * (ADR 0107). Only the kinds are reported: never the characters, nor how many. */
export class BlankFillTracker {
  private list: string[] | null = null;

  /** The list a sheet starts with. Null for the built-in sample. */
  start(lines: string[] | null) {
    this.list = lines?.some((l) => l.includes(UNASSIGNED_CHAR)) ? lines : null;
  }

  /** The list was replaced by one of Fonthead's own layouts, which is not the
   * visitor filling a blank. */
  replace(lines: string[]) {
    if (this.list) this.start(lines);
  }

  /** A build finished with this list. */
  built(lines: string[]): BlankFillEvent[] {
    const filled = this.list ? filledBlanks(this.list, lines) : [];
    if (!filled.length) return [];
    this.list = null;
    const kinds = new Set(filled.map(blankKind));
    return [
      { event: 'blank_fill', meta: lines.some((l) => l.includes(UNASSIGNED_CHAR)) ? 'some' : 'all' },
      ...[...kinds].map((meta) => ({ event: 'blank_fill_kind' as const, meta })),
    ];
  }
}
