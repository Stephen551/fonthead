import { describe, expect, it } from 'vitest';
import { accentChoices, boxCharacter, findCharacter, isWholeCharacter, typedText, withCell } from '../src/lib/grid-typing';

describe('grid boxes', () => {
  it('takes one character, composed', () => {
    expect(boxCharacter('é')).toBe('é');
    expect(boxCharacter('e\u0301')).toBe('é');
    expect(boxCharacter('xyz')).toBe('x');
    for (const c of ['A', '7', '#', '*', '©', '™', 'ß']) expect(boxCharacter(c)).toBe(c);
  });

  it('refuses a space, an emoji, □ and a bare accent', () => {
    for (const c of ['', ' ', '\u00a0', '\t', '□', '😀', '⭐', '❤\ufe0f', '1\ufe0f\u20e3', '\u0301']) expect(boxCharacter(c)).toBeNull();
  });

  it('knows a whole letter or digit from a composition still under way', () => {
    for (const c of ['ñ', 'n\u0303', 'a', '7', 'ß']) expect(isWholeCharacter(c)).toBe(true);
    for (const c of ['', '´', '\u0301', '?', '□', 'ab', '´e']) expect(isWholeCharacter(c)).toBe(false);
  });

  it('works out what was typed beside the character already there', () => {
    expect(typedText('', 'b')).toBe('b');
    expect(typedText('a', 'ab')).toBe('b');
    expect(typedText('a', 'ba')).toBe('b');
    expect(typedText('a', 'b')).toBe('b');
    expect(typedText('a', '')).toBe('');
  });

  it('sets and clears one cell of the list', () => {
    expect(withCell(['AB', '□□'], 1, 0, 'é')).toEqual(['AB', 'é□']);
    expect(withCell(['AB', 'é□'], 1, 0, '')).toEqual(['AB', '□□']);
    expect(findCharacter(['AB', 'é□'], 'é')).toEqual({ row: 1, cell: 0 });
    expect(findCharacter(['AB'], 'é')).toBeNull();
  });

  it('offers accented letters not in the list', () => {
    const choices = accentChoices(['ABC', 'é□']);
    expect(choices).toContain('É');
    expect(choices).not.toContain('é');
    expect(choices).not.toContain('©');
  });
});
