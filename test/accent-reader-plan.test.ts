import { describe, expect, it } from 'vitest';
import { addStemReference, classifyMark, composeAccent, decideRowCase, stemConfirmed, type MarkBitmap, type StemReference } from '../src/lib/accent-reader-plan';

function makeBitmap(w: number, h: number): MarkBitmap {
  return { w, h, data: new Uint8Array(w * h) };
}

function fillRect(bm: MarkBitmap, x0: number, y0: number, x1: number, y1: number) {
  for (let y = Math.max(0, y0); y <= Math.min(bm.h - 1, y1); y++) {
    for (let x = Math.max(0, x0); x <= Math.min(bm.w - 1, x1); x++) {
      bm.data[y * bm.w + x] = 1;
    }
  }
}

function drawDisk(bm: MarkBitmap, cx: number, cy: number, r: number) {
  const r2 = r * r;
  for (let y = 0; y < bm.h; y++) {
    for (let x = 0; x < bm.w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r2) bm.data[y * bm.w + x] = 1;
    }
  }
}

function drawSegment(bm: MarkBitmap, x0: number, y0: number, x1: number, y1: number, radius = 1.6) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2 + 1;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    drawDisk(bm, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius);
  }
}

describe('composeAccent', () => {
  it('composes valid Latin-1 and Latin Extended-A accented letters', () => {
    expect(composeAccent('A', 'tilde')).toBe('Ã');
    expect(composeAccent('e', 'acute')).toBe('é');
    expect(composeAccent('i', 'diaeresis')).toBe('ï');
    expect(composeAccent('u', 'ring')).toBe('ů');
    expect(composeAccent('q', 'tilde')).toBeNull();
    expect(composeAccent('Z', 'dot')).toBe('Ż');
  });

  it('rejects non-ASCII or multi-character bases', () => {
    expect(composeAccent('1', 'acute')).toBeNull();
    expect(composeAccent('ab', 'acute')).toBeNull();
    expect(composeAccent('', 'acute')).toBeNull();
  });
});

describe('classifyMark', () => {
  it('classifies a stroke rising to the right as acute', () => {
    const bm = makeBitmap(36, 28);
    drawSegment(bm, 8, 22, 26, 5, 2.0);
    expect(classifyMark(bm)).toBe('acute');
  });

  it('classifies a stroke falling to the right as grave', () => {
    const bm = makeBitmap(36, 28);
    drawSegment(bm, 8, 5, 26, 22, 2.0);
    expect(classifyMark(bm)).toBe('grave');
  });

  it('classifies a hat shape as circumflex', () => {
    const bm = makeBitmap(44, 28);
    drawSegment(bm, 6, 22, 22, 5, 2.0);
    drawSegment(bm, 22, 5, 38, 22, 2.0);
    expect(classifyMark(bm)).toBe('circumflex');
  });

  it('classifies a V shape as unknown (caron/breve left blank)', () => {
    const bm = makeBitmap(44, 28);
    drawSegment(bm, 6, 5, 22, 22, 2.0);
    drawSegment(bm, 22, 22, 38, 5, 2.0);
    expect(classifyMark(bm)).toBe('unknown');
  });

  it('classifies a wave shape as tilde', () => {
    const bm = makeBitmap(52, 28);
    for (let x = 6; x <= 46; x++) {
      const t = (x - 6) / 40;
      const y = 14 - Math.sin(t * 2 * Math.PI) * 6;
      drawDisk(bm, x, y, 2.0);
    }
    expect(classifyMark(bm)).toBe('tilde');
  });

  it('classifies a flat bar as macron', () => {
    const bm = makeBitmap(48, 20);
    fillRect(bm, 6, 8, 41, 12);
    expect(classifyMark(bm)).toBe('macron');
  });

  it('classifies two dots side by side as diaeresis', () => {
    const bm = makeBitmap(44, 24);
    drawDisk(bm, 13, 12, 4.5);
    drawDisk(bm, 30, 12, 4.5);
    expect(classifyMark(bm)).toBe('diaeresis');
  });

  it('classifies a hollow circle as ring', () => {
    const bm = makeBitmap(32, 32);
    for (let y = 0; y < bm.h; y++) {
      for (let x = 0; x < bm.w; x++) {
        const d = Math.hypot(x - 16, y - 16);
        if (d >= 6 && d <= 10.5) bm.data[y * bm.w + x] = 1;
      }
    }
    expect(classifyMark(bm)).toBe('ring');
  });

  it('classifies one solid dot as dot', () => {
    const bm = makeBitmap(24, 24);
    drawDisk(bm, 12, 12, 5.0);
    expect(classifyMark(bm)).toBe('dot');
  });

  it('classifies three dots as unknown', () => {
    const bm = makeBitmap(56, 24);
    drawDisk(bm, 10, 12, 4.0);
    drawDisk(bm, 28, 12, 4.0);
    drawDisk(bm, 46, 12, 4.0);
    expect(classifyMark(bm)).toBe('unknown');
  });
});

describe('decideRowCase', () => {
  it('returns the shared case when height and vote are both available and agree', () => {
    const res = decideRowCase({
      bareLetters: ['A', 'E', 'N', 'R'],
      rowMedianBodyH: 138,
      capMedianBodyH: 140,
      lowMedianBodyH: 95,
    });
    expect(res.heightCase).toBe('upper');
    expect(res.voteCase).toBe('upper');
    expect(res.rowCase).toBe('upper');
  });

  it('returns undecided when height and vote are both available and disagree', () => {
    const res = decideRowCase({
      bareLetters: ['e', 'e', 'e', 'n'],
      rowMedianBodyH: 138,
      capMedianBodyH: 140,
      lowMedianBodyH: 95,
    });
    expect(res.heightCase).toBe('upper');
    expect(res.voteCase).toBe('lower');
    expect(res.rowCase).toBe('undecided');
  });

  it('uses height case when height is available and vote is not available', () => {
    const res = decideRowCase({
      bareLetters: ['O', 'O', 'U', 'S'],
      rowMedianBodyH: 96,
      capMedianBodyH: 140,
      lowMedianBodyH: 95,
    });
    expect(res.heightCase).toBe('lower');
    expect(res.voteCase).toBeNull();
    expect(res.rowCase).toBe('lower');
  });

  it('uses vote case when height is not available and vote is available', () => {
    const res = decideRowCase({
      bareLetters: ['A', 'A', 'E', 'E', 'n'],
      rowMedianBodyH: 110,
      capMedianBodyH: 110,
      lowMedianBodyH: 100, // ratio 1.1 < 1.2 -> height unavailable
    });
    expect(res.heightCase).toBeNull();
    expect(res.voteCase).toBe('upper');
    expect(res.rowCase).toBe('upper');
  });

  it('returns undecided when neither height nor vote is available', () => {
    const res = decideRowCase({
      bareLetters: ['e', 'E', 'a', 'A'],
      rowMedianBodyH: 100,
      capMedianBodyH: null,
      lowMedianBodyH: null,
    });
    expect(res.heightCase).toBeNull();
    expect(res.voteCase).toBeNull();
    expect(res.rowCase).toBe('undecided');
  });

  it('ignores look-alike letters: e e e o o o o o gives 3 lowercase votes -> lower', () => {
    const res = decideRowCase({
      bareLetters: ['e', 'e', 'e', 'O', 'O', 'O', 'O', 'O'],
    });
    expect(res.lowerVotes).toBe(3);
    expect(res.upperVotes).toBe(0);
    expect(res.voteCase).toBe('lower');
    expect(res.rowCase).toBe('lower');
  });

  it('ignores look-alike letters: o o o c s u gives 0 votes -> undecided', () => {
    const res = decideRowCase({
      bareLetters: ['o', 'o', 'o', 'c', 's', 'u'],
    });
    expect(res.lowerVotes).toBe(0);
    expect(res.upperVotes).toBe(0);
    expect(res.voteCase).toBeNull();
    expect(res.rowCase).toBe('undecided');
  });
});

describe('stemConfirmed (a thin stem needs its height to agree, ADR 0103)', () => {
  const ref = () => {
    const made: StemReference = { xHeights: [], tallHeights: [] };
    addStemReference(made, 'abcdefghijklm', [50, 80, 50, 80, 50, 80, 70, 80, 66, 88, 80, 80, 50]);
    return made;
  };

  it('takes x-height and tall letters from a known row and skips the rest', () => {
    expect(ref()).toEqual({ xHeights: [50, 50, 50, 50], tallHeights: [80, 80, 80, 80, 80, 80] });
  });

  it('ignores a row whose cells do not line up with its letters', () => {
    const made: StemReference = { xHeights: [], tallHeights: [] };
    addStemReference(made, 'abc', [50, 80]);
    expect(made).toEqual({ xHeights: [], tallHeights: [] });
  });

  it('keeps i at x-height and l at full height', () => {
    expect(stemConfirmed('i', 'i', 51, ref())).toBe(true);
    expect(stemConfirmed('1', 'i', 51, ref())).toBe(true);
    expect(stemConfirmed('l', 'l', 79, ref())).toBe(true);
  });

  it('blanks when the height says the other letter, as on the Times italic sheets', () => {
    expect(stemConfirmed('l', 'l', 51, ref())).toBe(false);
    expect(stemConfirmed('i', 'i', 79, ref())).toBe(false);
    expect(stemConfirmed('l', 'l', 65, ref())).toBe(false);
  });

  it('blanks when the sheet gives no height to compare with', () => {
    expect(stemConfirmed('i', 'i', 50, { xHeights: [], tallHeights: [] })).toBe(false);
    expect(stemConfirmed('i', 'i', 50, { xHeights: [50], tallHeights: [] })).toBe(false);
    expect(stemConfirmed('i', 'i', 50, { xHeights: [50], tallHeights: [59] })).toBe(false);
    expect(stemConfirmed('i', 'i', 50, { xHeights: [50], tallHeights: [60] })).toBe(true);
  });

  it('never confirms a stem in a capital row, including an l raised to L', () => {
    expect(stemConfirmed('I', 'I', 80, ref())).toBe(false);
    expect(stemConfirmed('l', 'L', 80, ref())).toBe(false);
  });

  it('leaves every other letter alone', () => {
    expect(stemConfirmed('e', 'e', 80, { xHeights: [], tallHeights: [] })).toBe(true);
    expect(stemConfirmed('L', 'L', 80, { xHeights: [], tallHeights: [] })).toBe(true);
  });
});
