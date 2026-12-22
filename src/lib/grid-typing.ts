import { EXTENDED_LATIN_ROWS } from './charsets';
import { UNASSIGNED_CHAR } from './maker-checks';

/** The one character a grid box takes from typed or pasted text (ADR 0107).
 * Null when it cannot name a drawing: a space, an emoji, □, or an accent with
 * no letter under it. More than one character gives the first. */
export function boxCharacter(text: string): string | null {
  const [char, next] = Array.from(text.normalize('NFC'));
  if (!char || char === UNASSIGNED_CHAR || /[\s\p{C}\p{M}]/u.test(char)) return null;
  // The list takes one 16 bit character per cell, which rules out most emoji.
  // The rest are the ones shown in color by default, and any symbol followed by
  // the mark that asks for the color version. ©, ® and ™ on their own are fine.
  if (char.codePointAt(0)! > 0xffff || /\p{Emoji_Presentation}/u.test(char) || /^[\u{fe0f}\u{200d}\u{20e3}]$/u.test(next ?? '')) return null;
  return char;
}

/** What was typed, given what the box held before. A box holds one character,
 * so typing beside it leaves two: drop the old one. */
export function typedText(before: string, value: string): string {
  const now = value.normalize('NFC');
  if (!before || now === before) return now;
  if (now.startsWith(before)) return now.slice(before.length);
  return now.endsWith(before) ? now.slice(0, -before.length) : now;
}

/** Whether text still being composed is already one whole letter or digit. Some
 * Android keyboards never finish a composition until the visitor moves on. A
 * bare accent is not whole: its letter is still to come. */
export function isWholeCharacter(text: string): boolean {
  return /^[\p{L}\p{N}]$/u.test(text.normalize('NFC'));
}

/** The lines with one cell set. An empty char puts □ back. */
export function withCell(lines: string[], row: number, cell: number, char: string): string[] {
  return lines.map((line, ri) => (ri === row ? Array.from(line).map((c, ci) => (ci === cell ? char || UNASSIGNED_CHAR : c)).join('') : line));
}

/** Where a character already is in the list, or null. */
export function findCharacter(lines: string[], char: string): { row: number; cell: number } | null {
  for (let row = 0; row < lines.length; row++) {
    const cell = Array.from(lines[row]).indexOf(char);
    if (cell >= 0) return { row, cell };
  }
  return null;
}

/** The accented letters not in the list yet. The symbols in EXTENDED_LATIN_ROWS
 * are left out: they are not letters. */
export function accentChoices(lines: string[]): string[] {
  const used = new Set(lines.join(''));
  return Array.from(EXTENDED_LATIN_ROWS.join('')).filter((c) => /\p{L}/u.test(c) && !used.has(c));
}
