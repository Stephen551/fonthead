import { describe, expect, it } from 'vitest';
import { classifyMark, composeAccent, type MarkBitmap } from '../src/lib/accent-reader-plan';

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
