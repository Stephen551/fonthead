import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { BLANK_BUILD_MIN_NAMED, blankBuildPlan, UNASSIGNED_CHAR } from '../src/lib/maker-checks';
import { DEFAULT_TRACE, traceSheet } from '../src/lib/maker';

const ROOT = join(__dirname, '..');

function loadEngines() {
  const ctx: any = {
    console,
    Math,
    Uint8Array,
    Uint8ClampedArray,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    module: { exports: {} },
  };
  ctx.self = ctx;
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ['opentype.min.js', 'font-engine-builder.js']) {
    vm.runInContext(readFileSync(join(ROOT, 'public', 'assets', 'vendor', f), 'utf-8'), ctx, { filename: f });
  }
  vm.runInContext(readFileSync(join(ROOT, 'public', 'assets', 'tracer-core.js'), 'utf-8'), ctx, {
    filename: 'tracer-core.js',
  });
  return ctx;
}

describe('blankBuildPlan', () => {
  it('allows 62 named and 46 blank characters when □ is the sole problem', () => {
    const lines = [
      'ABCDEFGHIJKLM',
      'NOPQRSTUVWXYZ',
      'abcdefghijklm',
      'nopqrstuvwxyz',
      '0123456789',
      UNASSIGNED_CHAR.repeat(17),
      UNASSIGNED_CHAR.repeat(17),
      UNASSIGNED_CHAR.repeat(12),
    ];
    expect(BLANK_BUILD_MIN_NAMED).toBe(26);
    expect(blankBuildPlan(lines)).toEqual({ allowed: true, named: 62, blank: 46 });
    expect(blankBuildPlan(lines, 8)).toEqual({ allowed: true, named: 62, blank: 46 });
  });

  it('rejects 0 blanks', () => {
    const lines = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    expect(blankBuildPlan(lines)).toEqual({ allowed: false, named: 26, blank: 0 });
  });

  it('rejects 20 named and 5 blank (below minimum named threshold)', () => {
    const lines = ['ABCDEFGHIJKLMNOPQRST', UNASSIGNED_CHAR.repeat(5)];
    expect(blankBuildPlan(lines)).toEqual({ allowed: false, named: 20, blank: 5 });
  });

  it('rejects 62 named and 46 blank when a character is repeated', () => {
    const lines = [
      'ABCDEFGHIJKLA',
      'NOPQRSTUVWXYZ',
      'abcdefghijklm',
      'nopqrstuvwxyz',
      '0123456789',
      UNASSIGNED_CHAR.repeat(17),
      UNASSIGNED_CHAR.repeat(17),
      UNASSIGNED_CHAR.repeat(12),
    ];
    expect(blankBuildPlan(lines)).toEqual({ allowed: false, named: 62, blank: 46 });
  });

  it('rejects all blank', () => {
    const lines = [UNASSIGNED_CHAR.repeat(30)];
    expect(blankBuildPlan(lines)).toEqual({ allowed: false, named: 0, blank: 30 });
  });

  it('rejects when detected row count mismatches', () => {
    const lines = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', UNASSIGNED_CHAR.repeat(5)];
    expect(blankBuildPlan(lines, 3)).toEqual({ allowed: false, named: 26, blank: 5 });
  });
});

describe('mono trace and build skips □ cells', () => {
  it('produces no glyph at U+25A1 and one fewer glyph than the fully named sheet', async () => {
    const eng = loadEngines();
    const W = 520;
    const H = 180;
    const rgba = new Uint8ClampedArray(W * H * 4).fill(255);
    // Draw 4 clear black vertical bars representing 4 letter cells in one row.
    const cellXs = [40, 160, 280, 400];
    for (const cx of cellXs) {
      for (let y = 30; y < 140; y++) {
        for (let x = cx; x < cx + 56; x++) {
          const i = (y * W + x) * 4;
          rgba[i] = 0;
          rgba[i + 1] = 0;
          rgba[i + 2] = 0;
        }
      }
    }

    const baseTC = eng.TracerCore;
    const stubTC = {
      ...baseTC,
      binarizeFull: () => {
        const data = new Uint8ClampedArray(rgba);
        baseTC.binarizeRgbaInPlace(data, W, H, 128, false, 0);
        return { data, w: W, h: H, autoInverted: false, illuminated: false };
      },
      traceCellBitmap: async (cell: { w: number; h: number }) =>
        `<svg xmlns="http://www.w3.org/2000/svg"><path d="M 4 4 L ${cell.w - 4} 4 L ${cell.w - 4} ${cell.h - 4} L 4 ${cell.h - 4} Z"/></svg>`,
    };

    const prevTC = (window as any).TracerCore;
    const prevOT = (window as any).opentype;
    const prevEB = (window as any).estimateBBox;
    (window as any).TracerCore = stubTC;
    (window as any).opentype = eng.opentype;
    (window as any).estimateBBox = eng.estimateBBox;

    try {
      const fakeImg = { naturalWidth: W, naturalHeight: H, width: W, height: H } as unknown as HTMLImageElement;
      const opts = { ...DEFAULT_TRACE, fineDetail: false };

      const fullTrace = await traceSheet(fakeImg, ['ABCD'], opts);
      const blankTrace = await traceSheet(fakeImg, ['AB□D'], opts);

      expect(fullTrace.glyphs.map((g) => g.char)).toEqual(['A', 'B', 'C', 'D']);
      expect(blankTrace.glyphs.map((g) => g.char)).toEqual(['A', 'B', 'D']);

      const fullFont = eng.buildFontForStyle(fullTrace.glyphs, {
        familyName: 'FullTest',
        styleName: 'Regular',
        unitsPerEm: 1000,
      });
      const blankFont = eng.buildFontForStyle(blankTrace.glyphs, {
        familyName: 'BlankTest',
        styleName: 'Regular',
        unitsPerEm: 1000,
      });

      const fullParsed = eng.opentype.parse(fullFont.toArrayBuffer());
      const blankParsed = eng.opentype.parse(blankFont.toArrayBuffer());

      expect(blankParsed.charToGlyph(UNASSIGNED_CHAR).index).toBe(0);
      expect(blankParsed.glyphs.length).toBe(fullParsed.glyphs.length - 1);
      expect(blankParsed.charToGlyph('A').index).toBeGreaterThan(0);
      expect(blankParsed.charToGlyph('B').index).toBeGreaterThan(0);
      expect(blankParsed.charToGlyph('C').index).toBe(0);
      expect(blankParsed.charToGlyph('D').index).toBeGreaterThan(0);
    } finally {
      (window as any).TracerCore = prevTC;
      (window as any).opentype = prevOT;
      (window as any).estimateBBox = prevEB;
    }
  });
});
