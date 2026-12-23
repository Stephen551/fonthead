// fonthead.dev — maker orchestration (client-only).
//
// Drives the vendored font engine: traces an alphabet-sheet image into glyph
// paths on the main thread (TracerCore + Potrace), then hands the glyphs to the
// classic Web Worker that builds OTF / TTF / WOFF / WOFF2. The engine modules
// are served verbatim from /assets and expose window globals; this module is
// the thin, typed bridge to them. It only ever runs in the browser.

/* eslint-disable @typescript-eslint/no-explicit-any */
import { fixSfntChecksums } from './sfnt';
import type { SheetInk } from './symbol-shape';
import { alignGlyphBaselines, type BaselineBounds } from './baseline';
import { recoverRowExtent, guardRowPadding } from './row-extent';
import { chooseAutoSpacing, hasStraightUprightStems, type SpacingSample } from './spacing';
import { latinAccent, charsetCharacters, validateCharset, mergeAccentBands, hasCombiningMark, isExpectedAccentMark } from './accents';
import { assignAccentMarks, type AccentOwnership } from './accent-marks';
import { repairSupplementDescenders } from './supplement-repair';
import { flattenPath, spaceLeaning, uprightExtent, type PairAdjustment } from './lean-spacing';
import { shortRowCharset, spacingProblems, UNASSIGNED_CHAR } from './maker-checks';
import { EXTENDED_LATIN_ROWS } from './charsets';

const w = () => window as any;

function arrayMax(arr: ArrayLike<number>, start = 0, end = arr.length): number {
  let m = -Infinity;
  for (let i = start; i < end; i++) if (arr[i] > m) m = arr[i];
  return m;
}

function arrayMin(arr: ArrayLike<number>, start = 0, end = arr.length): number {
  let m = Infinity;
  for (let i = start; i < end; i++) if (arr[i] < m) m = arr[i];
  return m;
}

// Cap raw phone camera captures (>3200px long edge, e.g. 4080x1884 / 12MP) once
// on first read so geometry probes, row tracing, and fine-detail supersampling
// share one coordinate space while keeping 3000px Extended Latin sheets 1:1.
const MAX_MONO_DIM = 3200;
const _monoSourceCache = new WeakMap<object, HTMLCanvasElement>();

function prepMonoSource(img: HTMLImageElement | ImageBitmap): {
  src: HTMLImageElement | ImageBitmap | HTMLCanvasElement;
  w: number;
  h: number;
} {
  const iw = (img as HTMLImageElement).naturalWidth ?? (img as ImageBitmap).width;
  const ih = (img as HTMLImageElement).naturalHeight ?? (img as ImageBitmap).height;
  if (Math.max(iw, ih) <= MAX_MONO_DIM || typeof document === 'undefined') {
    return { src: img, w: iw, h: ih };
  }
  let cached = _monoSourceCache.get(img as object);
  if (!cached) {
    const scale = MAX_MONO_DIM / Math.max(iw, ih);
    const cw = Math.max(1, Math.round(iw * scale));
    const ch = Math.max(1, Math.round(ih * scale));
    const c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext('2d');
    if (!ctx) return { src: img, w: iw, h: ih };
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(img as CanvasImageSource, 0, 0, cw, ch);
    cached = c;
    _monoSourceCache.set(img as object, c);
  }
  return { src: cached, w: cached.width, h: cached.height };
}

/** Hard gate: run the engine's own validateFont; throw (drop the font) if it
 *  fails. Mirrors the source tool, which never ships a font that fails. */
async function assertValid(bytes?: Uint8Array): Promise<void> {
  if (!bytes) throw new Error('no font was produced');
  const vf = w().validateFont;
  if (!vf) return; // validator not loaded — skip rather than block
  const r = await vf(bytes);
  if (r && r.ok === false) {
    const msg = (r.errors || []).map((e: any) => e.message || e.code).join('; ');
    throw new Error('font failed validation: ' + (msg || 'unknown'));
  }
}

export interface TraceOpts {
  threshold: number;
  invert: boolean;
  weight: number;
  turdsize: number;
  alphamax: number;
  opttolerance: number;
  optcurve: boolean;
  // opt-in: resample each glyph from the source at higher resolution before
  // the threshold, so serifs and sharp corners survive. Off by default.
  fineDetail: boolean;
}

export const DEFAULT_TRACE: TraceOpts = {
  threshold: 128,
  invert: false,
  weight: 0,
  turdsize: 2,
  alphamax: 1.0,
  opttolerance: 0.15,
  optcurve: true,
  fineDetail: false,
};

// Mono trace presets (mirrors the source tracer's glyph / logo / sketch).
export const TRACE_PRESETS: Record<string, TraceOpts> = {
  glyph: { ...DEFAULT_TRACE, opttolerance: 0.15, turdsize: 2, alphamax: 1.0 },
  logo: { ...DEFAULT_TRACE, opttolerance: 0.2, turdsize: 4, alphamax: 1.0 },
  sketch: { ...DEFAULT_TRACE, opttolerance: 0.4, turdsize: 8, alphamax: 1.2 },
};

// Sheet-level color knobs passed to the color build (re-run analysis).
export interface ColorOpts {
  K?: number;
  stops?: number;
  bgDist?: number;
  outline?: boolean;
  gloss?: boolean;
  fineDetail?: boolean;
  /** Letter spacing, percent of UPM per side. 0/unset measures the letterforms. */
  spacingPct?: number;
}
export const DEFAULT_COLOR_OPTS: ColorOpts = { K: 3, stops: 5, bgDist: 20, outline: false, gloss: false, fineDetail: false };

export interface Glyph {
  char: string;
  italic: boolean;
  paths: string[];
  cellW: number;
  cellH: number;
  baselineYInCell: number;
  /**
   * Optional OpenType-style variant tag (`.cv01`, `.cv02`, ...) for the natural
   * variation build. Bases carry none; variant sheets are merged in carrying one.
   * Variant glyphs are appended unicode-less so the cmap and base GIDs stay stable.
   */
  variantSuffix?: string;
  /** Keeps supplement drawings out of the base alphabet's baseline references. */
  supplement?: boolean;
  /** Set only when the first trace of the cell came back empty: which later try
   *  in rowToGlyphs drew it. Diagnostic only; the font build ignores it. */
  traceTry?: 2 | 3;
}

/** How many drawings in a build needed the second or third try, and which. */
export function retraceSummary(glyphs: Glyph[]): { retraced: number; retracedBy: Record<string, 2 | 3> } {
  const retried = glyphs.filter((g) => g.traceTry);
  return {
    retraced: retried.length,
    retracedBy: Object.fromEntries(retried.map((g) => [g.char + (g.variantSuffix ?? ''), g.traceTry!])),
  };
}

/**
 * Merge a natural-variation palette (the same hand drawn N times, differing only
 * in the exit flick) into one glyph list for a single build.
 *
 * `sheets[0]` is the base (carried through with no suffix). Each later sheet `i`
 * contributes `.cv0i` variants, but only for chars that exist in the base — an
 * orphan variant (no matching base letter) is dropped, and a base letter missing
 * from a variant sheet simply gets fewer variants. A single sheet is returned
 * unchanged, so the default one-sheet build never grows a variant. Pure: never
 * mutates the input glyphs.
 */
export function mergeVariantSheets(sheets: Glyph[][]): Glyph[] {
  if (sheets.length === 0) return [];
  const base = sheets[0];
  if (sheets.length === 1) return base;

  const baseChars = new Set(base.map((g) => g.char));
  const out: Glyph[] = [...base];
  for (let i = 1; i < sheets.length; i++) {
    const suffix = '.cv' + String(i).padStart(2, '0');
    for (const g of sheets[i]) {
      if (baseChars.has(g.char)) out.push({ ...g, variantSuffix: suffix });
    }
  }
  return out;
}

/** Normalize a variation sheet's pixel scale to the base sheet when the two
 *  sheets were photographed or exported at substantially different resolutions
 *  (>12% body-height difference). Leaves same-resolution natural handwriting
 *  variation completely untouched. */
export function matchVariantSheetScale(base: Glyph[], variant: Glyph[]): Glyph[] {
  if (!base.length || !variant.length) return variant;
  const est = typeof window !== 'undefined' ? w().estimateBBox : null;
  const medianHeight = (glyphs: Glyph[], re: RegExp): number | null => {
    const hs: number[] = [];
    for (const g of glyphs) {
      if (g.variantSuffix || !re.test(g.char)) continue;
      if (est) {
        let minY = Infinity, maxY = -Infinity;
        for (const d of g.paths) {
          const bb = est(d);
          if (!bb) continue;
          if (bb.minY < minY) minY = bb.minY;
          if (bb.maxY > maxY) maxY = bb.maxY;
        }
        if (maxY > minY) hs.push(maxY - minY);
      } else if (g.cellH > 0) {
        hs.push(g.cellH);
      }
    }
    if (hs.length < 3) return null;
    hs.sort((a, b) => a - b);
    const mid = hs.length >> 1;
    return hs.length % 2 ? hs[mid] : (hs[mid - 1] + hs[mid]) / 2;
  };
  const bLower = medianHeight(base, /^[acemnorsuvwxz]$/);
  const vLower = medianHeight(variant, /^[acemnorsuvwxz]$/);
  const bCaps = medianHeight(base, /^[BEFHIKLMNPTXYZ]$/) ?? medianHeight(base, /^[A-Z]$/);
  const vCaps = medianHeight(variant, /^[BEFHIKLMNPTXYZ]$/) ?? medianHeight(variant, /^[A-Z]$/);
  const ratio =
    bLower && vLower ? bLower / vLower : bCaps && vCaps ? bCaps / vCaps : null;
  if (!ratio || !Number.isFinite(ratio) || (ratio >= 0.72 && ratio <= 1.38)) return variant;
  return variant.map((g) => ({
    ...g,
    cellW: g.cellW * ratio,
    cellH: g.cellH * ratio,
    baselineYInCell: g.baselineYInCell * ratio,
    paths: g.paths.map((d) =>
      d.replace(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?/gi, (n) =>
        String(Math.round(Number(n) * ratio * 10000) / 10000),
      ),
    ),
  }));
}

/** A supplement adds cmap entries, never alternates or replacements. */
export function mergeSupplementSheet(base: Glyph[], supplement: Glyph[]): Glyph[] {
  const seen = new Set(base.map(g => g.char));
  const out = base.slice();
  for (const g of supplement) {
    if (seen.has(g.char)) continue;
    seen.add(g.char);
    const { variantSuffix: _variant, ...ordinary } = g;
    out.push({ ...ordinary, supplement: true });
  }
  return out;
}

/** Register a separately drawn sheet in the base sheet's pixel space before
 * the writer chooses its single font-wide scale. Detached marks never vote
 * in the height measurement; below marks and descenders aren't references. */
export function matchSupplementSize(
  base: Glyph[], supplement: Glyph[], measure: (g: Glyph) => BaselineBounds | null = measureBaselineBounds,
): Glyph[] {
  const heights = (glyphs: Glyph[], capitals: boolean): number | null => {
    const collect = (pattern: RegExp) => glyphs.flatMap(g => {
      const a = latinAccent(g.char), c = a?.base ?? g.char;
      if (g.variantSuffix || a?.below || !pattern.test(c)) return [];
      const b = measure(g);
      const h = b ? (b.baseBottom ?? b.bottom) - (b.baseTop ?? b.top) : 0;
      return Number.isFinite(h) && h > 0 ? [h] : [];
    }).sort((a, b) => a - b);
    // Use baseline.ts's flat capitals first. Repeated pointed A's and round
    // overshoots on accent sheets otherwise make E/I/T too small.
    let samples = collect(capitals ? /^[BEFHIKLMNPTXYZ]$/ : /^[acemnorsuvwxz]$/);
    if (capitals && !samples.length) samples = collect(/^[A-Z]$/);
    const mid = samples.length >> 1;
    return samples.length ? samples.length % 2 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2 : null;
  };
  const baseCaps = heights(base, true), extraCaps = heights(supplement, true);
  const baseLower = heights(base, false), extraLower = heights(supplement, false);
  const capRatio = baseCaps && extraCaps ? baseCaps / extraCaps : null;
  const lowerRatio = baseLower && extraLower ? baseLower / extraLower : null;
  if (!capRatio && !lowerRatio) throw new Error('Could not match the accents sheet size. Include clear capital or lowercase letters on both sheets.');
  const scaled = supplement.map(g => {
    const factor = /^\p{Ll}$/u.test(g.char) ? lowerRatio ?? capRatio! : capRatio ?? lowerRatio!;
    const { variantSuffix: _variant, ...ordinary } = g;
    return { ...ordinary, cellW: g.cellW * factor, cellH: g.cellH * factor,
      baselineYInCell: g.baselineYInCell * factor,
      // Potrace supplies absolute M/L/C/Q paths. A uniform scale applies to
      // every coordinate, including curve controls, without altering topology.
      paths: g.paths.map(d => d.replace(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?/gi, n => String(Math.round(Number(n) * factor * 10000) / 10000))),
    };
  });
  const alignedBase = alignGlyphBaselines(base.filter(g => !g.variantSuffix), measure).glyphs;
  const aligned = alignGlyphBaselines([...alignedBase, ...scaled], measure, { accentsOnly: true }).glyphs.slice(alignedBase.length);
  const repaired = repairSupplementDescenders(alignedBase, aligned, paths => {
    const path = w().svgPathToOpentypePath(paths.join(' '), (x: number, y: number) => [x, y], false);
    if (!path.commands.length) return null;
    const b = path.getBoundingBox();
    return { minX: b.x1, minY: b.y1, maxX: b.x2, maxY: b.y2 };
  });
  (globalThis as unknown as { __lastSupplementRepairs?: object }).__lastSupplementRepairs = repaired.repairs;
  return repaired.glyphs;
}

export interface FontResult {
  joinFit?: 'compact' | 'smooth' | 'standard';
  /** Degrees the alphabet leans, when it was spaced stood upright (ADR 0108). */
  lean?: number;
  otf?: Uint8Array;
  ttf?: Uint8Array;
  woff?: Uint8Array;
  woff2?: Uint8Array;
  _hinting?: any;
}

export type Progress = (step: string, message: string) => void;

// What the built-in sample sheet contains (3 clean rows). The sample button
// sets the charset to match this exactly.
export const SAMPLE_CHAR_LINES = [
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  'abcdefghijklmnopqrstuvwxyz',
  '0123456789',
];

// The editable default for an uploaded sheet — includes a punctuation row.
// The user corrects this to match whatever their sheet actually has.
export const DEFAULT_CHAR_LINES = [
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  'abcdefghijklmnopqrstuvwxyz',
  '0123456789',
  ".,!?:;'-&@#",
];

// Back-compat alias (the sample generators render this).
export const ROW_CHARS = SAMPLE_CHAR_LINES;

/** Parse a charset textarea (one row per line) into non-empty rows. */
export function parseCharset(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trimEnd().normalize('NFC'))
    .filter((l) => l.length > 0);
}

// Cache-buster for the vendored engine: the content hash injected at build
// (astro.config.mjs engineVersion(), same token the make.astro <script> tags use),
// so any engine edit busts the worker too. The worker reads this ?v off its own URL
// and propagates it to every importScripts — never hand-bump a version again.
declare const __ENGINE_V__: string;
const ENGINE_VERSION = typeof __ENGINE_V__ === 'string' ? __ENGINE_V__ : '0.8.59';

/** Resolve once the vendored engine globals are present on window. */
export function waitForEngine(timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    const ready = () =>
      w().TracerCore && w().buildFontForStyle && w().estimateBBox && w().Potrace && w().wrapAsWoff2 && w().validateFont;
    if (ready()) return resolve();
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (ready()) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(iv);
        reject(new Error('font engine did not load'));
      }
    }, 50);
  });
}

// ---- main-thread tracing ---------------------------------------------------

// The cell slicers the mono path can use on a row. 'auto' is the default
// cascade; the others force one slicer so a user can rescue a mis-cut row.
export type SlicerKind = 'auto' | 'whitespace' | 'anchored' | 'components' | 'ownership';
type PickedSlicer = Exclude<SlicerKind, 'auto'>;

/** A valley can cut through a neighboring row's tip. Ignore an isolated run
 * only when its shallow ink actually continues beyond this band's edge. A
 * detached dot or decorative mark wholly inside the row is never discarded. */
export function dropForeignRowFragments(data: Uint8ClampedArray, W: number, y0: number, y1: number, ranges: number[][]): number[][] {
  const H = data.length / (4 * W), h = y1 - y0;
  const ink = (x: number, y: number) => x >= 0 && x < W && y >= 0 && y < H && data[(y * W + x) * 4] === 0;
  return ranges.filter(([x0, x1]) => {
    let top = y1, bottom = y0 - 1;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      if (ink(x, y)) { top = Math.min(top, y); bottom = Math.max(bottom, y); }
    }
    const crosses = (inside: number, outside: number) => {
      for (let x = x0; x < x1; x++) if (ink(x, inside) && [x - 1, x, x + 1].some(nx => ink(nx, outside))) return true;
      return false;
    };
    if (bottom < y0 + h * 0.25 && crosses(y0, y0 - 1)) return false;
    if (top > y1 - h * 0.25 && crosses(y1 - 1, y1)) return false;
    return true;
  });
}

function pickRanges(
  data: Uint8ClampedArray,
  W: number,
  y0: number,
  y1: number,
  expected: number,
  chars: string,
  override: SlicerKind = 'auto',
): { ranges: number[][]; ownerFn: any; slicer: PickedSlicer; forced: boolean; naturalCount: number } {
  const TC = w().TracerCore;
  // A side caron (ď/ť) can form its own horizontal ink run. Keep the largest
  // inter-letter gaps, rather than counting that small mark as another cell.
  if ((override === 'auto' || override === 'whitespace') && [...chars].some(c => latinAccent(c))) {
    const runs: number[][] = TC.sliceRowByWhitespace(data, W, y0, y1);
    if (runs.length > expected && expected > 0) {
      const gaps = runs.slice(1).map((r, i) => ({ i, size: r[0] - runs[i][1] }));
      const cuts = gaps.sort((a, b) => b.size - a.size).slice(0, expected - 1);
      if (cuts.length === expected - 1 && cuts.every(c => c.size >= Math.max(2, (y1 - y0) * 0.08))) {
        const edges = [runs[0][0], ...cuts.sort((a, b) => a.i - b.i).map(c => Math.round((runs[c.i][1] + runs[c.i + 1][0]) / 2)), runs[runs.length - 1][1]];
        return { ranges: edges.slice(1).map((x, i) => [edges[i], x]), ownerFn: null, slicer: 'whitespace', forced: false, naturalCount: expected };
      }
    }
  }
  // naturalCount = how many cells the NATURAL (non-forced) slicers found. When a
  // row's letters run together (a connected cursive drawn as one line) this is
  // far below expected even though the forced cut still returns `expected` cells
  // sliced at arbitrary minima — the signal that the letters are fused.
  // explicit override: run exactly that slicer, no cascade
  if (override === 'whitespace') {
    const r = TC.sliceRowByWhitespace(data, W, y0, y1);
    return { ranges: r, ownerFn: null, slicer: 'whitespace', forced: false, naturalCount: r.length };
  }
  if (override === 'anchored')
    return { ranges: TC.sliceRowByAnchoredMinima(data, W, y0, y1, expected), ownerFn: null, slicer: 'anchored', forced: false, naturalCount: expected };
  if (override === 'components') {
    const comp = TC.sliceRowByComponents(data, W, y0, y1, expected, DEFAULT_TRACE.turdsize);
    return { ranges: comp.ranges, ownerFn: comp.ownerFn, slicer: 'components', forced: false, naturalCount: comp.ranges.length };
  }
  if (override === 'ownership') {
    const owned = TC.sliceRowByAnchoredWithOwnership(data, W, y0, y1, expected, DEFAULT_TRACE.turdsize);
    return { ranges: owned.ranges, ownerFn: owned.ownerFn, slicer: 'ownership', forced: false, naturalCount: owned.ranges.length };
  }
  // auto cascade: prefer the natural cut, fall back to a count-forced one
  const symbols = /[^\p{L}\p{N} ]/u.test(chars);
  if (symbols) {
    const comp = TC.sliceRowByComponents(data, W, y0, y1, expected, DEFAULT_TRACE.turdsize);
    if (comp.ranges.length === expected) return { ranges: comp.ranges, ownerFn: comp.ownerFn, slicer: 'components', forced: false, naturalCount: comp.ranges.length };
    const owned = TC.sliceRowByAnchoredWithOwnership(data, W, y0, y1, expected, DEFAULT_TRACE.turdsize);
    if (owned.ranges.length === expected) return { ranges: owned.ranges, ownerFn: owned.ownerFn, slicer: 'ownership', forced: false, naturalCount: owned.ranges.length };
    return { ranges: TC.sliceRowByAnchoredMinima(data, W, y0, y1, expected), ownerFn: null, slicer: 'anchored', forced: true, naturalCount: Math.max(comp.ranges.length, owned.ranges.length) };
  }
  const ws = TC.sliceRowByWhitespace(data, W, y0, y1);
  if (ws.length === expected) return { ranges: ws, ownerFn: null, slicer: 'whitespace', forced: false, naturalCount: ws.length };
  if (ws.length > expected) {
    const fragmentsRemoved = dropForeignRowFragments(data, W, y0, y1, ws);
    // Rejoin tiny internal gaps (for example the rays beside a doodled 6)
    // using the same rule as the geometry probe, after excluding foreign ink.
    const clean = fragmentsRemoved.length < ws.length ? mergeNarrowRuns(fragmentsRemoved) : ws;
    // Only adopt this repair when it recovers the requested natural count.
    // Otherwise preserve the established fallback and its forced-cut warning.
    if (clean.length === expected) return { ranges: clean, ownerFn: null, slicer: 'whitespace', forced: false, naturalCount: clean.length };
  }
  // Separate swashes can overlap horizontally without their ink touching.
  // Keep whole components before resorting to vertical cuts through letters.
  const comp = TC.sliceRowByComponents(data, W, y0, y1, expected, DEFAULT_TRACE.turdsize);
  if (comp.ranges.length === expected) return { ranges: comp.ranges, ownerFn: comp.ownerFn, slicer: 'components', forced: false, naturalCount: expected };
  // Extra whitespace runs can be a detached hairline (the calligraphy v).
  // Anchors still decide the assignment, but ownership preserves the full
  // stroke and excludes neighboring ink. Keep the forced-cut diagnostic.
  if (ws.length > expected) {
    const owned = TC.sliceRowByAnchoredWithOwnership(data, W, y0, y1, expected, DEFAULT_TRACE.turdsize);
    if (owned.ranges.length === expected) return { ranges: owned.ranges, ownerFn: owned.ownerFn, slicer: 'ownership', forced: true, naturalCount: ws.length };
  }
  return { ranges: TC.sliceRowByAnchoredMinima(data, W, y0, y1, expected), ownerFn: null, slicer: 'anchored', forced: true, naturalCount: ws.length };
}

export function filterFilledGlyphPaths(paths: string[], rowH: number, cellBaselineLocal: number) {
  const estimateBBox = w().estimateBBox;
  const minArea = rowH * rowH * 0.02;
  const minTittleArea = Math.max(4, rowH * rowH * 0.00025);
  const scored = paths
    .map((p) => {
      const bb = estimateBBox(p);
      if (!bb) return null;
      return { d: p, bb, area: (bb.maxX - bb.minX) * (bb.maxY - bb.minY) };
    })
    .filter(Boolean) as Array<{ d: string; bb: any; area: number }>;
  let keep = scored.filter(
    (p) => p.area >= minArea || (p.bb.maxY < cellBaselineLocal * 0.65 && p.area >= minTittleArea),
  );
  if (keep.length === 0 && scored.length > 0) {
    let maxA = 0;
    for (let i = 0; i < scored.length; i++) if (scored[i].area > maxA) maxA = scored[i].area;
    keep = scored.filter((p) => p.area >= maxA * 0.05);
  }
  if (keep.length > 64) {
    const topSet = new Set([...keep].sort((a, b) => b.area - a.area).slice(0, 64));
    keep = keep.filter((p) => topSet.has(p));
  }
  return keep;
}

function accentOwnershipForRows(data: Uint8ClampedArray, W: number, H: number, bands: number[][], lines: string[], slicers?: SlicerKind[]): AccentOwnership | null {
  if (bands.length !== lines.length || !lines.some(line => charsetCharacters(line).some(c => latinAccent(c)))) return null;
  return assignAccentMarks(data, W, H, lines.map((chars, i) => ({
    band: bands[i], chars,
    ranges: pickRanges(data, W, bands[i][0], bands[i][1], charsetCharacters(chars).length, chars, slicers?.[i] ?? 'auto').ranges,
  })));
}

// Fine-detail supersample for the mono path. The mono cell is already 1-bit, so
// (unlike color) we must resample the cell region from the ORIGINAL source
// image, then threshold at the higher resolution, mirroring binarizeFull's hard
// threshold + invert and re-applying the slicer's ownership mask so a touching
// neighbour's ink stays out of the cell.
export function detailScale(cellH: number): number {
  const TARGET = 320,
    CAP = 3;
  return Math.max(1, Math.min(CAP, Math.ceil(TARGET / Math.max(1, cellH))));
}

// ·px — a sheet whose MEDIAN row height is under this is under-resolved (a GPT
// image tops out ~1024-1536px, so a 7-row sheet leaves ~80-160px cells whose
// Potrace outlines come out lumpy). The maker auto-enables the fine-detail
// supersample below this; the advanced toggle stays the off switch. Sheets at
// or above ~320px cells are a detailScale no-op by construction.
export const AUTO_FINE_ROWH = 200;

function supersampleMonoCell(
  img: HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  cx0: number,
  cy0: number,
  cx1: number,
  cy1: number,
  scale: number,
  threshold: number,
  invert: boolean,
  ownerFn: ((x: number, y: number) => number) | null,
  cellIdx: number,
  illuminated = false,
): { data: Uint8ClampedArray; w: number; h: number } {
  const cw = cx1 - cx0,
    ch = cy1 - cy0;
  const ow = cw * scale,
    oh = ch * scale;
  const c = document.createElement('canvas');
  c.width = ow;
  c.height = oh;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, ow, oh);
  ctx.drawImage(img as CanvasImageSource, cx0, cy0, cw, ch, 0, 0, ow, oh);
  const id = ctx.getImageData(0, 0, ow, oh);
  const d = id.data;
  let cellPaper = 255;
  if (illuminated && !invert && d.length >= 64) {
    const hist = new Uint32Array(256);
    let count = 0;
    for (let p = 0; p < d.length; p += 16) {
      const lum = Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]);
      hist[lum < 0 ? 0 : lum > 255 ? 255 : lum]++;
      count++;
    }
    if (count > 0) {
      const target = Math.max(1, Math.ceil(count * 0.85));
      let acc = 0;
      for (let b = 0; b < 256; b++) {
        acc += hist[b];
        if (acc >= target) { cellPaper = Math.max(95, b); break; }
      }
    }
  }
  const normPaper = illuminated && !invert && cellPaper < 232 ? cellPaper : 0;
  for (let p = 0; p < d.length; p += 4) {
    let lum = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    if (invert) lum = 255 - lum;
    else if (normPaper > 0) lum = lum >= normPaper ? 255 : (lum * 255) / normPaper;
    let v = lum < threshold ? 0 : 255;
    if (v === 0 && ownerFn) {
      const px = (p >> 2) % ow;
      const py = ((p >> 2) / ow) | 0;
      const owner = ownerFn(cx0 + Math.floor(px / scale), cy0 + Math.floor(py / scale));
      if (owner !== -1 && owner !== cellIdx) v = 255;
    }
    d[p] = d[p + 1] = d[p + 2] = v;
    d[p + 3] = 255;
  }
  return { data: d, w: ow, h: oh };
}

/** Cull a neighbour row's descender tip from a cell: the valley split of a
 *  tightly-leaded sheet cuts where rows interleave, so the row above's g/j/y
 *  tails can land as small stray marks at a cell's TOP edge (the breve-like
 *  tick judged above m and u). The mono twin of color-core separateGlyph's
 *  edge-strip cull. A foreign tip is DISCONNECTED, touches the top edge, stays
 *  in the top zone, and is a small share of the ink; an i/j dot is detached but
 *  never touches the top, an ascender runs deep, a counter (hole contour) sits
 *  inside its parent's box, and a glyph that IS a small high mark (a quote)
 *  keeps itself because it is most of its own ink. */
export function cullForeignTopTails<T extends { d: string; bb: { minX: number; maxX: number; minY: number; maxY: number }; area: number }>(
  paths: T[],
  cellH: number,
  char = '',
): T[] {
  const estimateBBox = w().estimateBBox;
  if (!estimateBBox) return paths;
  // Potrace emits ONE compound path per cell (several M subpaths in one d), so
  // the foreign tail hides inside the letter's own path entry. Explode to
  // subpaths, judge each, reassemble.
  type Sub = { ei: number; d: string; bb: { minX: number; maxX: number; minY: number; maxY: number } | null; area: number };
  const subs: Sub[] = [];
  paths.forEach((p, ei) => {
    for (const sd of p.d.split(/(?=M)/).map((s) => s.trim()).filter(Boolean)) {
      const bb = estimateBBox(sd);
      subs.push({ ei, d: sd, bb, area: bb ? Math.max(0, bb.maxX - bb.minX) * Math.max(0, bb.maxY - bb.minY) : 0 });
    }
  });
  if (subs.length < 2) return paths;
  // On grainy / shadow-collapsed camera cells where Potrace emits hundreds or
  // thousands of tiny grain subpaths in one compound <path>, pre-prune tiny
  // specks before O(N^2) containment checks so tracing stays fast and bounded.
  const workSubs =
    subs.length > 80
      ? (() => {
          const speckFloor = Math.max(6, cellH * cellH * 0.0005);
          const trimmed = subs.filter((s) => s.area >= speckFloor);
          const pool = trimmed.length > 0 ? trimmed : subs;
          if (pool.length <= 128) return pool;
          const keepSet = new Set([...pool].sort((a, b) => b.area - a.area).slice(0, 128));
          return pool.filter((s) => keepSet.has(s));
        })()
      : subs;
  const total = workSubs.reduce((s, x) => s + x.area, 0);
  if (total <= 0) return paths;
  const accent = latinAccent(char);
  const main = workSubs.reduce((a, b) => a.area > b.area ? a : b).bb;
  // A DOCKED mark is a small piece hugging x-overlapping ink just beyond it
  // (an i/j dot floating over its stem, a !-dot under its bar): a legitimate
  // detached mark, never a foreign tail. The zonal gates alone can't tell them
  // apart on a face whose dots ARE the row's tallest ink (field sheet
  // 2026-07-06: the band starts AT the dots, so the j dot read nearTop and
  // vanished, and the i dot sat a hair under the small gate and flickered with
  // the trace preset). The separator is the GAP: the field dots hover ~2% of
  // cellH above their stems; the judged foreign tips float ~18-27% off the
  // x-height body they landed over. 0.12 leaves margin both ways.
  const DOCK_GAP = cellH * 0.12;
  const docked = (b: { minX: number; maxX: number; minY: number; maxY: number }, i: number, below: boolean) =>
    workSubs.some((o, j) => {
      if (j === i || !o.bb) return false;
      if (Math.min(b.maxX, o.bb.maxX) - Math.max(b.minX, o.bb.minX) <= 0) return false;
      const gap = below ? o.bb.minY - b.maxY : b.minY - o.bb.maxY;
      return gap >= -1 && gap <= DOCK_GAP;
    });
  const keptSubs = workSubs.filter((p, i) => {
    const b = p.bb;
    if (!b) return true;
    if (accent && main) {
      const h = main.maxY - main.minY, margin = (main.maxX - main.minX) * 0.25;
      const overlaps = b.maxX >= main.minX - margin && b.minX <= main.maxX + margin;
      if (isExpectedAccentMark(char, b, main)) return true;
      if (!overlaps && p.area < (main.maxX - main.minX) * h * 0.05) return false;
    }
    const inside = workSubs.some(
      (o, j) =>
        j !== i && !!o.bb && b.minX >= o.bb.minX - 1 && b.maxX <= o.bb.maxX + 1 && b.minY >= o.bb.minY - 1 && b.maxY <= o.bb.maxY + 1,
    );
    if (inside) return true; // a counter, never foreign
    const small = p.area / total < 0.2;
    // The tail's tip starts near (not exactly at) the band cut, so test the top
    // ZONE: begins within the top 6% of the cell and stays within the top 30%.
    // A dot lower in its cell never enters the zone; a dot AT the band top is
    // rescued by the docked exemption (ink right below it).
    const nearTop = b.minY <= cellH * 0.06;
    const shallowTop = b.maxY <= cellH * 0.3;
    if (nearTop && shallowTop && small && !docked(b, i, true)) return false;
    // and the mirror: the row BELOW's ascender tip crossing UP through the
    // band bottom (the dash judged under a cap B). A comma or period IS its
    // whole glyph (never small); a !-style dot docks on the bar above it.
    // An ornamental descender may end in a detached curl beside its stem.
    // It shares the body's lower vertical span and ends at the same depth;
    // a fragment from the next row extends below it or sits farther away.
    const nearBottom = b.maxY >= cellH * 0.94;
    const shallowBottom = b.minY >= cellH * 0.7;
    const bodyH = main ? main.maxY - main.minY : 0;
    const sideMargin = Math.max(1, bodyH * 0.06);
    const alongsideBottom = main && b.minY >= main.minY + bodyH * 0.7
      && b.minY < main.maxY && b.maxY <= main.maxY + 1
      && b.minX >= main.minX - sideMargin && b.maxX <= main.maxX + sideMargin;
    if (nearBottom && shallowBottom && small && !docked(b, i, false) && !alongsideBottom) return false;
    return true;
  });
  if (keptSubs.length === subs.length) return paths;
  if (!keptSubs.length) return paths;
  const out: T[] = [];
  paths.forEach((p, ei) => {
    const mine = keptSubs.filter((s) => s.ei === ei);
    if (mine.length) out.push({ ...p, d: mine.map((s) => s.d).join(' ') });
  });
  return out.length ? out : paths;
}

async function rowToGlyphs(
  data: Uint8ClampedArray,
  W: number,
  H: number,
  y0: number,
  y1: number,
  chars: string,
  opts: TraceOpts,
  override: SlicerKind = 'auto',
  sourceImg?: HTMLImageElement | ImageBitmap | HTMLCanvasElement | null,
  accentMarks?: AccentOwnership | null,
  rowIndex = 0,
  illuminated = false,
): Promise<{ glyphs: Glyph[]; cells: (Glyph | null)[]; slicer: PickedSlicer; forced: boolean; cellCount: number; naturalCount: number }> {
  const TC = w().TracerCore;
  const characters = charsetCharacters(chars);
  const expected = characters.length;
  const { ranges, ownerFn, slicer, forced, naturalCount } = pickRanges(data, W, y0, y1, expected, chars, override);
  const cellCount = ranges.length;
  const baselineAbs = TC.detectBaselineInRow(data, W, y0, y1);
  const rowH = y1 - y0;
  const pad = 2;

  const use = ranges.slice(0, expected);
  while (use.length < expected) use.push([0, 0]);

  const glyphs: Glyph[] = [];
  // Keep empty slots so a failed trace cannot shift the preview's labels.
  const cells: (Glyph | null)[] = Array(expected).fill(null);
  for (let i = 0; i < expected; i++) {
    const ch = characters[i];
    if (ch === UNASSIGNED_CHAR) continue;
    const turdsize = latinAccent(ch) ? 0 : opts.turdsize;
    const [x0, x1] = use[i];
    if (x1 <= x0) continue;
    let cx0 = Math.max(0, x0 - pad);
    let cx1 = Math.min(W, x1 + pad);
    const extent = recoverRowExtent(data, W, H, cx0, cx1, y0, y1, ownerFn, i);
    const original = { x0: cx0, x1: cx1, top: Math.max(0, extent.top - pad), bottom: Math.min(H, extent.bottom + pad),
      owner: guardRowPadding(data, W, H, extent.top, extent.bottom, extent.owner, i) };
    const owned = accentMarks?.extend(rowIndex, i, original) ?? original;
    cx0 = owned.x0; cx1 = owned.x1;
    const cy0 = owned.top, cy1 = owned.bottom;
    const map = TC.mapCellToGlyph(cx0, cy0, cx1, cy1, baselineAbs);
    const scale = opts.fineDetail && sourceImg ? detailScale(cy1 - cy0) : 1;
    let svg: string;
    if (scale > 1 && sourceImg) {
      // Threshold compensation: the smoothing interpolation spreads a stroke's
      // dark core outward before the cutoff, fattening a 3px hairline ~1.5x
      // (measured: sheet stroke/xh 0.070 -> built 0.106, the judged "went over
      // my hairline with a heavier pen"). A stricter cutoff pulls the edge back
      // to the drawn line; floor at 40 so faint pencil ink cannot vanish.
      // -24 is the measured-safe compensation (stroke 9->8px on the light
      // probe, corpus green); -40 pulled the edge back further (7px) but thinned
      // the connectors past reach and the joins broke (joinGap median 127).
      const ssThreshold = Math.max(40, opts.threshold - 24);
      const ssCell = supersampleMonoCell(sourceImg, cx0, cy0, cx1, cy1, scale, ssThreshold, opts.invert, owned.owner, i, illuminated);
      // turdsize is an AREA in trace pixels; at scale x the same physical speck
      // covers scale^2 more pixels, so an unscaled threshold stops culling the
      // flecks it culls at native resolution (judged: stray dots at seams).
      // alphamax rises toward the sketch preset's curve bias: a hairline loop
      // apex spans few pixels even supersampled, and the default corner
      // threshold leaves visible straight facets there (judged at hero size).
      svg = await TC.traceCellBitmap(
        ssCell,
        turdsize * scale * scale,
        opts.optcurve,
        Math.max(opts.alphamax, 1.15),
        opts.opttolerance,
        1 / scale,
      );
    } else {
      const cell = TC.extractCellBinary(data, W, cx0, cx1, cy0, cy1, owned.owner, i);
      svg = await TC.traceCellBitmap(cell, turdsize, opts.optcurve, opts.alphamax, opts.opttolerance);
    }
    const paths = TC.extractPathDFromSvg(svg);
    let keep = filterFilledGlyphPaths(paths, rowH, map.baselineYInCell);
    keep = cullForeignTopTails(keep, cy1 - cy0, ch);
    // The cell was found at opts.threshold but redrawn at the stricter cutoff
    // above, so ink between the two is a letter there and blank paper here.
    // Only a cell that came back empty gets a second look (ADR 0098): first at
    // the cutoff that found it, then from the very pixels that found it.
    let traceTry: Glyph['traceTry'];
    if (keep.length === 0 && scale > 1 && sourceImg) {
      const filterCell = (cellSvg: string) =>
        cullForeignTopTails(filterFilledGlyphPaths(TC.extractPathDFromSvg(cellSvg), rowH, map.baselineYInCell), cy1 - cy0, ch);
      const ssCell = supersampleMonoCell(sourceImg, cx0, cy0, cx1, cy1, scale, opts.threshold, opts.invert, owned.owner, i, illuminated);
      keep = filterCell(await TC.traceCellBitmap(
        ssCell,
        turdsize * scale * scale,
        opts.optcurve,
        Math.max(opts.alphamax, 1.15),
        opts.opttolerance,
        1 / scale,
      ));
      traceTry = 2;
      if (keep.length === 0) {
        const cell = TC.extractCellBinary(data, W, cx0, cx1, cy0, cy1, owned.owner, i);
        keep = filterCell(await TC.traceCellBitmap(cell, turdsize, opts.optcurve, opts.alphamax, opts.opttolerance));
        traceTry = 3;
      }
    }
    if (keep.length === 0) continue;
    const glyph: Glyph = {
      char: ch,
      italic: false,
      paths: keep.map((p) => p.d),
      cellW: map.cellW,
      cellH: map.cellH,
      baselineYInCell: map.baselineYInCell,
    };
    if (traceTry) glyph.traceTry = traceTry;
    glyphs.push(glyph);
    cells[i] = glyph;
  }
  return { glyphs, cells, slicer, forced, cellCount, naturalCount };
}

export interface GlyphReport {
  char: string;
  status: string; // 'ok' | 'empty' | 'excluded'
  flags: string[]; // 'wide' | 'narrow' | 'filled' | 'empty'
}

// Per-row trace diagnostics for the mono path, so a mis-cut row can be rescued
// with a different slicer without rebuilding the whole sheet from scratch.
export interface MonoRowInfo {
  index: number;
  chars: string;
  slicer: PickedSlicer; // which slicer produced the cells
  forced: boolean; // true when the natural cut missed the count and a forced cut was used
  cellCount: number; // cells the slicer found
  expected: number; // characters the charset row expects
  glyphCount: number; // glyphs that survived tracing
  cells: (Glyph | null)[]; // raw traced outlines in charset order, before font fitting
}

export interface TraceResult {
  glyphs: Glyph[];
  rowWarning: string;
  detectedRows: number;
  report: GlyphReport[];
  rows: MonoRowInfo[];
}

/** Width-outlier health flags for a flat glyph list, vs the median cell width.
 *  Shared by the full trace and a single-row re-slice so both report the same. */
function reportForGlyphs(glyphs: Glyph[]): GlyphReport[] {
  const widths = glyphs.map((g) => g.cellW).filter((x) => x > 0).sort((a, b) => a - b);
  const med = widths.length ? widths[widths.length >> 1] : 0;
  return glyphs.map((g) => {
    const flags: string[] = [];
    if (med) {
      if (g.cellW > med * 1.9) flags.push('wide');
      else if (g.cellW < med * 0.34) flags.push('narrow');
    }
    return { char: g.char, status: 'ok', flags };
  });
}

/** Quick layout probe on drop: how many rows, and roughly how many cells in the
 *  top row. Used to auto-guess the charset template (mirrors the source tool,
 *  which guesses the template from the detected layout). */
export function detectLayout(img: HTMLImageElement | ImageBitmap): { rows: number; cells0: number } {
  const TC = w().TracerCore;
  const { src, w: iw, h: ih } = prepMonoSource(img);
  const bin = TC.binarizeFull(src, iw, ih, DEFAULT_TRACE.threshold, DEFAULT_TRACE.invert, DEFAULT_TRACE.weight);
  const rows = TC.detectRowsInBinary(bin.data, bin.w, bin.h) as number[][];
  let cells0 = 0;
  if (rows.length) {
    try {
      cells0 = TC.sliceRowByWhitespace(bin.data, bin.w, rows[0][0], rows[0][1]).length;
    } catch {
      cells0 = 0;
    }
  }
  return { rows: rows.length, cells0 };
}

export interface SheetGeometry {
  w: number;
  h: number;
  rows: { y0: number; y1: number; cells: [number, number][] }[];
  /** The black and white image the cells were found in. Only with keepInk. */
  ink?: SheetInk;
}

/** Merge adjacent ink runs separated by a gap that is a strong OUTLIER below the
 *  row's typical gap. A glyph with an internal vertical gap (a split double-quote,
 *  a %, a bracket) leaves a gap far smaller than the spacing between glyphs, so it
 *  over-reads a row's cell count; this rejoins it. Measuring against the median
 *  GAP (not glyph width) adapts to each row's spacing: even rows, tight rows, and
 *  wide rows all keep their real separators while only the outlier intra-glyph
 *  gaps collapse. Used for the per-row count that drives the charset guess; the
 *  trace recovers via the anchored-minima fallback once the count is right. */
export function mergeNarrowRuns(runs: number[][], frac = 0.35): number[][] {
  // need at least three runs (two gaps) for a meaningful median; otherwise the
  // gap could be intra- or inter-glyph and merging is a guess, so leave it.
  if (runs.length < 3) return runs.map((r) => r.slice());
  const gaps: number[] = [];
  for (let i = 1; i < runs.length; i++) gaps.push(runs[i][0] - runs[i - 1][1]);
  const medGap = [...gaps].sort((a, b) => a - b)[gaps.length >> 1] || 1;
  const minGap = medGap * frac;
  const out: number[][] = [runs[0].slice()];
  for (let i = 1; i < runs.length; i++) {
    const prev = out[out.length - 1];
    if (runs[i][0] - prev[1] < minGap) prev[1] = runs[i][1];
    else out.push(runs[i].slice());
  }
  return out;
}

/** Full layout geometry for the source overlay: every detected row band and the
 *  cell cuts within it, in the image's own pixel coordinates. Lets the UI draw
 *  the rows and cells the maker found, so the user can confirm the cut before
 *  trusting the build. Same probe the trace uses, run once over the whole sheet.
 *  Cell counts go through mergeNarrowRuns so an ornate glyph's internal gap does
 *  not over-read the row. */
// A color sheet's letters are colored (yellow is luminance ~200), so the mono
// cutoff (128) reads them as background and they vanish, which breaks the row
// detection on color sheets (yellow letters drop out, rows go uncounted). For a
// color sheet, treat anything that is not near-white as ink, so yellow, pink, and
// black all count as a letter and every row is found. The color build's own pass
// is already background-aware (bgDist); this only fixes the geometry probe that
// feeds the layout overlay and the charset row count.
const COLOR_GEOM_THRESHOLD = 240;

// Split the ink's vertical extent into n even horizontal bands. Used when the row
// count is known (a generated preset) but drop shadows bridge the rows and defeat
// the gap-based detector, so it would otherwise under-count them.
function evenBands(data: ArrayLike<number>, w: number, h: number, n: number): number[][] {
  const stride = data.length === w * h * 4 ? 4 : 1;
  let top = -1;
  let bot = -1;
  for (let y = 0; y < h; y++) {
    let has = false;
    for (let x = 0; x < w; x++)
      if (data[(y * w + x) * stride] === 0) {
        has = true;
        break;
      }
    if (has) {
      if (top < 0) top = y;
      bot = y;
    }
  }
  if (top < 0) return [];
  const bandH = (bot - top + 1) / n;
  const out: number[][] = [];
  for (let r = 0; r < n; r++) out.push([Math.round(top + r * bandH), Math.round(top + (r + 1) * bandH)]);
  return out;
}

export function detectGeometry(
  img: HTMLImageElement | ImageBitmap,
  isColor = false,
  forceRows = 0,
  keepInk = false,
): SheetGeometry {
  const TC = w().TracerCore;
  const rawW = (img as HTMLImageElement).naturalWidth ?? (img as ImageBitmap).width;
  const rawH = (img as HTMLImageElement).naturalHeight ?? (img as ImageBitmap).height;
  // A color sheet with no known row count: detect rows on the shadow-stripped
  // image via the color engine's own pass (palette + drop-shadow strip +
  // color-distance union), so pink drop shadows can't bridge the rows into one
  // blob. The mono luminance probe below can't strip a color shadow, so without
  // this the row count collapses and the charset guess maps the whole alphabet
  // onto a single A-M row (only A-M builds). Falls back to the mono probe if the
  // engine isn't loaded or can't read the sheet.
  if (isColor && forceRows < 2) {
    const CM = (w() as { ColorMaker?: { detectColorGeometry?: (i: unknown) => SheetGeometry } }).ColorMaker;
    if (CM && typeof CM.detectColorGeometry === 'function') {
      try {
        const g = CM.detectColorGeometry(img);
        if (g && g.rows && g.rows.length) {
          // Use the engine's whitespace cells as-is. mergeNarrowRuns is for the
          // mono probe, where an ornate glyph's internal gap over-reads a row; on
          // the color union the offset shadow makes inter-letter gaps uneven, so
          // merging there under-counts a row and the charset guess then mislabels
          // it (a letter half read as the digit row). The engine's per-row cell
          // count is already the right granularity for a color sheet.
          return {
            w: g.w,
            h: g.h,
            rows: g.rows.map((r) => ({ y0: r.y0, y1: r.y1, cells: r.cells as [number, number][] })),
          };
        }
      } catch {
        /* fall through to the mono luminance probe */
      }
    }
  }
  const { src, w: iw, h: ih } = isColor ? { src: img, w: rawW, h: rawH } : prepMonoSource(img);
  const threshold = isColor ? COLOR_GEOM_THRESHOLD : DEFAULT_TRACE.threshold;
  const bin = TC.binarizeFull(src, iw, ih, threshold, DEFAULT_TRACE.invert, DEFAULT_TRACE.weight);
  let bands =
    forceRows >= 2
      ? evenBands(bin.data, bin.w, bin.h, forceRows)
      : mergeSliverBands(TC.detectRowsInBinary(bin.data, bin.w, bin.h) as number[][]);
  // Shadow-robust row pass for the mono probe (mirrors traceSheet): a soft
  // generator shadow bridges row gaps at the standard cutoff and the charset
  // guess then maps a 7-row sheet onto 4 lines. The dark-core read wins
  // whenever it separates fused rows without fragmenting already-even rows.
  if (!isColor && forceRows < 2 && !bin.autoInverted) {
    const strict = TC.binarizeFull(src, iw, ih, SHADOW_ROW_THRESHOLD, DEFAULT_TRACE.invert, DEFAULT_TRACE.weight);
    const strictBands = mergeSliverBands(TC.detectRowsInBinary(strict.data, strict.w, strict.h) as number[][]);
    if (strictBands.length > bands.length && !looksLikeRowFragmentation(bands, strictBands)) {
      bands = strictBands;
    }
    bands = splitBandsAtValleys(inkRowProfile(strict.data, strict.w, strict.h), bands);
  }
  if (!isColor) bands = joinLowFlatBands(bands, bin.data, bin.w);
  const rows = bands.map(([y0, y1]) => {
    let cells: [number, number][] = [];
    try {
      cells = mergeNarrowRuns(TC.sliceRowByWhitespace(bin.data, bin.w, y0, y1)) as [number, number][];
    } catch {
      cells = [];
    }
    return { y0, y1, cells };
  });
  return keepInk ? { w: iw, h: ih, rows, ink: { data: bin.data, w: bin.w, h: bin.h } } : { w: iw, h: ih, rows };
}

/** Pick a charset template from the detected layout. Common alphabet-sheet
 *  shapes: 13-per-row A-M/N-Z splits (most AI/hand sheets, like the fire sheet),
 *  or full 26-per-row rows. The user can always correct the charset box. */
export function guessCharset(rows: number, cells0: number): string[] {
  const AM = 'ABCDEFGHIJKLM',
    NZ = 'NOPQRSTUVWXYZ',
    am = 'abcdefghijklm',
    nz = 'nopqrstuvwxyz',
    AZ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    az = 'abcdefghijklmnopqrstuvwxyz',
    digits = '0123456789',
    punct = ".,!?:;'-&@#";
  const split13 = cells0 > 0 && cells0 <= 16; // ~13 cells per row -> the split layout
  switch (rows) {
    case 1:
      return [AZ];
    case 2:
      return [AZ, az];
    case 3:
      return [AZ, az, digits];
    case 4:
      return split13 ? [AM, NZ, am, nz] : [AZ, az, digits, punct];
    case 5:
      // non-split has no clean 5-row template — fall back so the row-mismatch
      // warning fires instead of guessing duplicate/colliding rows.
      return split13 ? [AM, NZ, am, nz, digits] : DEFAULT_CHAR_LINES;
    case 6:
      return split13 ? [AM, NZ, am, nz, digits, punct] : DEFAULT_CHAR_LINES;
    default:
      return DEFAULT_CHAR_LINES;
  }
}

// A standard punctuation bank in a common keyboard order. Punctuation rows are
// filled from here in sequence. The exact symbols vary from sheet to sheet and
// the slicer over-counts ornate glyphs, so a punctuation row is a best guess to
// confirm in the charset box, unlike the letters and digits which are exact.
const PUNCT_BANK = "!?@#$%^&*()-_+=[]{};:'\",.<>/\\|~`";

export interface CharsetGuessDetail {
  lines: string[];
  bankGuessed: boolean;
}

/** Build the charset from the per-row cell counts (from detectGeometry), along
 *  with whether the final PUNCT_BANK loop had to fill any row. */
export function guessCharsetDetail(cellsPerRow: number[]): CharsetGuessDetail {
  const shortRows = shortRowCharset(cellsPerRow);
  if (shortRows) return { lines: shortRows, bankGuessed: false };
  if (cellsPerRow.length === 2 && cellsPerRow[0] >= 22 && cellsPerRow[1] >= 8 && cellsPerRow[1] <= 12) {
    return { lines: ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789'], bankGuessed: false };
  }
  if (cellsPerRow.length === 3 && cellsPerRow.slice(0, 2).every(n => n >= 11 && n <= 15) && cellsPerRow[2] >= 8 && cellsPerRow[2] <= 12) {
    return { lines: ['ABCDEFGHIJKLM', 'NOPQRSTUVWXYZ', '0123456789'], bankGuessed: false };
  }
  const HALVES = ['ABCDEFGHIJKLM', 'NOPQRSTUVWXYZ', 'abcdefghijklm', 'nopqrstuvwxyz'];
  const FULLS = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'];
  const DIGITS = '0123456789';
  const n = cellsPerRow.length;
  if (n === 0) return { lines: DEFAULT_CHAR_LINES, bankGuessed: false };

  const lines: string[] = [];
  let i = 0;
  const split = cellsPerRow[0] <= 16; // ~13 cells per row is the split alphabet
  // Place the alphabet and digit rows by POSITION, not by matching each row's
  // exact cell count. A colored drop shadow or a touching glyph pair makes the
  // trace over- or under-read a row by a glyph or two, and on a real sheet the
  // digit row (~10) overlaps the letter/punctuation rows (~12-13) in count, so a
  // hard count window mislabels the digit row as punctuation and the digits never
  // build. Every generate prompt and preset uses this fixed layout; a
  // non-standard sheet stays correctable in the charset box.
  if (split) {
    for (let h = 0; h < 4 && i < n; h++, i++) lines.push(HALVES[h]);
  } else {
    for (let h = 0; h < 2 && i < n; h++, i++) lines.push(FULLS[h]);
  }
  // the row right after the alphabet is the digit row, unless it is clearly a
  // large punctuation row (a sheet with no digits is rare and box-correctable)
  if (i < n && cellsPerRow[i] <= 15) {
    lines.push(DIGITS);
    i++;
  }
  // The supplied template's one punctuation row has a known order, just like
  // its letter rows. Other layouts remain a guess the user can correct.
  if (i === n - 1 && cellsPerRow[i] === DEFAULT_CHAR_LINES[3].length) {
    lines.push(DEFAULT_CHAR_LINES[3]);
    return { lines, bankGuessed: false };
  }
  // Recognize the standard seven-row generator template. Detached rays and
  // stars can add whitespace cells to its 17-symbol row; allowing those cells
  // to advance the punctuation bank mislabels both rows. The final 13-symbol
  // row is the anchor; other layouts retain their editable, count-based guess.
  if (split && n === 7 && i === 5 && cellsPerRow[5] >= 17 && cellsPerRow[5] <= 20 && cellsPerRow[6] === 13) {
    return { lines: [...lines, PUNCT_BANK.slice(0, 17), PUNCT_BANK.slice(17, 30)], bankGuessed: false };
  }
  // the remaining rows are punctuation, sized to each row's cell count and
  // advancing through the bank once; overflow cells stay unassigned (□) so
  // the guess never repeats a symbol.
  let p = 0;
  let bankGuessed = false;
  for (; i < n; i++) {
    bankGuessed = true;
    const need = Math.max(cellsPerRow[i], 1);
    const take = Math.min(need, PUNCT_BANK.length - p);
    const symbols = take > 0 ? PUNCT_BANK.slice(p, p + take) : '';
    lines.push(symbols + UNASSIGNED_CHAR.repeat(need - symbols.length));
    p += Math.max(take, 0);
  }
  while (lines.length < n) lines.push(UNASSIGNED_CHAR.repeat(Math.max(cellsPerRow[lines.length], 1)));
  return { lines: lines.slice(0, n), bankGuessed };
}

/** Build the charset from the per-row cell counts (from detectGeometry), which is
 *  far more accurate than the row-count template guess: it pins the A-M/N-Z/a-m/n-z
 *  split (or full A-Z/a-z), the digits row (~10 cells), and one charset line per
 *  detected row, so the row count always matches and letters/digits land exactly.
 *  Punctuation rows are sized to their detected cell count from the bank above. */
export function guessCharsetFromRows(cellsPerRow: number[]): string[] {
  return guessCharsetDetail(cellsPerRow).lines;
}

export interface BuiltFontChecks {
  missing: string[];
  spacing: string[];
}

/** Check the compiled font, not just the pre-build geometry. Excluded glyphs
 * are deliberate edits; any other missing mapped character blocks publish. */
export function inspectBuiltFont(bytes: Uint8Array, rows: string[], intentionalOverlap = false, excluded: string[] = [], lean?: number): BuiltFontChecks {
  const font = w().opentype.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const expected = [...new Set(rows.join(''))].filter(c => !excluded.includes(c));
  const missing = expected.filter(c => {
    const glyph = font.charToGlyph(c);
    return !glyph.index || !glyph.path.commands.length;
  });
  const metrics = [];
  for (let i = 1; i < font.glyphs.length; i++) {
    const glyph = font.glyphs.get(i);
    if (!glyph.path.commands.length) {
      if (glyph.unicode === 32 && !(glyph.advanceWidth > 0)) metrics.push({ char: 'space', advance: glyph.advanceWidth, left: 0, right: 0 });
      continue;
    }
    const box = glyph.getBoundingBox();
    // A letter spaced stood upright is judged that way: leaning past its own
    // width is not a fault.
    const { left, right } = lean === undefined ? { left: box.x1, right: box.x2 } : uprightExtent(flattenPath(glyph.path.commands), lean);
    metrics.push({ char: glyph.unicode ? String.fromCodePoint(glyph.unicode) : glyph.name,
      advance: glyph.advanceWidth, left, right });
  }
  return { missing, spacing: spacingProblems(metrics, font.unitsPerEm, intentionalOverlap) };
}

// Live mono build session: the binarized sheet plus per-row glyphs, kept so a
// single row can be re-sliced and the font rebuilt without re-reading the image.
interface MonoSession {
  data: Uint8ClampedArray;
  W: number;
  H: number;
  bands: number[][]; // detected row y-bands [y0, y1]
  lines: string[]; // charset chars per row
  opts: TraceOpts;
  rowGlyphs: Glyph[][]; // traced glyphs, per row
  rowInfo: MonoRowInfo[];
  sourceImg: HTMLImageElement | ImageBitmap | HTMLCanvasElement; // kept for fine-detail re-slices
  illuminated?: boolean;
  variantSheets: MonoSession[];
  supplementSheet?: MonoSession;
}
let _monoSession: MonoSession | null = null;

export function popLastVariantSheet(): void {
  if (_monoSession && _monoSession.variantSheets.length > 0) {
    _monoSession.variantSheets.pop();
  }
}

/** Trace a loaded image (alphabet sheet) into glyph objects, and report a
 *  row-mismatch warning when the detected row count differs from the charset
 *  (the loudest "this is misaligned" signal, mirroring the source tool).
 *  Keeps a per-row session so a mis-cut row can be re-sliced afterward. */
// FIDELITY DOCTRINE (field failure 2026-07-01): the floor exists to rescue
// DISINTEGRATING ink, never to restyle a hand. Its old gate (0.05) caught every
// intentionally thin script and, because dilation comes in whole +2px steps, a
// low-res sheet's 3px stroke gained +4px — 2.3x the drawn weight ("someone
// turned a script bold"). A delicate hand is the design; weight is the user's
// call (the stroke-weight knob when it lands). Only ink too broken to trace
// (strokes ~2px and crumbling) trips the floor now, and it takes ONE step.
// Luminance cutoff for the shadow-robust ROW pass: keeps a pen's dark core
// (and any genuinely gray pencil down to charcoal) while dropping the soft
// shadow gradient a generator paints under strokes (measured: 1.3% of a Nano
// Banana sheet's pixels sit at 16-127 as shadow, enough to bridge row gaps).
const SHADOW_ROW_THRESHOLD = 64;
// Valley split: a tightly-leaded sheet interleaves descenders into the next
// row's ascenders, so NO scanline between the rows is empty and the gap-based
// row detector fuses them (a Nano Banana sheet fused rows 1-4 into one band).
// A true row boundary still reads as a deep VALLEY in the per-scanline ink
// profile — the color path splits rows this way already; this is the mono twin.
// A valley this far under the SMALLER flanking peak is a row boundary. Doodle
// decorations can reach through the number/symbol gap (field sheet: 68.6 vs
// 314.2, ratio 0.218). Accept that gap while keeping shallow in-letter valleys
// intact; the minimum-height and even-spacing guards still apply.
const VALLEY_FRAC = 0.25;
const VALLEY_MIN_ROW = 40; // px — never produce a band shorter than this
const VALLEY_EVEN_RATIO = 2.6; // guard: accept a split only if band heights stay plausibly even

/** True when the strict (luminance 64) row pass fragmented already-clean rows
 *  at lighter mid-strokes instead of separating shadow-bridged rows. */
export function looksLikeRowFragmentation(
  stdBands: number[][],
  strictBands: number[][],
  expectedRows = 0,
): boolean {
  if (strictBands.length <= stdBands.length) return false;
  if (expectedRows > 0 && stdBands.length === expectedRows) return true;
  if (stdBands.length < 5) return false;
  const stdHs = stdBands.map(([a, b]) => b - a).sort((a, b) => a - b);
  const medStd = stdHs[stdHs.length >> 1] || 1;
  const maxStd = stdHs[stdHs.length - 1] || 1;
  // A fused multi-row band is at least ~1.7x a normal row; uniform rows (<1.55x)
  // are already separated, so jumping to 1.5x+ or >9 shorter bands is mid-row dropout.
  if (maxStd > medStd * 1.55) return false;
  const strictHs = strictBands.map(([a, b]) => b - a).sort((a, b) => a - b);
  const medStrict = strictHs[strictHs.length >> 1] || 1;
  return (
    strictBands.length >= Math.ceil(stdBands.length * 1.5) ||
    (strictBands.length > 9 && medStrict < medStd * 0.72)
  );
}

/** Pure: split fused row bands at prominent ink-profile valleys. `inkRows` is
 *  the per-scanline ink pixel count for the whole image; bands are [y0,y1]. */
export function splitBandsAtValleys(inkRows: number[], bands: number[][], maxBands = Infinity): number[][] {
  if (bands.length >= maxBands) return bands;
  const smooth = (a: number[]) => a.map((_, i) => {
    let s = 0, n = 0;
    for (let k = -2; k <= 2; k++) {
      const j = i + k;
      if (j >= 0 && j < a.length) { s += a[j]; n++; }
    }
    return s / n;
  });
  const bestValley = (y0: number, y1: number): number => {
    const h = y1 - y0 + 1;
    if (h < 2 * VALLEY_MIN_ROW) return -1;
    const prof = smooth(inkRows.slice(y0, y1 + 1));
    const peak = arrayMax(prof);
    if (peak <= 0) return -1;
    let best = -1, bestVal = Infinity;
    for (let i = VALLEY_MIN_ROW; i <= h - VALLEY_MIN_ROW; i++) {
      if (prof[i] < bestVal) {
        const peakL = arrayMax(prof, 0, i);
        const peakR = arrayMax(prof, i + 1, prof.length);
        if (prof[i] <= VALLEY_FRAC * Math.min(peakL, peakR)) { best = i; bestVal = prof[i]; }
      }
    }
    return best;
  };

  if (Number.isFinite(maxBands)) {
    const cur = bands.map((b) => b.slice());
    while (cur.length < maxBands) {
      let pickIdx = -1, pickSplit = -1, pickH = -1;
      for (let i = 0; i < cur.length; i++) {
        const [y0, y1] = cur[i];
        const h = y1 - y0 + 1;
        if (h <= pickH) continue;
        const v = bestValley(y0, y1);
        if (v >= 0) {
          pickIdx = i;
          pickSplit = v;
          pickH = h;
        }
      }
      if (pickIdx < 0) break;
      const [y0, y1] = cur[pickIdx];
      cur.splice(pickIdx, 1, [y0, y0 + pickSplit - 1], [y0 + pickSplit + 1, y1]);
    }
    if (cur.length <= bands.length) return bands;
    const hs = cur.map(([a, b]) => b - a + 1);
    if (arrayMax(hs) / Math.max(1, arrayMin(hs)) > VALLEY_EVEN_RATIO) return bands;
    return cur;
  }

  const split = (y0: number, y1: number, out: number[][]) => {
    const best = bestValley(y0, y1);
    if (best < 0) { out.push([y0, y1]); return; }
    split(y0, y0 + best - 1, out);
    split(y0 + best + 1, y1, out);
  };
  const out: number[][] = [];
  for (const [y0, y1] of bands) split(y0, y1, out);
  if (out.length <= bands.length) return bands;
  // Never split 5-9 already-uniform rows into 10-18 half-rows at thin mid-stems.
  if (bands.length >= 5 && out.length > 9) {
    const inHs = bands.map(([a, b]) => b - a + 1).sort((a, b) => a - b);
    const medIn = inHs[inHs.length >> 1] || 1;
    if (inHs[inHs.length - 1] <= medIn * 1.55) return bands;
  }
  // even-spacing guard: a real alphabet sheet's rows are roughly even; a wild
  // height spread means the valleys cut through sparse glyph rows, not gaps.
  const hs = out.map(([a, b]) => b - a + 1);
  if (arrayMax(hs) / Math.max(1, arrayMin(hs)) > VALLEY_EVEN_RATIO) return bands;
  return out;
}

// Sliver merge: a light pen (a ballpoint scan whose ink sits mostly at
// luminance 60-130) loses whole scanlines at the dark-core cutoff, so one drawn
// row reads as a stack of thin bands split by 1-3px seams (field scan
// 2026-10-18: 6 rows read as 21 with a 7px median band, and the "more rows
// wins" pick took the broken read). A real row is never a sliver and a real
// row gap is never a seam, so a band far shorter than the sheet's rows that
// nearly touches a neighbour belongs to that neighbour.
const SLIVER_FRAC = 0.25; // ·typical row height — a band shorter than this is a fragment
const SLIVER_GAP_FRAC = 0.05; // ·typical row height — a seam this thin sits inside a row
// ·tallest band — bands this tall or taller set the typical row height. Low on
// purpose: a tightly-leaded generator sheet reads rows 1-4 as ONE fused band
// (nano-v3: 708px over real 128-140px rows), and a 0.35 cut let that band pose
// as the typical row, so real rows read as slivers and merged (join gap 49->68).
const SLIVER_TALL_FRAC = 0.1;

/** Pure: fold sliver bands into the neighbour they nearly touch. Bands are
 *  detectRowsInBinary's [y0, y1) runs; an isolated sliver is left alone. */
export function mergeSliverBands(bands: number[][]): number[][] {
  const out = bands.map((b) => b.slice());
  if (out.length < 2) return out;
  const hs = out.map(([a, b]) => b - a);
  const maxH = arrayMax(hs);
  const tall = hs.filter((h) => h >= maxH * SLIVER_TALL_FRAC).sort((a, b) => a - b);
  const typical = tall[tall.length >> 1];
  const sliverH = typical * SLIVER_FRAC;
  const maxGap = Math.max(2, typical * SLIVER_GAP_FRAC);
  const gapAbove = (i: number) => (i > 0 ? out[i][0] - out[i - 1][1] : Infinity);
  const gapBelow = (i: number) => (i < out.length - 1 ? out[i + 1][0] - out[i][1] : Infinity);
  for (;;) {
    // the shortest mergeable sliver goes first, so fragments chain into their row
    let pick = -1;
    for (let i = 0; i < out.length; i++) {
      const h = out[i][1] - out[i][0];
      if (h >= sliverH || Math.min(gapAbove(i), gapBelow(i)) > maxGap) continue;
      if (pick < 0 || h < out[pick][1] - out[pick][0]) pick = i;
    }
    if (pick < 0) return out;
    const into = gapAbove(pick) <= gapBelow(pick) ? pick - 1 : pick + 1;
    const lo = Math.min(pick, into);
    out.splice(lo, 2, [out[lo][0], out[lo + 1][1]]);
  }
}

// Low flat band join (ADR 0102): an underscore drawn below everything else in
// its row reads as a row of its own. Measured on every committed sheet. Do not tune.
export const LOW_BAND_MAX_CELLS = 3;
export const LOW_BAND_MAX_CELL_FLATNESS = 0.3; // ·cell width, the height of its ink
export const LOW_BAND_MAX_HEIGHT_RATIO = 0.25; // ·height of the row above

/** Pure: join a thin band of a few flat marks to the row above it when it sits
 *  nearer that row than the one below. A band under any of that row's own cells
 *  is an underline, not a character of the row, so it is left alone. */
export function joinLowFlatBands(bands: number[][], data: Uint8ClampedArray | Uint8Array, w: number): number[][] {
  const out: number[][] = [];
  bands.forEach(([y0, y1], i) => {
    const above = out[out.length - 1];
    const gapAbove = above ? y0 - above[1] : Infinity;
    const gapBelow = i < bands.length - 1 ? bands[i + 1][0] - y1 : Infinity;
    if (above && y1 - y0 <= (above[1] - above[0]) * LOW_BAND_MAX_HEIGHT_RATIO && gapAbove < gapBelow) {
      const cells = sliceRunsInBand(data, w, y0, y1);
      const inkHeight = ([x0, x1]: number[]) => {
        let top = -1, bottom = -1;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
          if (data[(y * w + x) * 4] === 0) { if (top < 0) top = y; bottom = y; break; }
        }
        return bottom - top + 1;
      };
      const rowCells = sliceRunsInBand(data, w, above[0], above[1]);
      if (
        cells.length >= 1 && cells.length <= LOW_BAND_MAX_CELLS &&
        cells.every((c) => inkHeight(c) <= (c[1] - c[0]) * LOW_BAND_MAX_CELL_FLATNESS) &&
        !cells.some(([a, b]) => rowCells.some(([c, d]) => a < d && c < b))
      ) {
        above[1] = y1;
        return;
      }
    }
    out.push([y0, y1]);
  });
  return out;
}

function sliceRunsInBand(data: Uint8ClampedArray | Uint8Array, w: number, y0: number, y1: number): number[][] {
  const runs: number[][] = [];
  let inInk = false, start = 0;
  for (let x = 0; x < w; x++) {
    let colInk = false;
    for (let y = y0; y < y1; y++) {
      if (data[(y * w + x) * 4] === 0) { colInk = true; break; }
    }
    if (colInk && !inInk) { inInk = true; start = x; }
    else if (!colInk && inInk) { inInk = false; runs.push([start, x]); }
  }
  if (inInk) runs.push([start, w]);
  return runs;
}

/** Pure: reconcile over-segmented row bands (e.g. 14 raw bands on a 7-row
 *  sheet) back to `expectedLines.length` when the extra bands are either:
 *  1. Printed AI reference captions above/below every letter row (dropped), or
 *  2. Detached tittles, punctuation marks, or horizontal stroke-dropout halves
 *     whose merged height still fits inside one row pitch (folded).
 *  Leaves genuinely extra full-height letter rows untouched so real layout
 *  mismatches still surface. */
export function reconcileRowBands(
  bands: number[][],
  binaryData: Uint8ClampedArray | Uint8Array | null,
  w: number,
  expectedLines: string[],
): number[][] {
  const lines = expectedLines.filter((r) => r.length > 0);
  const expected = lines.length;
  if (expected < 2 || bands.length <= expected) return bands.map((b) => b.slice());

  // 1. Alternating AI reference caption strips (e.g. 7 tall glyph bands + 7 tiny
  //    multi-character label bands = 14 bands).
  if (bands.length === 2 * expected && expected >= 4 && binaryData && w > 0) {
    for (const captionFirst of [false, true]) {
      const tall = Array.from({ length: expected }, (_, k) => bands[captionFirst ? 2 * k + 1 : 2 * k]);
      const short = Array.from({ length: expected }, (_, k) => bands[captionFirst ? 2 * k : 2 * k + 1]);
      const tallHs = tall.map(([a, b]) => b - a);
      const sortedTall = [...tallHs].sort((a, b) => a - b);
      const medTall = sortedTall[sortedTall.length >> 1] || 1;
      if (tallHs.some((h) => h < medTall * 0.62 || h > medTall * 1.48)) continue;
      if (short.some(([a, b]) => b - a < 3 || b - a > medTall * 0.34)) continue;

      let gapsOk = true;
      for (let k = 0; k < expected; k++) {
        const pairGap = captionFirst ? tall[k][0] - short[k][1] : short[k][0] - tall[k][1];
        if (pairGap < Math.max(2, medTall * 0.04) || pairGap > medTall * 0.70) {
          gapsOk = false;
          break;
        }
        if (k < expected - 1) {
          const interGap = bands[2 * (k + 1)][0] - bands[2 * k + 1][1];
          if (pairGap > interGap * 1.15) {
            gapsOk = false;
            break;
          }
        }
      }
      if (!gapsOk) continue;

      let denseShortCount = 0;
      let capDigitCaptionOk = false;
      let hasCapOrDigitRow = false;
      for (let k = 0; k < expected; k++) {
        const runs = sliceRunsInBand(binaryData, w, short[k][0], short[k][1]).length;
        if (runs >= 5) denseShortCount++;
        if (/^[A-Z0-9]+$/.test(lines[k])) {
          hasCapOrDigitRow = true;
          if (runs >= 5) capDigitCaptionOk = true;
        }
      }
      if (denseShortCount >= Math.ceil(expected * 0.7) && (!hasCapOrDigitRow || capDigitCaptionOk)) {
        return tall.map((b) => b.slice());
      }
    }
  }

  // 2. Subordinate mark / fragment / split-half folding within a single row pitch.
  const out = bands.map((b) => b.slice());
  const totalSpan = out[out.length - 1][1] - out[0][0];
  const expectedPitch = totalSpan / expected;
  while (out.length > expected) {
    const hsDesc = out.map(([a, b]) => b - a).sort((a, b) => b - a);
    const topExpected = hsDesc.slice(0, expected);
    const typicalH = topExpected[topExpected.length >> 1] || 1;
    const maxGap = Math.max(typicalH * 0.45, expectedPitch * 0.25);
    const maxMergedH = Math.max(typicalH * 1.65, expectedPitch * 0.92);

    let bestIdx = -1;
    let bestCost = Infinity;
    for (let i = 0; i < out.length - 1; i++) {
      const hA = out[i][1] - out[i][0];
      const hB = out[i + 1][1] - out[i + 1][0];
      const smallerH = Math.min(hA, hB);
      const gap = out[i + 1][0] - out[i][1];
      const mergedH = out[i + 1][1] - out[i][0];
      if (gap > maxGap || mergedH > maxMergedH) continue;
      if (smallerH > typicalH * 0.62 && mergedH > expectedPitch * 0.88) continue;
      const cost = gap + smallerH * 0.35;
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    out.splice(bestIdx, 2, [out[bestIdx][0], out[bestIdx + 1][1]]);
  }
  return out;
}

/** Pure: recognize an Extended Latin supplement sheet (7 rows of 17-18 accented
 *  letters, often 10-15 raw bands before accent folding) accidentally dropped
 *  into an ASCII base sheet's variation slot. */
export function matchesExtendedLatinLayout(
  rawBands: number[][],
  binaryData: Uint8ClampedArray | Uint8Array,
  w: number,
  baseRows: string[],
): boolean {
  const cleanBase = baseRows.filter((r) => r.length > 0);
  if (cleanBase.some((r) => /[^\x00-\x7f]/.test(r))) return false;
  const baseFirst5Max = cleanBase
    .slice(0, 5)
    .reduce((m, r) => Math.max(m, charsetCharacters(r).length), 0);
  if (baseFirst5Max >= 16) return false;

  const merged = reconcileRowBands(
    mergeAccentBands(rawBands, EXTENDED_LATIN_ROWS),
    binaryData,
    w,
    EXTENDED_LATIN_ROWS,
  );
  if (merged.length !== EXTENDED_LATIN_ROWS.length) return false;

  const first5Cells = merged
    .slice(0, 5)
    .map(([y0, y1]) => mergeNarrowRuns(sliceRunsInBand(binaryData, w, y0, y1)).length);
  const wideRows = first5Cells.filter((n) => n >= 15 && n <= 24).length;
  const sorted = [...first5Cells].sort((a, b) => a - b);
  return wideRows >= 4 && sorted[2] >= 16;
}

export function isExtendedLatinSheet(
  img: HTMLImageElement | ImageBitmap,
  opts: TraceOpts,
  baseRows: string[],
): boolean {
  try {
    const TC = w().TracerCore;
    const { src, w: iw, h: ih } = prepMonoSource(img);
    const bin = TC.binarizeFull(src, iw, ih, opts.threshold, opts.invert, opts.weight);
    const rawBands = mergeSliverBands(TC.detectRowsInBinary(bin.data, bin.w, bin.h) as number[][]);
    return matchesExtendedLatinLayout(rawBands, bin.data, bin.w, baseRows);
  } catch {
    return false;
  }
}

/** Per-scanline ink counts from a binarized RGBA raster (0 = ink). */
function inkRowProfile(data: Uint8ClampedArray | Uint8Array, w: number, h: number): number[] {
  const rows = new Array<number>(h).fill(0);
  for (let y = 0; y < h; y++) {
    const base = y * w;
    for (let x = 0; x < w; x++) if (data[(base + x) * 4] === 0) rows[y]++;
  }
  return rows;
}
const STROKE_FLOOR_GATE = 0.025; // ·rowH — genuinely disintegrating ink only; every intentional thin hand (light 0.038, engrosser 0.057) is spared
const STROKE_FLOOR_TARGET = 0.04; // ·rowH — when it trips, nudge toward barely-solid, not restyled
const STROKE_FLOOR_MAX_WEIGHT = 1; // one dilation step (+2px) — the minimal rescue; two steps restyled low-res hands

/** Detect a too-thin hand and return the binarize WEIGHT (dilation iterations) that
 *  thickens it to a readable floor; returns baseWeight unchanged for a normal or
 *  bold hand, so the gate never touches a hand that is already solid. Stroke width
 *  is the median horizontal ink-run across the inked scanlines, measured against the
 *  median row height; a run longer than a row is a stroke LENGTH (a horizontal bar),
 *  not a width, so it is ignored. */
export function strokeWeightFloor(data: Uint8ClampedArray | Uint8Array, w: number, h: number, bands: number[][], baseWeight: number): number {
  if (!bands.length) return baseWeight;
  const heights = bands.map((b) => b[1] - b[0]).sort((a, b) => a - b);
  const rowH = heights[Math.floor(heights.length / 2)];
  if (rowH < 6) return baseWeight;
  const cap = rowH;
  const runs: number[] = [];
  for (const [y0, y1] of bands) {
    for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++) {
      let run = 0;
      const base = y * w;
      for (let x = 0; x < w; x++) {
        if (data[(base + x) * 4] === 0) run++;
        else {
          if (run > 0 && run <= cap) runs.push(run);
          run = 0;
        }
      }
      if (run > 0 && run <= cap) runs.push(run);
    }
  }
  if (runs.length < 20) return baseWeight;
  runs.sort((a, b) => a - b);
  const strokePx = runs[Math.floor(runs.length / 2)];
  const strokeFrac = strokePx / rowH;
  let weight = baseWeight;
  if (strokeFrac < STROKE_FLOOR_GATE) {
    const need = Math.ceil((STROKE_FLOOR_TARGET * rowH - strokePx) / 2);
    weight = Math.max(baseWeight, Math.min(STROKE_FLOOR_MAX_WEIGHT, need));
  }
  (globalThis as unknown as { __lastWeightFloor?: object }).__lastWeightFloor = { rowH, strokePx, strokeFrac: +strokeFrac.toFixed(3), weight };
  return weight;
}

export async function traceSheet(
  img: HTMLImageElement | ImageBitmap,
  rowChars: string[],
  opts: TraceOpts,
  onProgress?: Progress,
  sessionRole: 'base' | 'variation' | 'supplement' = 'base',
): Promise<TraceResult> {
  rowChars = validateCharset(rowChars);
  if (sessionRole !== 'base' && !_monoSession) throw new Error('trace the base sheet before adding another sheet');
  const TC = w().TracerCore;
  const { src, w: iw, h: ih } = prepMonoSource(img);
  const lines = rowChars.filter((r) => r.length > 0);
  const hasAccents = lines.some((line) => charsetCharacters(line).some((c) => latinAccent(c)));
  onProgress?.('binarize', 'threshold · otsu adaptive');
  let bin = TC.binarizeFull(src, iw, ih, opts.threshold, opts.invert, opts.weight);
  const effOpts = bin.autoInverted && !opts.invert ? { ...opts, invert: true } : opts;
  onProgress?.('slice', 'detecting rows + cells');
  let bands = mergeSliverBands(TC.detectRowsInBinary(bin.data, bin.w, bin.h) as number[][]);
  // Shadow-robust row detection (the mono twin of detectColorGeometry's
  // shadow-awareness): a generator's soft emboss shadow binarizes as ink at the
  // standard cutoff and bridges the row gaps (a Nano Banana sheet merged 7 rows
  // into 4, garbling the whole charset). Rows detected on the DARK CORE alone
  // (strict cutoff) cannot be shadow-bridged, and shadow merging only ever
  // REDUCES the row count, so when the standard pass is under-counted, the dark
  // core separates fused rows without fragmenting already-clean rows into 2x halves.
  if (!effOpts.invert && effOpts.threshold > SHADOW_ROW_THRESHOLD) {
    const strictCap = !hasAccents && lines.length > 0 ? lines.length : Infinity;
    if (bands.length < strictCap) {
      const strict = TC.binarizeFull(src, iw, ih, SHADOW_ROW_THRESHOLD, effOpts.invert, effOpts.weight);
      const strictBands = mergeSliverBands(TC.detectRowsInBinary(strict.data, strict.w, strict.h) as number[][]);
      if (strictBands.length > bands.length && !looksLikeRowFragmentation(bands, strictBands, hasAccents ? 0 : lines.length)) {
        bands = strictBands;
      }
      if (bands.length < strictCap) {
        bands = splitBandsAtValleys(inkRowProfile(strict.data, strict.w, strict.h), bands, strictCap);
      }
    }
  }
  {
    const hs = bands.map((b) => b[1] - b[0]).sort((a, b) => a - b);
    (globalThis as unknown as { __lastFine?: object }).__lastFine = {
      fine: !!effOpts.fineDetail,
      rowH: hs.length ? hs[Math.floor(hs.length / 2)] : 0,
    };
  }
  // Stroke-weight floor: a faint or thin-pen sheet traces to wispy strokes that
  // break and fade at text size. If the hand reads too thin, re-binarize with a
  // bounded dilation (the engine's existing weight knob) so the strokes come out
  // solid. Gated, so a normal or bold hand never trips it and is left untouched.
  const wFloor = strokeWeightFloor(bin.data, bin.w, bin.h, bands, effOpts.weight);
  if (wFloor > effOpts.weight) {
    bin = TC.binarizeFull(src, iw, ih, effOpts.threshold, effOpts.invert, wFloor);
    bands = mergeSliverBands(TC.detectRowsInBinary(bin.data, bin.w, bin.h) as number[][]);
  }
  bands = mergeAccentBands(joinLowFlatBands(bands, bin.data, bin.w), rowChars);
  if (bands.length > lines.length) {
    bands = reconcileRowBands(bands, bin.data, bin.w, lines);
  }
  const illuminated = !!bin.illuminated;
  const rowWarning =
    bands.length !== lines.length
      ? `detected ${bands.length} rows but your charset has ${lines.length} lines. Glyphs are probably misaligned; edit the charset to match your sheet.`
      : '';
  const n = Math.min(bands.length, lines.length);
  const accentMarks = accentOwnershipForRows(bin.data, bin.w, bin.h, bands, lines);
  const rowGlyphs: Glyph[][] = [];
  const rowInfo: MonoRowInfo[] = [];
  const fusedRows: number[] = [];
  for (let i = 0; i < n; i++) {
    onProgress?.('trace', `row ${i + 1}/${n} · contours`);
    const r = await rowToGlyphs(bin.data, bin.w, bin.h, bands[i][0], bands[i][1], lines[i], effOpts, 'auto', src, accentMarks, i, illuminated);
    rowGlyphs.push(r.glyphs);
    rowInfo.push({ index: i, chars: lines[i], slicer: r.slicer, forced: r.forced, cellCount: r.cellCount, expected: charsetCharacters(lines[i]).length, glyphCount: r.glyphs.length, cells: r.cells });
    // Connected-letters guard: a row whose letters run together (a cursive drawn
    // as one unbroken line) has no whitespace for the slicer to cut on, so the
    // NATURAL count collapses far below the charset even though the forced cut
    // still returns `expected` cells sliced at arbitrary minima (garbled). The
    // maker joins SEPARATE letters; it cannot split a fused row.
    const expected = charsetCharacters(lines[i]).length;
    if (expected >= 4 && r.naturalCount <= Math.max(1, Math.ceil(expected * 0.4))) fusedRows.push(i + 1);
  }
  const glyphs = rowGlyphs.flat();
  const connectedWarning = fusedRows.length
    ? `row ${fusedRows.join(', ')} ${fusedRows.length > 1 ? 'look' : 'looks'} drawn as one joined line (the letters run together, so they cannot be told apart). Cursive letters need a small gap between them — the maker joins them back up on its own. Redraw or regenerate that row with the letters apart.`
    : '';
  const report = reportForGlyphs(glyphs);
  // Variations belong to the base session. Replacing it here would make a row
  // edit silently switch to the last sheet and rebuild without the alternates.
  const session: MonoSession = { data: bin.data, W: bin.w, H: bin.h, bands, lines, opts: effOpts, rowGlyphs, rowInfo, sourceImg: src, illuminated, variantSheets: [] };
  if (sessionRole === 'variation') {
    if (glyphs.length) _monoSession!.variantSheets.push(session);
  } else if (sessionRole === 'supplement') {
    _monoSession!.supplementSheet = session;
  } else {
    _monoSession = session;
  }
  return { glyphs, rowWarning: connectedWarning || rowWarning, detectedRows: bands.length, report, rows: rowInfo };
}

/** Re-slice one mono row with a chosen slicer (and the current trace opts, so a
 *  threshold change takes effect), then rebuild the font. Rolls the row back if
 *  the rebuild fails, so the session stays usable. */
export async function editMonoRow(
  rowIndex: number,
  slicer: SlicerKind,
  family: string,
  opts: TraceOpts,
  spacingPct?: number,
  trimFlourishes?: boolean,
  connect?: boolean,
  connectOverlapPct?: number,
  onProgress?: Progress,
  smoothJoins?: boolean,
  style?: string,
  sheetIndex = 0,
): Promise<{ result: FontResult; glyphCount: number; report: GlyphReport[]; rows: MonoRowInfo[]; variants: number } & ReturnType<typeof retraceSummary>> {
  const base = _monoSession;
  if (!base) throw new Error('no mono build session — build a font first');
  const s = [base, ...base.variantSheets, ...(base.supplementSheet ? [base.supplementSheet] : [])][sheetIndex];
  if (!s) throw new Error('bad sheet index ' + sheetIndex);
  if (rowIndex < 0 || rowIndex >= s.rowGlyphs.length) throw new Error('bad row index ' + rowIndex);
  const prevGlyphs = s.rowGlyphs[rowIndex];
  const prevInfo = s.rowInfo[rowIndex];
  const prevOpts = s.opts;
  try {
    const effOpts = s.opts.invert && !opts.invert ? { ...opts, invert: true } : opts;
    const band = s.bands[rowIndex];
    const chars = s.lines[rowIndex];
    const accentMarks = accentOwnershipForRows(s.data, s.W, s.H, s.bands, s.lines, s.rowInfo.map((r, i) => i === rowIndex ? slicer : r.slicer));
    const r = await rowToGlyphs(s.data, s.W, s.H, band[0], band[1], chars, effOpts, slicer, s.sourceImg, accentMarks, rowIndex, !!s.illuminated);
    s.rowGlyphs[rowIndex] = r.glyphs;
    s.opts = effOpts;
    s.rowInfo[rowIndex] = { index: rowIndex, chars, slicer: r.slicer, forced: r.forced, cellCount: r.cellCount, expected: charsetCharacters(chars).length, glyphCount: r.glyphs.length, cells: r.cells };
    if (!s.rowGlyphs.flat().length) throw new Error('no glyphs left after re-slicing this row');
    let glyphs = base.rowGlyphs.flat();
    let merged = mergeVariantSheets([glyphs, ...base.variantSheets.map(sheet => matchVariantSheetScale(glyphs, sheet.rowGlyphs.flat()))]);
    if (base.supplementSheet) {
      if (connect) throw new Error('Turn off connected cursive to use an accents sheet.');
      merged = mergeSupplementSheet(merged, matchSupplementSize(glyphs, base.supplementSheet.rowGlyphs.flat()));
      glyphs = merged.filter(g => !g.variantSuffix);
    }
    const result = await buildFont(
      merged,
      { family: family.trim() || 'Handmade', style, formats: ['otf', 'ttf', 'woff2'], spacingPct, trimFlourishes, connect, connectOverlapPct, smoothJoins, naturalVariation: base.variantSheets.length > 0 },
      onProgress,
    );
    return { result, glyphCount: glyphs.length, report: reportForGlyphs(glyphs), rows: s.rowInfo.slice(), variants: base.variantSheets.length, ...retraceSummary(merged) };
  } catch (e) {
    s.rowGlyphs[rowIndex] = prevGlyphs;
    s.rowInfo[rowIndex] = prevInfo;
    s.opts = prevOpts;
    throw e;
  }
}

// ---- worker font build -----------------------------------------------------

let _worker: Worker | null = null;
let _next = 0;
const _reqs = new Map<number, { resolve: (v: FontResult) => void; reject: (e: Error) => void; progress?: Progress }>();

function getWorker(): Worker {
  if (_worker) return _worker;
  _worker = new Worker(`/assets/vendor/font-engine-worker.js?v=${ENGINE_VERSION}`);
  _worker.addEventListener('message', (e: MessageEvent) => {
    const { id, type, payload } = e.data || {};
    const req = _reqs.get(id);
    if (!req) return;
    if (type === 'progress') req.progress?.(payload?.step ?? 'build', payload?.message ?? '');
    else if (type === 'result') {
      _reqs.delete(id);
      req.resolve(payload);
    } else if (type === 'error') {
      _reqs.delete(id);
      req.reject(new Error(payload?.message || 'worker failed'));
    }
  });
  _worker.addEventListener('error', (e) => {
    for (const [id, req] of _reqs) {
      req.reject(new Error('worker crashed: ' + (e.message || 'unknown')));
      _reqs.delete(id);
    }
    _worker = null;
  });
  return _worker;
}

export interface BuildOpts {
  family: string;
  style?: string;
  upm?: number;
  formats?: Array<'otf' | 'ttf' | 'woff' | 'woff2'>;
  /** Auto-level separate letters by default. Connected cursive uses its own
   *  placement pass. False preserves the source row baselines. */
  autoBaseline?: boolean;
  /** Letter spacing. 0/unset measures the letterforms; 1-12 overrides the
   *  measured margin with that percent of UPM per side. */
  spacingPct?: number;
  /** Measure each glyph's advance from its dense ink body and let thin
   *  flourish tails overhang the neighboring letters (negative side
   *  bearings), the way a real italic is fit. For script faces whose swashes
   *  otherwise ride inside the advance as dead air. */
  trimFlourishes?: boolean;
  /** Connected-cursive mode: place each glyph by its connection plugs so the
   *  letters join. Mutually exclusive with trimFlourishes (connect wins) and
   *  forces an upright Regular style (the worker slants on the style name, and a
   *  slant voids the joins). */
  connect?: boolean;
  /** Connected single-sheet builds automatically shorten and smooth long,
   *  measurable terminals. False selects standard placement; true explicitly
   *  requests smoothing even on a short-entry hand. */
  smoothJoins?: boolean;
  /** Seamless overlap as a fraction of x-height. 0 (default) is the consistent
   *  touch floor; a small positive value merges the strokes. */
  connectOverlapPct?: number;
  /** Natural variation: build from a merged same-hand palette (bases plus
   *  .cv01/.cv02 variant glyphs, see mergeVariantSheets) and emit a GSUB `calt`
   *  table so a repeated letter cycles through its variants. Mutually exclusive
   *  with connect/trimFlourishes (a plain mono build with cycling variants). */
  naturalVariation?: boolean;
  /** Seam alternates (ADR 0048, PARKED — connect only, default OFF): a
   *  measured high exit gains a .jn01 alternate substituted by calt before a
   *  low-entry follower. Both warp geometries failed the judge panel (eyelets
   *  lowering through the entry; needle whiskers truncating at the seam), so
   *  nothing sets this except the e2e test hook; the machinery stays banked
   *  for the stroke-model rework (ADR 0049). */
  seamAlternates?: boolean;
}

// ---- flourish trim: body advances with overhang -----------------------------

/** Pure: find the dense body of an ink column-area histogram. Only columns
 *  THIN relative to the letter's peak density (< thinFrac * peak) are ever
 *  trimmable, so a stem, bar, or thick serif always stops the walk; the area
 *  budget (areaFrac of total) and maxTrimFrac then bound how much tail can
 *  go, and a side only trims at all when the tail covers a real extent
 *  (>= minExtentFrac of the ink span). */
export function bodyBoundsFromColumns(
  cols: number[],
  opts: { areaFrac?: number; minExtentFrac?: number; maxTrimFrac?: number; thinFrac?: number; maxSpanFrac?: number } = {},
  spans?: number[],
): { min: number; max: number } | null {
  const areaFrac = opts.areaFrac ?? 0.08;
  const minExtentFrac = opts.minExtentFrac ?? 0.04;
  const maxTrimFrac = opts.maxTrimFrac ?? 0.3;
  const thinFrac = opts.thinFrac ?? 0.5;
  // a tail column's ink is vertically compact (one stroke crossing); a column
  // in a letter's aperture (the mouth of a c, the eye-and-arm side of an e)
  // has ink at top AND bottom and spans most of the glyph's height. Spans
  // above this fraction are structure, never tail.
  const maxSpanFrac = opts.maxSpanFrac ?? 0.55;
  let first = -1,
    last = -1,
    total = 0,
    peak = 0;
  for (let i = 0; i < cols.length; i++) {
    if (cols[i] > 0) {
      if (first < 0) first = i;
      last = i;
      total += cols[i];
      if (cols[i] > peak) peak = cols[i];
    }
  }
  if (first < 0 || total <= 0) return null;
  const inkW = last - first + 1;
  const thin = peak * thinFrac;
  const budget = total * areaFrac;
  const maxTrim = Math.floor(inkW * maxTrimFrac);
  const minExtent = Math.max(2, Math.round(inkW * minExtentFrac));
  const tailish = (i: number) => cols[i] < thin && (!spans || spans[i] <= maxSpanFrac);

  let lo = first;
  let spent = 0;
  while (lo < last && tailish(lo) && spent + cols[lo] <= budget && lo - first < maxTrim) {
    spent += cols[lo];
    lo++;
  }
  if (lo - first < minExtent) lo = first;

  let hi = last;
  spent = 0;
  while (hi > lo && tailish(hi) && spent + cols[hi] <= budget && last - hi < maxTrim) {
    spent += cols[hi];
    hi--;
  }
  if (last - hi < minExtent) hi = last;

  return { min: lo, max: hi };
}

/** Translate a Potrace path d-string (absolute M/L/C/Q commands) along x. */
export function translatePathX(d: string, dx: number): string {
  if (!dx) return d;
  let xNext = true;
  return d.replace(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?|[A-Za-z]/g, (tok) => {
    if (/[A-Za-z]/.test(tok)) {
      xNext = true; // every supported command starts its args on an x
      return tok;
    }
    const isX = xNext;
    xNext = !xNext;
    return isX ? String(Math.round((parseFloat(tok) + dx) * 1000) / 1000) : tok;
  });
}

/** Scale + translate a Potrace path d-string along x only (x -> x*sx + tx); y is
 *  untouched. Used to register a natural-variation variant's body onto its base's
 *  body so the variant fills the base metric box (the palette sheets are not
 *  perfectly aligned). */
export function scaleTranslatePathX(d: string, sx: number, tx: number): string {
  if (sx === 1 && !tx) return d;
  let xNext = true;
  return d.replace(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?|[A-Za-z]/g, (tok) => {
    if (/[A-Za-z]/.test(tok)) {
      xNext = true;
      return tok;
    }
    const isX = xNext;
    xNext = !xNext;
    return isX ? String(Math.round((parseFloat(tok) * sx + tx) * 1000) / 1000) : tok;
  });
}

/** Compress a connecting tail horizontally toward the body edge: for x on the tail
 *  side of `edge`, x -> edge + (x - edge) * scale (0<scale<1 shortens it); the body
 *  side and y are untouched. side 'left' compresses the entry tail (x < edge).
 *  Used by compressConnectorTails to shorten a flashy hand's over-long entry sweeps
 *  so the letter places tight. Absolute M/L/C/Q only, the translatePathX walker. */
export function warpTailX(d: string, edge: number, scale: number, side: 'left' | 'right'): string {
  if (scale === 1) return d;
  let xNext = true;
  return d.replace(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?|[A-Za-z]/g, (tok) => {
    if (/[A-Za-z]/.test(tok)) {
      xNext = true;
      return tok;
    }
    if (!xNext) {
      xNext = true;
      return tok; // y untouched
    }
    xNext = false;
    const x = parseFloat(tok);
    const onTail = side === 'left' ? x < edge : x > edge;
    return onTail ? String(Math.round((edge + (x - edge) * scale) * 1000) / 1000) : tok;
  });
}

/** Shift a Potrace path's y along the tail beyond `edge` by a ramped delta: 0 at
 *  the body edge, full `dy` at the connector `tip`. `side` 'right' warps the exit
 *  tail (x > edge, tip > edge), 'left' the entry tail (x < edge, tip < edge). Used
 *  to lower a high connecting stub onto a shared low join line so a seam meets flush
 *  instead of the exit of one letter crossing the entry of the next at a different
 *  height. x is never touched, so the connector keeps its horizontal reach. */
export function warpTailY(d: string, edge: number, tip: number, dy: number, side: 'left' | 'right'): string {
  const span = tip - edge;
  if (!dy || span === 0) return d;
  let xNext = true;
  let ramp = 0;
  return d.replace(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?|[A-Za-z]/g, (tok) => {
    if (/[A-Za-z]/.test(tok)) {
      xNext = true;
      return tok;
    }
    if (xNext) {
      xNext = false;
      const x = parseFloat(tok);
      const onTail = side === 'right' ? x > edge : x < edge;
      let t = onTail ? (x - edge) / span : 0;
      if (t < 0) t = 0;
      if (t > 1) t = 1;
      ramp = t;
      return tok; // x untouched
    }
    xNext = true;
    return ramp ? String(Math.round((parseFloat(tok) + ramp * dy) * 1000) / 1000) : tok;
  });
}

/** Rasterize a glyph's paths (one Path2D, evenodd so counters subtract) and
 *  measure each x column (filled pixel count + the column's ink y-span as a
 *  fraction of the glyph's full ink height — the tail-vs-aperture signal),
 *  plus each pixel ROW's leftmost/rightmost ink x for the pairwise
 *  fusion check. */
function glyphColumnAreas(g: Glyph): {
  cols: number[];
  spans: number[];
  rowLeft: number[];
  rowRight: number[];
  rowCounter: number[];
  /** per-column ink y-extents — the terminal stroke model reads its
   *  cross-sections here (per-row extents smear a sloped tail, ADR 0049) */
  colTop: number[];
  colBot: number[];
  inkTopRow: number;
} | null {
  const cw = Math.max(1, Math.ceil(g.cellW));
  const ch = Math.max(1, Math.ceil(g.cellH));
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#000';
  try {
    ctx.fill(new Path2D(g.paths.join(' ')), 'evenodd');
  } catch {
    return null;
  }
  const img = ctx.getImageData(0, 0, cw, ch).data;
  const cols = new Array<number>(cw).fill(0);
  const minY = new Array<number>(cw).fill(Infinity);
  const maxY = new Array<number>(cw).fill(-1);
  const rowLeft = new Array<number>(ch).fill(Infinity);
  const rowRight = new Array<number>(ch).fill(-Infinity);
  const rowCounter = new Array<number>(ch).fill(0);
  let gMin = Infinity,
    gMax = -1;
  for (let p = 0; p < img.length; p += 4) {
    if (img[p + 3] > 127) {
      const i = (p >> 2) % cw;
      const y = ((p >> 2) / cw) | 0;
      cols[i]++;
      if (y < minY[i]) minY[i] = y;
      if (y > maxY[i]) maxY[i] = y;
      if (i < rowLeft[y]) rowLeft[y] = i;
      if (Number.isFinite(rowRight[y])) rowCounter[y] = Math.max(rowCounter[y], i - rowRight[y] - 1);
      if (i > rowRight[y]) rowRight[y] = i;
      if (y < gMin) gMin = y;
      if (y > gMax) gMax = y;
    }
  }
  const inkH = Math.max(1, gMax - gMin + 1);
  const spans = cols.map((n, i) => (n > 0 ? (maxY[i] - minY[i] + 1) / inkH : 0));
  return { cols, spans, rowLeft, rowRight, rowCounter, colTop: minY, colBot: maxY, inkTopRow: gMin === Infinity ? 0 : gMin };
}

/** Stage A of connector reconstruction (ADR 0049): recover a terminal tail as
 *  a STROKE — centerline, slope-corrected width, attachment point + tangent
 *  at the body edge, and the tip — from the per-column extents. Walks outward
 *  from the body edge while columns carry ink; null when the tail is absent
 *  or too short to carry a tangent. A curled tail's cross-section reads as
 *  the union of its passes (over-wide); the median width damps it. */
export function traceTerminalStroke(
  prof: { cols: number[]; colTop: number[]; colBot: number[] },
  body: { min: number; max: number },
  _baseY: number,
  _xhPx: number,
  side: 'left' | 'right',
): {
  points: Array<{ x: number; y: number }>;
  width: number;
  /** stroke weight at the attachment end (median of the first columns) — a
   *  drawn tail thins toward its tip, so the whole-tail median understates
   *  the width a reconstructed connector must carry (Stage D panel finding) */
  rootWidth: number;
  /** per-column slope-corrected widths, attach → tip (diagnostics) */
  widths: number[];
  attach: { x: number; y: number };
  tip: { x: number; y: number };
  tangent: { dx: number; dy: number };
} | null {
  const step = side === 'right' ? 1 : -1;
  const start = side === 'right' ? body.max + 1 : body.min - 1;
  const points: Array<{ x: number; y: number }> = [];
  const thicks: number[] = [];
  for (let x = start; x >= 0 && x < prof.cols.length; x += step) {
    const top = prof.colTop[x];
    const bot = prof.colBot[x];
    if (!isFinite(top) || bot < top || prof.cols[x] <= 0) break;
    points.push({ x, y: (top + bot) / 2 });
    thicks.push(bot - top + 1);
  }
  if (points.length < 3) return null;
  // per-column width = vertical thickness corrected by the local slope (a
  // diagonal stroke's vertical cut overstates its true width)
  const widths = points.map((p, i) => {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(points.length - 1, i + 1)];
    const slope = (b.y - a.y) / Math.max(1, Math.abs(b.x - a.x));
    return thicks[i] / Math.sqrt(1 + slope * slope);
  });
  const ws = widths.slice().sort((a, b) => a - b);
  const med0 = ws[Math.floor(ws.length / 2)];
  // The CONNECTOR-WEIGHT START. The first columns past the dense body can be
  // bowl-overlap unions (the o) or the letter's own tapered terminal stroke
  // (the w's descent from its final loop — drawn structure, never tail; the
  // wo pair wire-thinned when it was collapsed), then a separation pinch,
  // then the true connector flick. Three consecutive columns at sane width
  // (within [0.4, 2.5]x the whole-tail median) mark where the connector
  // begins; the stroke attaches THERE and everything before it stays the
  // letter's own ink. A clean tail qualifies at column 0 (unchanged).
  let tailStart = 0;
  for (let i = 0; i + 2 < widths.length; i++) {
    let sane = true;
    for (let j = 0; j < 3; j++) if (widths[i + j] > 2.5 * med0 || widths[i + j] < 0.4 * med0) sane = false;
    if (sane) {
      tailStart = i;
      break;
    }
  }
  if (points.length - tailStart < 3) tailStart = 0;
  const tPoints = points.slice(tailStart);
  const tWidths = widths.slice(tailStart);
  const tws = tWidths.slice().sort((a, b) => a - b);
  const width = tws[Math.floor(tws.length / 2)];
  const rws = tWidths.slice(0, 3).sort((a, b) => a - b);
  const rootWidth = rws[Math.floor(rws.length / 2)];
  const attach = tPoints[0];
  const tip = tPoints[tPoints.length - 1];
  const k = Math.min(3, tPoints.length - 1);
  const dxr = tPoints[k].x - tPoints[0].x;
  const dyr = tPoints[k].y - tPoints[0].y;
  const len = Math.max(1e-6, Math.hypot(dxr, dyr));
  return { points: tPoints, width, rootWidth, widths: tWidths, attach, tip, tangent: { dx: dxr / len, dy: dyr / len } };
}

/** Stage B of connector reconstruction (ADR 0049): the face's STANDARD JOIN,
 *  reduced from the per-glyph entry terminals (Stage A output) — median reach
 *  (how far the entry tip sits from the body edge, px), median tip height
 *  (·xh above baseline), median approach tangent (component-wise, renormalized).
 *  Null under the joiner minimum, same bar as the other median-driven passes. */
export function standardJoinFromEntries(
  entries: Array<{ reach: number; tipFrac: number; tangent: { dx: number; dy: number } }>,
): { reach: number; tipFrac: number; tangent: { dx: number; dy: number } } | null {
  if (entries.length < TAIL_MIN_JOINERS) return null;
  const med = (vals: number[]) => {
    const s = vals.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const dx = med(entries.map((e) => e.tangent.dx));
  const dy = med(entries.map((e) => e.tangent.dy));
  const len = Math.max(1e-6, Math.hypot(dx, dy));
  return {
    reach: med(entries.map((e) => e.reach)),
    tipFrac: med(entries.map((e) => e.tipFrac)),
    tangent: { dx: dx / len, dy: dy / len },
  };
}

// The synthesized stroke's tip tapers to this fraction of the measured width:
// enough thinning to bury shallowly in the follower's entry corridor, never a
// needle (the panel's word for a starved terminal). The taper lives INSIDE
// the overlap — full width through the join point — after the Stage D panel
// measured waists just above the junction where a whole-stroke taper had
// already starved the connector before it reached the follower's ink.
const CONNECTOR_TIP_TAPER = 0.35;
const CONNECTOR_TAPER_FLOOR = 0.6; // earliest t the taper may start (very long overlaps)
const CONNECTOR_SAMPLES = 24;

/** Stage B of connector reconstruction (ADR 0049): DRAW the connecting stroke
 *  from measured parameters. One cubic centerline tangent-matched at the
 *  attachment (inside the body ink), ending past the standard join point by
 *  `overlapLen` along the standard tangent; stroked at ±width/2 along the
 *  normals with the half-width clamped under the local radius of curvature
 *  (the inner offset of a tight bend would loop back and self-intersect);
 *  round start cap buried behind the attachment, tapered tip. Returns one
 *  closed absolute M/L path in cell coordinates, plus the sampled centerline
 *  and the tip for diagnostics. Null when a tangent is degenerate or the span
 *  is too short to carry a stroke. */
export function synthesizeConnector(
  attach: { x: number; y: number },
  tangentIn: { dx: number; dy: number },
  joinPoint: { x: number; y: number },
  tangentOut: { dx: number; dy: number },
  width: number,
  overlapLen?: number,
): { d: string; centerline: Array<{ x: number; y: number }>; tip: { x: number; y: number } } | null {
  const lIn = Math.hypot(tangentIn.dx, tangentIn.dy);
  const lOut = Math.hypot(tangentOut.dx, tangentOut.dy);
  if (lIn < 1e-6 || lOut < 1e-6 || !(width > 0)) return null;
  const tIn = { dx: tangentIn.dx / lIn, dy: tangentIn.dy / lIn };
  const tOut = { dx: tangentOut.dx / lOut, dy: tangentOut.dy / lOut };
  const over = overlapLen ?? 2 * width;
  const tip = { x: joinPoint.x + over * tOut.dx, y: joinPoint.y + over * tOut.dy };
  const span = Math.hypot(tip.x - attach.x, tip.y - attach.y);
  if (span < Math.max(2, width)) return null;

  // cubic centerline: control arms at a third of the span along each tangent
  const c = span / 3;
  const p0 = attach;
  const p1 = { x: attach.x + c * tIn.dx, y: attach.y + c * tIn.dy };
  const p2 = { x: tip.x - c * tOut.dx, y: tip.y - c * tOut.dy };
  const p3 = tip;
  const centerline: Array<{ x: number; y: number }> = [];
  const derivs: Array<{ dx: number; dy: number }> = [];
  const curvs: number[] = []; // SIGNED curvature: >0 = centre on the +normal side
  for (let i = 0; i <= CONNECTOR_SAMPLES; i++) {
    const t = i / CONNECTOR_SAMPLES;
    const u = 1 - t;
    centerline.push({
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
    });
    const dx = 3 * u * u * (p1.x - p0.x) + 6 * u * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x);
    const dy = 3 * u * u * (p1.y - p0.y) + 6 * u * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y);
    const ddx = 6 * u * (p2.x - 2 * p1.x + p0.x) + 6 * t * (p3.x - 2 * p2.x + p1.x);
    const ddy = 6 * u * (p2.y - 2 * p1.y + p0.y) + 6 * t * (p3.y - 2 * p2.y + p1.y);
    const speed = Math.max(1e-6, Math.hypot(dx, dy));
    derivs.push({ dx: dx / speed, dy: dy / speed });
    curvs.push((dx * ddy - dy * ddx) / (speed * speed * speed));
  }

  // taper start from arc length: full width THROUGH the join point AND
  // through most of the overlap, thinning only across the overlap's final
  // quarter — a taper spanning the whole overlap ran naked in the pair's
  // kern gap and read as a waist before the follower's stem (Stage D)
  let arcLen = 0;
  for (let i = 1; i < centerline.length; i++)
    arcLen += Math.hypot(centerline[i].x - centerline[i - 1].x, centerline[i].y - centerline[i - 1].y);
  const taperStart = Math.max(CONNECTOR_TAPER_FLOOR, 1 - 0.25 * (over / Math.max(1e-6, arcLen)));

  // half-width profile: full width until the taper start, then linear to the tip
  const half = (t: number) => {
    const base = width / 2;
    const f = t <= taperStart ? 1 : 1 - (1 - CONNECTOR_TIP_TAPER) * ((t - taperStart) / (1 - taperStart));
    return base * f;
  };

  const left: Array<{ x: number; y: number }> = [];
  const right: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= CONNECTOR_SAMPLES; i++) {
    const t = i / CONNECTOR_SAMPLES;
    // WIDTH-PRESERVING curvature guard: only the INNER rail (facing the
    // curvature centre) yields to the local radius — that is where the offset
    // loops back — and the outer rail swells by the remainder, like a brush
    // on an under-turn. Clamping both rails starved the trough (the Stage D
    // panel's needle-tendency waist).
    const hw = half(t);
    const k = curvs[i];
    const rad = Math.abs(k) > 1e-6 ? 1 / Math.abs(k) : Infinity;
    const hwIn = Math.min(hw, 0.85 * rad);
    const hwOut = hw + (hw - hwIn);
    const hwLeft = k > 0 ? hwIn : hwOut; // centre on +normal (left) when k > 0
    const hwRight = k > 0 ? hwOut : hwIn;
    const n = { dx: -derivs[i].dy, dy: derivs[i].dx };
    left.push({ x: centerline[i].x + n.dx * hwLeft, y: centerline[i].y + n.dy * hwLeft });
    right.push({ x: centerline[i].x - n.dx * hwRight, y: centerline[i].y - n.dy * hwRight });
  }

  // round start cap: semicircle behind the attachment (buried in body ink),
  // sweeping from the right rail around -tangentIn to the left rail
  const cap: Array<{ x: number; y: number }> = [];
  const hw0 = half(0);
  const n0 = { dx: -tIn.dy, dy: tIn.dx };
  for (let i = 1; i < 8; i++) {
    const a = (i / 8) * Math.PI;
    // rotate the -normal toward -tangent and on to +normal
    const cx = -Math.cos(a);
    const sx = Math.sin(a);
    cap.push({
      x: attach.x + hw0 * (cx * n0.dx - sx * tIn.dx),
      y: attach.y + hw0 * (cx * n0.dy - sx * tIn.dy),
    });
  }

  const fmt = (v: number) => String(Math.round(v * 1000) / 1000);
  const ring = [...left, ...right.slice().reverse(), ...cap];
  let d = `M ${fmt(ring[0].x)} ${fmt(ring[0].y)}`;
  for (let i = 1; i < ring.length; i++) d += ` L ${fmt(ring[i].x)} ${fmt(ring[i].y)}`;
  d += ' Z';
  return { d, centerline, tip };
}

/** Pure: dense-body edges from a column ink-count histogram — the leftmost and
 *  rightmost columns whose ink exceeds the threshold (the eye-body criterion). */
export function eyeBodyFromCols(cols: number[], th: number): { min: number; max: number } | null {
  let lo = -1,
    hi = -1;
  for (let i = 0; i < cols.length; i++)
    if (cols[i] > th) {
      if (lo < 0) lo = i;
      hi = i;
    }
  return lo < 0 ? null : { min: lo, max: hi };
}

/** Per-column ink pixel counts within a row band [yTop, yBot] of the glyph's
 *  cell — the join-zone view of a glyph's density, so a descender loop below
 *  the baseline never reads as body. Returns null without canvas (jsdom). */
function glyphBandColumnInk(g: Glyph, yTop: number, yBot: number): number[] | null {
  const cw = Math.max(1, Math.ceil(g.cellW));
  const ch = Math.max(1, Math.ceil(g.cellH));
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#000';
  try {
    ctx.fill(new Path2D(g.paths.join(' ')), 'evenodd');
  } catch {
    return null;
  }
  const y0 = Math.max(0, Math.min(ch - 1, yTop));
  const y1 = Math.max(0, Math.min(ch - 1, yBot));
  if (y1 < y0) return null;
  const img = ctx.getImageData(0, y0, cw, y1 - y0 + 1).data;
  const cols = new Array<number>(cw).fill(0);
  for (let p = 0; p < img.length; p += 4) if (img[p + 3] > 127) cols[(p >> 2) % cw]++;
  return cols;
}

/** The pad each glyph body gets per side, in cell pixels, sized so it lands
 *  as ~pct% of UPM after the engine's scale (scale = 0.8 * upm / maxAscPx). */
function bodyPadPx(glyphs: Glyph[], pct: number): number {
  const estimateBBox = w().estimateBBox;
  // Match the engine's scale reference, which excludes accented glyphs.
  const reference = glyphs.some(g => !hasCombiningMark(g.char)) ? glyphs.filter(g => !hasCombiningMark(g.char)) : glyphs;
  let maxAsc = 1;
  for (const g of reference) {
    for (const d of g.paths) {
      const bb = estimateBBox(d);
      if (bb) maxAsc = Math.max(maxAsc, g.baselineYInCell - bb.minY);
    }
  }
  return Math.max(1, Math.round((pct / 100) * (maxAsc / 0.8)));
}

/** Sample only the base alphabet: adding decorative alternates must not
 * reweight the family rhythm. Measure within the body, away from serifs and
 * arches; take one median per character so tall capitals get no extra votes. */
export function measureAutoSpacing(glyphs: Glyph[]): ReturnType<typeof chooseAutoSpacing> {
  const base = glyphs.filter(g => !g.variantSuffix);
  const emPx = w().measureGlyphBounds(base).maxAsc / 0.8;
  const samples: SpacingSample[] = [];
  for (const g of base) {
    if (!'HOnou'.includes(g.char) || g.char.length !== 1) continue;
    const prof = glyphColumnAreas(g);
    if (!prof) continue;
    const path = w().svgPathToOpentypePath(g.paths.join(' '), (x: number, y: number) => [x, y], false);
    if (!path.commands.length) continue;
    const bb = path.getBoundingBox(), height = g.baselineYInCell - bb.y1;
    const counters: number[] = [];
    for (let y = Math.max(0, Math.ceil(g.baselineYInCell - height * 0.7));
      y <= Math.min(prof.rowCounter.length - 1, g.baselineYInCell - height * 0.25); y++) {
      if (prof.rowCounter[y] > height * 0.04) counters.push(prof.rowCounter[y]);
    }
    counters.sort((a, b) => a - b);
    samples.push({ char: g.char, width: bb.x2 - bb.x1, counter: counters[Math.floor(counters.length / 2)] ?? 0 });
  }
  return chooseAutoSpacing(samples, emPx);
}

function fitCompleteOutlines(glyphs: Glyph[], padPx: number): Glyph[] {
  return glyphs.map(g => {
    const path = w().svgPathToOpentypePath(g.paths.join(' '), (x: number, y: number) => [x, y], false);
    if (!path.commands.length) return g;
    const bb = path.getBoundingBox();
    return { ...g, paths: g.paths.map(p => translatePathX(p, padPx - bb.x1)),
      cellW: bb.x2 - bb.x1 + padPx * 2 };
  });
}

/** Space a leaning or script alphabet with its letters stood upright (ADR 0108).
 * Only positions and widths change, never a drawing. Null when there is no H or x
 * to measure heights from. */
function fitLeaning(glyphs: Glyph[], pct: number, upm: number): { glyphs: Glyph[]; lean: number; pairs: PairAdjustment[] } | null {
  // The engine's own scale, for a 1000 unit em.
  const scale = 800 / w().measureGlyphBounds(glyphs).maxAsc;
  const spaced = spaceLeaning(glyphs.map(g => ({
    char: g.char,
    contours: flattenPath(w().svgPathToOpentypePath(g.paths.join(' '),
      (x: number, y: number) => [x * scale, (g.baselineYInCell - y) * scale], false).commands),
  })), pct);
  if (!spaced) return null;
  return {
    lean: spaced.lean,
    pairs: spaced.pairs.map(p => ({ ...p, value: Math.round(p.value * upm / 1000) })),
    glyphs: glyphs.map(g => {
      const place = spaced.placements.get(g.char.normalize('NFC'));
      return place ? { ...g, paths: g.paths.map(p => translatePathX(p, place.shift / scale)), cellW: place.advance / scale } : g;
    }),
  };
}

/** Re-fit glyphs on their dense ink body: the advance becomes body + 2*pad,
 *  the body is translated to start at pad, and any trimmed tail keeps its
 *  shape but overhangs the advance (negative left bearing or ink past the
 *  advance). Used with cell-width advance (shiftX = 0).
 *
 *  padAll=false (spacing auto): glyphs with no real tail pass through
 *  untouched, keeping the sheet's drawn pitch — an upright face is a no-op.
 *  padAll=true (the spacing knob is set): EVERY glyph re-anchors on its body
 *  with the knob as the pad, which is tight-advance rhythm with overhang. */
/** The aggressive fit for script faces: the area budget falls away (the thin
 *  gate and the cap still protect bodies) and tails may trim deeper. A skinny
 *  chancery l whose loop is a third of its own area needs this; an upright
 *  face must never get it, or a T's crossbar over-tucks. */
const SCRIPT_TRIM = { areaFrac: 1, maxTrimFrac: 0.45, thinFrac: 0.65 };
/** Letters whose right side may never trim: the projection there is the
 *  letterform, not a flourish, and overhanging it redraws the next pair.
 *  r: arm + a following stem fuses into an n. C and G: the top terminal
 *  overshoots the bottom arm (the aperture gate only protects columns where
 *  both arms stack), and overhung it fuses with a following ascender —
 *  Chelsea read as a C-h ligature. Real fonts fit all three wide. */
const NO_TRIM_RIGHT = new Set(['r', 'C', 'G']);
/** Misread-risk pairs verified AFTER trimming (the pairwise feedback pass):
 *  deep interpenetration inside the x-height strip on any of these redraws
 *  the pair, in any face. Mirrors the corpus lint's structural list. */
const FUSION_CHECK_PAIRS: Array<[string, string]> = [
  ['r', 'i'], ['r', 'n'], ['r', 'm'], ['r', 'u'], ['r', 'h'], ['r', 'l'], ['r', 'b'], ['r', 'k'],
  ['C', 'h'], ['C', 'l'], ['C', 'k'], ['C', 'b'], ['C', 'd'], ['G', 'h'], ['G', 'l'], ['G', 'n'],
  ['o', 'i'], ['o', 'l'], ['n', 'n'], ['l', 'l'], ['t', 't'], ['h', 'i'], ['m', 'i'], ['u', 'i'],
  // f is a legitimate swash crosser, but a marker face's f-bar lands flush on
  // the t-bar and welds; the body-strip scan tells the two apart (a chancery
  // flag crosses above the strip and stays untouched)
  ['f', 't'],
];
/** A face is script when at least this share of its glyphs carry a DEEP tail
 *  under the conservative rules. Only tails at least SCRIPT_TAIL_DEPTH of the
 *  glyph's ink width count: a chancery's sweeps run 10-40% deep, while rough
 *  casual faces (markers, prints) carry many shallow edge-tails that must not
 *  push them into the aggressive script fit (that is how Ink Free ended up
 *  welding its t crossbars together). */
const SCRIPT_TAIL_SHARE = 0.4;
const SCRIPT_TAIL_DEPTH = 0.08;

export function trimGlyphOverhangs(
  glyphs: Glyph[],
  padPx: number,
  opts: { padAll?: boolean; skipPairFeedback?: boolean; autoSpacing?: boolean } = {},
): { glyphs: Glyph[]; trimmed: number; script: boolean; upright?: boolean; conservative?: boolean } {
  // pass 1: profiles + conservative bounds, and let the sheet declare itself
  const profiles = glyphs.map((g) => glyphColumnAreas(g));
  const ink = profiles.map((prof) => {
    if (!prof) return null;
    let first = -1,
      last = -1;
    for (let i = 0; i < prof.cols.length; i++) {
      if (prof.cols[i] > 0) {
        if (first < 0) first = i;
        last = i;
      }
    }
    return first < 0 ? null : { first, last };
  });
  const xIndex = glyphs.findIndex(g => g.char === 'x' && !g.variantSuffix);
  const xHeight = xIndex >= 0 && profiles[xIndex]
    ? glyphs[xIndex].baselineYInCell - profiles[xIndex]!.inkTopRow : 0;
  const stems = glyphs.flatMap((g, i) => {
    const p = profiles[i];
    return p && !g.variantSuffix ? [{ char: g.char, baseline: g.baselineYInCell, left: p.rowLeft, right: p.rowRight }] : [];
  });
  // Auto favors keeping decorative ink inside the advance. Two independent
  // straight stems are enough to avoid treating doodle edges as script tails;
  // explicit flourish fitting retains its historical three-stem threshold.
  const strictUpright = hasStraightUprightStems(stems, xHeight);
  const upright = strictUpright || (!!opts.autoSpacing && hasStraightUprightStems(stems, xHeight, 2));
  // An accent supplement has no x-height/stem reference alphabet. Preserve
  // complete margins instead of guessing that its serifs are script tails.
  const accentOnly = !glyphs.some(g => !g.variantSuffix && /^[A-Za-z]$/.test(g.char)) && glyphs.some(g => latinAccent(g.char));
  if (upright || accentOnly) {
    // Keep the entire serif/diagonal inside the advance. Re-anchor every
    // glyph so the source sheet's cell widths cannot leave uneven spacing.
    // A native-resolution silhouette drops subpixel hairline serifs. Use the
    // actual curve bounds for bearings; raster bounds remain for classification.
    return { script: false, upright: true, conservative: !strictUpright, trimmed: 0, glyphs: fitCompleteOutlines(glyphs, padPx) };
  }
  const conservative = profiles.map((prof, i) =>
    prof && ink[i] ? bodyBoundsFromColumns(prof.cols, {}, prof.spans) : null,
  );
  let withInk = 0,
    deepTails = 0;
  for (let i = 0; i < glyphs.length; i++) {
    if (!ink[i]) continue;
    withInk++;
    const b = conservative[i];
    if (!b) continue;
    const inkW = ink[i]!.last - ink[i]!.first + 1;
    const trim = Math.max(b.min - ink[i]!.first, ink[i]!.last - b.max);
    if (trim >= inkW * SCRIPT_TAIL_DEPTH) deepTails++;
  }
  const script = withInk > 0 && deepTails / withInk >= SCRIPT_TAIL_SHARE;

  // pass 2: decide bounds, re-measuring with the script rules when the face
  // earned them (applied after the pairwise feedback below)
  let trimmed = 0;
  const decisions = glyphs.map((g, i) => {
    const prof = profiles[i];
    const span = ink[i];
    if (!prof || !span) return null;
    const body = script ? bodyBoundsFromColumns(prof.cols, SCRIPT_TRIM, prof.spans) : conservative[i];
    const hasTail = !!body && !(body.min === span.first && body.max === span.last);
    if (!hasTail && !opts.padAll) return null;
    if (hasTail) trimmed++;
    let min = hasTail ? body!.min : span.first;
    let max = hasTail ? body!.max : span.last;
    // Letter knowledge the geometry cannot supply: r's arm IS the letter, not
    // a flourish. Trimmed and overhung, r + a following stem fuses into an n.
    // Real fonts always keep the arm inside r's advance, so its right side
    // never trims. (The same arm shape on t is a crossbar and overhangs fine.)
    if (NO_TRIM_RIGHT.has(g.char)) max = span.last;
    return { min, max };
  });

  // pass 3: pairwise feedback. No per-glyph rule can know where an overhang
  // LANDS on each neighbor (Ink Free welds its t crossbars, chancery sweeps
  // read beautifully — same geometry, different neighbors), so verify the
  // trimmed result against the misread-risk pairs and back the trims off
  // exactly where a pair interpenetrates the x-height body strip too deeply.
  // Restores only ever grow advances, so a sequential sweep is stable.
  if (!opts.skipPairFeedback) {
    const byChar = new Map<string, number>();
    glyphs.forEach((g, i) => {
      if (decisions[i] || (profiles[i] && ink[i])) {
        if (!byChar.has(g.char)) byChar.set(g.char, i);
      }
    });
    // Accented glyphs never set the scale reference unless nothing else has ink.
    const plainInk = glyphs.some((g, i) => profiles[i] && ink[i] && !hasCombiningMark(g.char));
    let maxAsc = 1;
    let xAsc = 0;
    const xHeights: number[] = [];
    glyphs.forEach((g, i) => {
      const prof = profiles[i];
      if (!prof || !ink[i]) return;
      const asc = g.baselineYInCell - prof.inkTopRow;
      if (asc > maxAsc && (!plainInk || !hasCombiningMark(g.char))) maxAsc = asc;
      if (g.char === 'x') xAsc = asc;
      if ('xvwzonu'.includes(g.char)) xHeights.push(asc);
    });
    xHeights.sort((a, b) => a - b);
    const xh = xAsc || (xHeights.length ? xHeights[Math.floor(xHeights.length / 2)] : maxAsc * 0.5);
    // restore with margin: the corpus lint gates at 55/1000 of UPM, and its
    // band quantization differs slightly from this raster, so target ~18
    const maxPenPx = Math.max(3, Math.round((0.018 * maxAsc) / 0.8));

    // a re-anchored glyph's geometry shifts to pad-relative coordinates; an
    // untrimmed glyph keeps its original cell (and cell-width advance)
    const geom = (i: number) => {
      const d = decisions[i];
      if (d) return { adv: d.max - d.min + 1 + padPx * 2, off: padPx - d.min };
      return { adv: Math.max(1, Math.ceil(glyphs[i].cellW)), off: 0 };
    };
    for (const [lc, rc] of FUSION_CHECK_PAIRS) {
      const li = byChar.get(lc);
      const ri = byChar.get(rc);
      if (li === undefined || ri === undefined) continue;
      const Lp = profiles[li];
      const Rp = profiles[ri];
      if (!Lp || !Rp || !ink[li] || !ink[ri]) continue;
      const gL = glyphs[li];
      const gR = glyphs[ri];
      const GL = geom(li);
      const GR = geom(ri);
      let minGap = Infinity;
      for (let s = 0; s <= 32; s++) {
        const y = xh * 0.15 + ((xh * 0.95) * s) / 32; // the body strip
        const rowL = Math.round(gL.baselineYInCell - y);
        const rowR = Math.round(gR.baselineYInCell - y);
        if (rowL < 0 || rowL >= Lp.rowRight.length || rowR < 0 || rowR >= Rp.rowLeft.length) continue;
        if (!isFinite(Lp.rowRight[rowL]) || !isFinite(Rp.rowLeft[rowR])) continue;
        const rightL = Lp.rowRight[rowL] + GL.off;
        const leftR = Rp.rowLeft[rowR] + GR.off;
        const gap = GL.adv + leftR - rightL;
        if (gap < minGap) minGap = gap;
      }
      if (!isFinite(minGap) || minGap >= -maxPenPx) continue;
      let deficit = -minGap - maxPenPx;
      // restore the left glyph's right side first (the usual offender), then
      // the right glyph's left side
      if (decisions[li]) {
        const room = ink[li]!.last - decisions[li]!.max;
        const restore = Math.min(deficit, Math.max(0, room));
        decisions[li]!.max += restore;
        deficit -= restore;
      }
      if (deficit > 0 && decisions[ri]) {
        const room = decisions[ri]!.min - ink[ri]!.first;
        const restore = Math.min(deficit, Math.max(0, room));
        decisions[ri]!.min -= restore;
      }
    }
  }

  // pass 4: apply
  const out = glyphs.map((g, i) => {
    const d = decisions[i];
    if (!d) return g;
    const dx = padPx - d.min;
    return {
      ...g,
      paths: g.paths.map((p) => translatePathX(p, dx)),
      cellW: d.max - d.min + 1 + padPx * 2,
    };
  });
  return { glyphs: out, trimmed, script };
}

// ---- connected-cursive mode: join letters by their connection plugs ----------

/** Letters whose connecting EXIT rides above the baseline connector band, so
 *  the advance must be measured to the high plug or the high arm/terminal
 *  overhangs and welds the next letter. r is here (its arm sits above the band
 *  and IS the cursive lead-in, proven on the field sheet); f and t are NOT
 *  (their crossbars overhang by design above any band and would over-extend the
 *  advance — mirrors the trim path's f/t handling). Lowercase only; caps stand
 *  alone in v1. */
const HIGH_EXIT = new Set(['o', 'v', 'w', 'b', 'd', 's', 'u', 'r']);
/** Letters whose only outbound stroke is the descender below the baseline, out
 *  of every connector band. They join on the LEFT but break on the RIGHT (the
 *  next letter starts clean) rather than fake a step off the x-height body. */
const DESC_EXIT = new Set(['g', 'j', 'q', 'y', 'z']);
const UPPER = /[A-Z]/;
const LETTER = /[A-Za-z]/;

export type JoinClass = {
  kind: 'join' | 'break' | 'space';
  joinsLeft: boolean;
  joinsRight: boolean;
  highExit: boolean;
};

/** Classify a character for connected-cursive joining. Position-INDEPENDENT: a
 *  glyph's metrics must work in any context, so the class is a property of the
 *  character alone, never its sheet neighbors. Lowercase joins both sides;
 *  descender-exit lowercase (g j q y z) joins left but breaks right (its only
 *  exit is the descender, below every band); caps, digits, punctuation, and
 *  symbols stand alone (body advance, both sides); space is the word break.
 *  (Cap-into-lowercase joining is deferred to a v2 — caps reading as upright
 *  word-openers matched the approved prototype and avoids a tight cap advance
 *  welding the next letter.) */
export function joinClass(char: string): JoinClass {
  if (char === ' ') return { kind: 'space', joinsLeft: false, joinsRight: false, highExit: false };
  if (!LETTER.test(char)) return { kind: 'break', joinsLeft: false, joinsRight: false, highExit: false };
  // Caps open a word: a clean start on the left, but they JOIN RIGHT into the
  // following lowercase (body-edge advance + the connect kern even the gap) so a
  // capital no longer orphans with a wide space before its word.
  if (UPPER.test(char)) return { kind: 'join', joinsLeft: false, joinsRight: true, highExit: false };
  // Descender letters (g j q y z) JOIN RIGHT too: under the body-edge model the
  // x-height body carries the join while the loop hangs below, and the connect
  // kern's descender clearance keeps adjacent loops apart — so the through-line no
  // longer drops after a descender (the old break-right was for the band model).
  if (DESC_EXIT.has(char)) return { kind: 'join', joinsLeft: true, joinsRight: true, highExit: false };
  return { kind: 'join', joinsLeft: true, joinsRight: true, highExit: HIGH_EXIT.has(char) };
}

/** The single anchor/advance rule (the load-bearing geometry). Anchor and
 *  advance share one origin so consecutive plugs meet AND a round letter whose
 *  bowl bulges left of its entry never goes negative-x.
 *
 *  joinLeft  — the cursor arrives on this glyph's left plug, so anchor there:
 *              anchorOrigin = min(leftPlug, inkLeft); dx = -anchorOrigin. In
 *              connectGlyphs leftPlug (band ink) is always >= inkLeft (all ink),
 *              so this resolves to inkLeft and the leftmost ink lands at x=0; the
 *              min stays as a guard for any caller that passes a plug left of the
 *              ink. When false (a word-opener like a cap), give a left bearing.
 *  joinRight — advance to the right plug, less the overlap, so the next glyph
 *              meets it. When false (descender-exit), advance past the plug by a
 *              pad so the next glyph starts clean. */
export function anchorAdvance(p: {
  leftPlug: number;
  rightPlug: number;
  inkLeft: number;
  overlapPx: number;
  minAdvPx: number;
  leftPadPx: number;
  joinLeft: boolean;
  joinRight: boolean;
}): { dx: number; cellW: number } {
  const leftAnchor = p.joinLeft ? Math.min(p.leftPlug, p.inkLeft) : p.inkLeft - p.leftPadPx;
  const rightEnd = p.joinRight ? p.rightPlug - p.overlapPx : p.rightPlug + p.leftPadPx;
  return { dx: -leftAnchor, cellW: Math.max(p.minAdvPx, rightEnd - leftAnchor) };
}

// connect-mode constants (calibrated on the field cursive sheets in prototyping).
// The CONNECTION BAND: the horizontal strip from just above the baseline up to
// ~0.6 x-height, where a cursive's entry/exit join strokes ride. The leftmost
// ink in this band is the entry POINT, the rightmost is the exit POINT, and the
// glyph is placed so its exit meets the next glyph's entry. One band, one rule
// for both sides of every seam — the source of even, continuous joins.
const CONNECT_BAND_LO = 0.02; // ·xhPx — band bottom, just above the baseline (no-band gate)
const CONNECT_BAND_HI = 0.6; // ·xhPx — band top (no-band gate)
const BAND_MIN_ROWS = 2; // one finite row is raster noise; two = a real crossing
const BAND_MIN_AREA = 0.005; // band's share of the glyph's horizontal extent
// Body-edge connection: trim the thin entry/exit connecting strokes off each
// side aggressively (they are thin and vertically compact, so the thin/span
// gates still protect a real stem or arm), leaving the dense body whose edges
// carry tall ink — the consistent seam the join butts against.
const BODY_CONNECT_OPTS = { areaFrac: 0.25, minExtentFrac: 0.02, maxTrimFrac: 0.5, thinFrac: 0.6 };
const CONNECT_GAP_PCT = 0.16; // ·xhPx — gap between dense bodies; the real connecting strokes bridge it
const MIN_ADV_PCT = 0.18; // ·xhPx — narrow-letter advance floor (i l j)
const OVERLAP_PCT = 0.0; // ·xhPx — shipping default, the consistent-touch floor
const OVERLAP_SEAMLESS = 0.015; // ·xhPx — opt-in seamless overlap
const LEFT_PAD_FLOOR = 1; // px — break-class + post-break side bearing
// ·maxRowWidth — a row counts as the dense BODY (not a thin connector dip or a
// narrow descender stroke) when its ink is at least this share of the glyph's
// widest row. The body's bottom row is the true baseline; re-deriving it per
// glyph fixes the per-row baseline drift that left caps sitting above lowercase.
const BODY_BASE_FRAC = 0.35;
// ·xhPx — the largest DOWNWARD baseline correction the re-derivation may apply.
// The cap-float drift is moderate (~0.35 x-height); a descender drags the dense
// bottom far further (~0.8+), so this ceiling keeps descenders on the traced line.
const BASE_DOWN_TOL = 0.5;
// ·xhPx — the largest UPWARD correction: a letter drawn HIGH (its body floats above
// the line) is lifted onto its body bottom, but only by a moderate amount so a true
// above-line form is never yanked down.
const BASE_UP_TOL = 0.22;
// ·xhPx — a letter is a NORMAL sit (safe to lift) only when its lowest ink is within
// this of its dense body bottom; a top-heavy stem or a descender loop reaches further
// below and must keep the traced line.
const BASE_NORMAL_TOL = 0.12;

export interface FaceMetrics {
  xhPx: number;
  maxAscRaster: number;
  maxAscBBox: number;
  capHpx: number;
}

/** Face-wide measurements, computed once. Two ascent values are kept separate
 *  on purpose: the RASTER ascent (from the rendered glyph rows) drives band
 *  geometry, which lives in cell-pixel space; the estimateBBox ascent matches
 *  the engine's own scale (0.80*upm/maxAscBBox) and drives px<->UPM conversions.
 *  Mixing them drifts the realized overlap/penetration off its intended size. */
export function faceMetrics(glyphs: Glyph[], profiles?: (ReturnType<typeof glyphColumnAreas>)[]): FaceMetrics {
  const estimateBBox = w().estimateBBox;
  // Both ascents follow the engine's scale reference: accented glyphs are
  // excluded unless the face has nothing else (ADR 0072).
  const reference = glyphs.some(g => !hasCombiningMark(g.char));
  let maxAscBBox = 1;
  if (estimateBBox) {
    for (const g of glyphs)
      if (!reference || !hasCombiningMark(g.char)) for (const d of g.paths) {
        const bb = estimateBBox(d);
        if (bb) maxAscBBox = Math.max(maxAscBBox, g.baselineYInCell - bb.minY);
      }
  }
  let maxAscRaster = 1,
    xAsc = 0;
  const xHeights: number[] = [];
  const capAsc: number[] = [];
  glyphs.forEach((g, i) => {
    const prof = profiles ? profiles[i] : glyphColumnAreas(g);
    if (!prof) return;
    const asc = g.baselineYInCell - prof.inkTopRow;
    if (asc > maxAscRaster && (!reference || !hasCombiningMark(g.char))) maxAscRaster = asc;
    if (g.char === 'x') xAsc = asc;
    if ('xvwzonu'.includes(g.char)) xHeights.push(asc);
    if ('HBEINPRT'.includes(g.char)) capAsc.push(asc);
  });
  xHeights.sort((a, b) => a - b);
  const xhPx = xAsc || (xHeights.length ? xHeights[Math.floor(xHeights.length / 2)] : maxAscRaster * 0.5);
  capAsc.sort((a, b) => a - b);
  const capHpx = capAsc.length ? capAsc[Math.floor(capAsc.length / 2)] : xhPx / 0.7;
  return { xhPx, maxAscRaster, maxAscBBox, capHpx };
}

// ·xh — entry-reach placement normalization gate (ADR 0043). The advance model
// makes per-pair body daylight = the connector gap + the RIGHT letter's
// entry-tail reach, so a hand whose reaches SCATTER carries that scatter
// straight into the rendered rhythm (the thin-hand field failure). When the
// spread of the face's entry reaches exceeds this, the face places by its
// EYE-BODY (dense columns) on both edges; a consistent hand stays
// byte-identical. Calibration (probe, 11 connect faces): FIRE handmade 0.242 /
// cc-4 0.270 / light 0.212; SKIP signature 0.171 / cc-3 0.165 / copperplate
// 0.146 / cc-7 0.127 / cc-5 0.121 / cc-6 0.112. A long-sweep hand (flashy
// 1.00, cc-2 0.62) is exempted by the median test (TAIL_GATE_FRAC): its deep
// reaches are intentional flourish (ADR 0040), not scatter.
const ENTRY_REACH_SD_GATE = 0.19;
// ·xh — the eye-body column criterion (the corpus probe's own body definition,
// applied at full cell resolution): a column belongs to the dense body the eye
// reads when its ink pixel count spans at least this share of the x-height.
const EYE_BODY_FRAC = 0.45;
// ·xh — the exit-overhang lap allowance on a normalized (bridged) face. The
// next glyph's stem sits exactly at the advance, so ink overhanging the advance
// laps that stem by the same amount. A lead-in arm (r) or exit flick may lap
// this far onto the stem — the join — and any deeper ride-through grows the
// advance by the excess. Per-glyph and constant, so within-letter rhythm stays
// even; this REPLACES the row-min weld on bridged faces (whose formula reads
// the deliberate bridge as a crash: ADR 0043, structural 269 on rl).
const ARM_LAP_FRAC = 0.12;

const TAIL_GATE_FRAC = 0.6; // ·xhPx — a hand whose MEDIAN entry tail exceeds this is a long-sweep hand
const TAIL_MAX_FRAC = 1.1; // ·xhPx — compress an over-long entry sweep down to this length; the contextual kern then fine-tunes each pair
const TAIL_MIN_JOINERS = 4; // too few joiners to trust a median
const ROUND_BODY_ANCHOR = new Set('oce'); // round letters whose small bowl floats in a sweep-inflated advance
const BODY_ANCHOR_MIN_TAIL = 0.5; // ·xhPx — body-anchor a round letter only when its entry tail is this long (a tight hand keeps the sweep anchor)

/** Connect pre-pass for a long-sweep hand. A flashy script draws entry connectors
 *  reaching 2-3 x-heights left of the body; anchorAdvance anchors on the leftmost
 *  ink (to protect a structural lead-in), so the whole sweep folds into the advance
 *  and the letter floats (the round-letter "o-float"). This compresses each
 *  over-long ENTRY tail horizontally toward the body so the letter places tight,
 *  leaving the body and the flashy EXIT swash untouched. GATED on the hand's median
 *  entry tail: a short-entry hand (a tidy copperplate measures ~0.24xh, and its long
 *  strokes are exit swashes that already ride the seam) is skipped whole, so only a
 *  genuinely long-entry hand is touched. Mutates paths via warpTailX only;
 *  char/cellW/cellH/baselineYInCell untouched. Caller gates to variation builds. */
export function compressConnectorTails(
  glyphs: Glyph[],
  profilesIn?: (ReturnType<typeof glyphColumnAreas>)[],
): { glyphs: Glyph[]; compressed: number; medianEntry: number } {
  const profiles = profilesIn ?? glyphs.map((g) => glyphColumnAreas(g));
  const fm = faceMetrics(glyphs, profiles);
  const xhPx = Math.max(1, fm.xhPx);
  type M = { i: number; bodyMin: number; entry: number };
  const meas: M[] = [];
  const entries: number[] = [];
  glyphs.forEach((g, i) => {
    const prof = profiles[i];
    if (!prof) return;
    const cls = joinClass(g.char);
    if (cls.kind !== 'join' || !cls.joinsLeft) return; // left-joiners only (caps connect right-only)
    const body = bodyBoundsFromColumns(prof.cols, BODY_CONNECT_OPTS, prof.spans);
    if (!body) return;
    let first = -1;
    for (let c = 0; c < prof.cols.length; c++)
      if (prof.cols[c] > 0) {
        first = c;
        break;
      }
    if (first < 0) return;
    const entry = (body.min - first) / xhPx;
    meas.push({ i, bodyMin: body.min, entry });
    entries.push(entry);
  });
  if (entries.length < TAIL_MIN_JOINERS) return { glyphs, compressed: 0, medianEntry: 0 };
  entries.sort((a, b) => a - b);
  const medianEntry = entries[Math.floor(entries.length / 2)];
  if (medianEntry <= TAIL_GATE_FRAC) return { glyphs, compressed: 0, medianEntry }; // short-entry hand, leave it whole

  const out = glyphs.map((g) => ({ ...g, paths: g.paths.slice() }));
  let compressed = 0;
  for (const m of meas) {
    if (m.entry <= TAIL_MAX_FRAC) continue;
    const scale = TAIL_MAX_FRAC / m.entry;
    out[m.i].paths = out[m.i].paths.map((d) => warpTailX(d, m.bodyMin, scale, 'left'));
    compressed++;
  }
  return { glyphs: out, compressed, medianEntry };
}

// Connector-height snap. A hand can draw its EXIT connectors riding high above its
// ENTRY connectors (an AI signature hand flicks every letter upward on the way out),
// so the high exit of one letter crosses the low entry of the next without merging —
// the visible dot at every seam — and the long high exit rides over the next letter.
// Pull each abnormally-high exit (and any high entry) down onto a shared low join line
// where the entries already sit, so each seam meets flush. Only the plain low-exit
// letters are lowered: o/v/w/b/d/s/u/r (HIGH_EXIT) and g/j/q/y/z (DESC_EXIT) exit high
// or via a descender by nature and keep their drawn stub. Gated on the hand's median
// low-exit-vs-entry mismatch: a copperplate whose exits already meet its entries
// (mismatch near zero) is skipped untouched, byte-for-byte.
const SNAP_MISMATCH_GATE = 0.2; // ·xh — median plain-letter exit must ride this far above median entry to snap
// ·xh — entry-height VARIANCE gate (ADR 0042's recorded discriminator, now live):
// a hand whose terminal heights SCATTER (sd above this) has exits crossing
// entries at mismatched heights — the seam-crossing welds the judges read as
// sealed cups, false in-bowls, and fi knots. Calibration (ADR 0042): FIRE
// handmade 0.171 / cc-5 0.167 / cc-7 0.16; SKIP flashy 0.073 / cc-2 0.07 /
// cc-3 0.053. On a variance-fired hand the snap works BOTH ways (lower high
// terminals, raise low ones a bounded step) so exit and entry COINCIDE and the
// strokes merge tangentially instead of crossing.
const SNAP_VAR_GATE = 0.12;
const SNAP_JOIN_LO = 0.08; // ·xh — clamp the join line to a low band, just above the baseline...
const SNAP_JOIN_HI = 0.3; // ...and never above mid-x-height
const SNAP_MAX = 0.5; // ·xh — cap one connector's downward move
const SNAP_RAISE_MAX = 0.25; // ·xh — cap an upward move tighter (a raised lead-in distorts faster than a lowered flick)
const SNAP_MIN_JOINERS = 4;

export function snapConnectorHeights(
  glyphs: Glyph[],
  profilesIn?: (ReturnType<typeof glyphColumnAreas>)[],
): { glyphs: Glyph[]; snapped: number; mismatch: number } {
  const profiles = profilesIn ?? glyphs.map((g) => glyphColumnAreas(g));
  const fm = faceMetrics(glyphs, profiles);
  const xhPx = Math.max(1, fm.xhPx);
  type M = {
    i: number;
    bodyMin: number;
    bodyMax: number;
    first: number;
    last: number;
    baseY: number;
    lY: number;
    rY: number;
    snapExit: boolean;
  };
  const meas: M[] = [];
  const entryFracs: number[] = [];
  const lowExitFracs: number[] = [];
  glyphs.forEach((g, i) => {
    const prof = profiles[i];
    if (!prof) return;
    const cls = joinClass(g.char);
    if (cls.kind !== 'join' || !cls.joinsLeft || !cls.joinsRight) return;
    const body = bodyBoundsFromColumns(prof.cols, BODY_CONNECT_OPTS, prof.spans);
    if (!body) return;
    let first = -1,
      last = -1;
    for (let c = 0; c < prof.cols.length; c++)
      if (prof.cols[c] > 0) {
        if (first < 0) first = c;
        last = c;
      }
    if (first < 0) return;
    const baseY = g.baselineYInCell;
    const botY = Math.min(g.cellH - 1, Math.max(0, Math.round(baseY - xhPx * CONNECT_BAND_LO)));
    const topY = Math.min(g.cellH - 1, Math.max(0, Math.round(baseY - xhPx * CONNECT_BAND_HI)));
    let left = Infinity,
      right = -Infinity,
      lY = -1,
      rY = -1;
    for (let y = topY; y <= botY; y++) {
      if (!isFinite(prof.rowLeft[y]) || !isFinite(prof.rowRight[y])) continue;
      if (prof.rowLeft[y] < left) {
        left = prof.rowLeft[y];
        lY = y;
      }
      if (prof.rowRight[y] > right) {
        right = prof.rowRight[y];
        rY = y;
      }
    }
    if (lY < 0 || rY < 0) return;
    // Exit-snap class is decided AFTER the gates (a scattered hand overrides
    // the HIGH_EXIT exemption); record the class here.
    const snapExit = !cls.highExit && !DESC_EXIT.has(g.char);
    meas.push({ i, bodyMin: body.min, bodyMax: body.max, first, last, baseY, lY, rY, snapExit });
    entryFracs.push((baseY - lY) / xhPx);
    if (snapExit) lowExitFracs.push((baseY - rY) / xhPx);
  });
  if (meas.length < SNAP_MIN_JOINERS || lowExitFracs.length < 2) return { glyphs, snapped: 0, mismatch: 0 };
  const med = (a: number[]) => {
    const s = a.slice().sort((x, y) => x - y);
    return s[Math.floor(s.length / 2)];
  };
  const medEntry = med(entryFracs);
  const mismatch = med(lowExitFracs) - medEntry;
  // Scattered-terminal gate (ADR 0042): entry heights that vary widely cross
  // the neighbours' exits at the seams even when the MEDIANS agree.
  const meanEntry = entryFracs.reduce((a, x) => a + x, 0) / entryFracs.length;
  const heightSd = Math.sqrt(entryFracs.reduce((a, x) => a + (x - meanEntry) * (x - meanEntry), 0) / entryFracs.length);
  const scattered = heightSd > SNAP_VAR_GATE;
  if (mismatch <= SNAP_MISMATCH_GATE && !scattered) return { glyphs, snapped: 0, mismatch }; // terminals already meet (copperplate)
  const joinFrac = Math.min(SNAP_JOIN_HI, Math.max(SNAP_JOIN_LO, medEntry));
  const cap = SNAP_MAX * xhPx;
  const raiseCap = SNAP_RAISE_MAX * xhPx;
  const out = glyphs.map((g) => ({ ...g, paths: g.paths.slice() }));
  let snapped = 0;
  for (const m of meas) {
    const joinY = m.baseY - joinFrac * xhPx;
    let did = false;
    // move a mismatched exit onto the join line: lowering is the shipped move
    // (the signature flick); raising is bounded and only on a scattered hand,
    // so exit and entry coincide and merge instead of crossing.
    // On a SCATTERED hand the HIGH_EXIT exemption lifts (kept for DESC_EXIT):
    // its high flicks are noise, and an exempted d exits high and short while
    // the next e enters low — the strokes pass at different heights without
    // meeting (the floating e). A mismatch-fired hand (the signature, whose
    // flick is the design) keeps the exemption.
    const doExit = m.snapExit || (scattered && !DESC_EXIT.has(glyphs[m.i].char));
    if (doExit && m.last > m.bodyMax) {
      const raw = joinY - m.rY;
      const dy = raw >= 0 ? Math.min(cap, raw) : scattered ? Math.max(-raiseCap, raw) : 0;
      if (Math.abs(dy) >= 1) {
        out[m.i].paths = out[m.i].paths.map((d) => warpTailY(d, m.bodyMax, m.last, dy, 'right'));
        did = true;
      }
    }
    // and the entry onto the same line so the previous letter's exit meets it
    if (m.first < m.bodyMin) {
      const raw = joinY - m.lY;
      const dy = raw >= 0 ? Math.min(cap, raw) : scattered ? Math.max(-raiseCap, raw) : 0;
      if (Math.abs(dy) >= 1) {
        out[m.i].paths = out[m.i].paths.map((d) => warpTailY(d, m.bodyMin, m.first, dy, 'left'));
        did = true;
      }
    }
    if (did) snapped++;
  }
  return { glyphs: out, snapped, mismatch };
}

// Contextual seam alternates (ADR 0048). A knot forms where a HIGH exit stroke
// crosses the next letter's LOW entry hook at an angle: the two strokes pool
// ink into a small loop at the seam (fo, on, ve on the smooth-script hand).
// The snap cannot fix these: its scan stops at the connection band's 0.6·xh
// ceiling so a stub riding at 0.8·xh is never measured, and lowering the BASE
// glyph's exit is the reverted stub-snap that flattened the copperplate swash
// (ADR 0038 exempts HIGH_EXIT by design). So the base glyph keeps its drawn
// flick, and a COPY (.jn01, appended unicode-less exactly like a .cvNN
// variant) carries a RECONSTRUCTED exit (ADR 0049: the drawn tail collapsed
// onto the body-edge clip line, one stroke drawn from measured parameters to
// the standard join point — both outline warps failed the judge panel); a
// GSUB calt lookahead rule substitutes it only when a low-entry letter
// follows. Word-final and before-high-entry positions keep the drawn exit.
// ·xh above the join line — an exit tip this high crosses a low entry. Live
// calibration on the smooth-script hand: the gentle crossings the eye still
// reads as knots (o .21, b .18, w .21, v .245 over the line) sit under the
// first-cut 0.28; the clean class (a/e/h/u/k at ~0) sits far below 0.15.
const SEAM_EXIT_GATE = 0.15;
const SEAM_ENTRY_TOL = 0.15; // ·xh — a follower's entry tip within this of the line reads low
// Exit-tip scan ceiling sits just above the x-height: the o/s/v exit stubs
// live at 0.6-1.0·xh, while an ascender loop's right side (l, d) and a cap
// swash read as huge fake "tails" at any higher ceiling — the first live
// calibration flagged A/D/O/S/T and l/d at the 1.3 ceiling while missing the
// real knots. Above-the-ceiling ink is structure, not a connector.
const SEAM_ZONE_HI = 1.05;
// Structure check band: right-of-body ink WELL above the exit ceiling is an
// ascender loop or a swash (the l false positive), never a connector — a real
// exit stub ends inside the zone. The band starts above optical-overshoot
// territory: a pointed letter's stroke top (v, w) pokes to ~1.1·xh and must
// not read as structure.
const SEAM_LOOP_CHECK_LO = 1.15; // ·xh
const SEAM_LOOP_CHECK_HI = 1.4; // ·xh
// Stage E: no descent cap. The warp needed one (lowering drawn ink 0.6·xh
// read as a wire cliff with a thorn cusp — the panel verdict on the s/x
// class), but a SYNTHESIZED stroke is drawn down the whole descent at the
// tail's measured width, so steepness is geometry, not shearing.
const SEAM_CROSSBAR = new Set(['f', 't']); // crossbars overhang high by design; never offenders
// Director-park class (Stephen's Stage F gate, 2026-07-03; ADR 0052): the v
// exit descends from a drawn eyelet loop, and its synthesized replacement
// reads heavier than the hand at the ve crossing — while the assembled
// sensor scores that seam BETTER (crossings −6: the metric reads the merged
// junction as improvement), so no measured gate can implement the call.
// v keeps its drawn exit everywhere; costs the single-digit crossing wins
// on cc-3/cc-4/cc-6 (never eye-reviewed), accepted at the gate. The entry
// side (.jn02) is unaffected. One line reverts it.
const SEAM_DIRECTOR_PARK = new Set(['v']);
const SEAM_ALT_SUFFIX = '.jn01';
const SEAM_ENTRY_SUFFIX = '.jn02'; // entry lead-in hook collapsed (backtrack calt)
// ·xh — the entry collapse reaches this far PAST the body edge: a flick's
// root straddles the clip line, and clipping only left of it left a needle
// flank of the n's flick standing (the entry-side verifier's catch)
const SEAM_HOOK_PAD = 0.03;
// max synthesized-descent slope (dy per dx). Measured on the smooth hand:
// the verified-clean class dives at 0.88-1.49 (o/w/b/r/v); its s (a short
// high stub) would need 2.66 and rendered as a weld into the o and a dangle
// before the n; its x sits at 2.08, with the s, not the healthy class. The
// gate rides just above the highest verified-clean dive.
const SEAM_DIVE_MAX = 1.75;
const SEAM_BOTH_SUFFIX = '.jn03'; // exit reconstructed AND entry collapsed
// Lowercase joiners only: a cap's right side swashes by design (the corpus
// exempts script caps from the overhang metric for the same reason), and the
// field knots are all lowercase seams.
const SEAM_LOWERCASE = /^[a-z]$/;

// The seam-tail collapse (ADR 0049 Stage C): a point past the body-edge clip
// line whose y sits in the join band moves ONTO the line (x' = min(x, clipX),
// y untouched) — the drawn tail degenerates to a zero-area sliver hidden
// under the synthesized stroke's ink. Ink outside the band never moves — an
// ascender loop leaning right of a narrow body (the b) must not shear (the
// un-banded warp first cut drifted b.jn01's ascender by 8 units). Two passes
// so the x decision can see its own y. side 'left' collapses an ENTRY-side
// protrusion (x < clipX) instead — the high lead-in hook (director's catch:
// this hand starts its arch letters at the top, and the hook floats un-joined
// over every seam).
function collapseSeamTail(d: string, clipX: number, yLo: number, yHi: number, side: 'left' | 'right' = 'right', pad = 0): string {
  const NUM_OR_LETTER = /[-+]?\d*\.?\d+(?:e[-+]?\d+)?|[A-Za-z]/g;
  const xs: number[] = [];
  const ys: number[] = [];
  let isX = true;
  d.replace(NUM_OR_LETTER, (tok) => {
    if (/[A-Za-z]/.test(tok)) {
      isX = true;
      return tok;
    }
    if (isX) {
      xs.push(parseFloat(tok));
      isX = false;
    } else {
      ys.push(parseFloat(tok));
      isX = true;
    }
    return tok;
  });
  const fmt = (n: number) => String(Math.round(n * 1000) / 1000);
  let i = 0;
  isX = true;
  return d.replace(NUM_OR_LETTER, (tok) => {
    if (/[A-Za-z]/.test(tok)) {
      isX = true;
      return tok;
    }
    if (isX) {
      isX = false;
      const y = ys[i];
      // pad: a hook's root straddles the clip line, so points a hair past it
      // still collapse (the live n left a needle flank of its flick standing)
      const past = side === 'right' ? xs[i] > clipX - pad : xs[i] < clipX + pad;
      return y !== undefined && past && y >= yLo && y <= yHi ? fmt(clipX) : tok;
    }
    isX = true;
    i++;
    return tok;
  });
}

// Orientation sign of a path's first subpath (shoelace over the coordinate
// pairs; curve control points approximate fine — Potrace contours are
// strongly signed). The synthesized connector must match the base outline's
// winding or the cap's overlap with body ink cancels under nonzero fill.
function pathAreaSign(d: string): number {
  const m0 = d.indexOf('M');
  const m1 = m0 < 0 ? -1 : d.indexOf('M', m0 + 1);
  const first = m0 < 0 ? d : d.slice(m0, m1 < 0 ? undefined : m1);
  const nums = first.match(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?/g);
  if (!nums || nums.length < 6) return 0;
  let a = 0;
  const n = nums.length - (nums.length % 2);
  for (let i = 0; i < n; i += 2) {
    const x0 = parseFloat(nums[i]);
    const y0 = parseFloat(nums[i + 1]);
    const x1 = parseFloat(nums[(i + 2) % n]);
    const y1 = parseFloat(nums[(i + 3) % n]);
    a += x0 * y1 - x1 * y0;
  }
  return Math.sign(a);
}

// --- The assembled seam feedback pass (ADR 0040's parked pass) --------------
// Built after the Stage F director gate: the reconstruction fired alternates
// on seams where it loses to the drawn hand (the signature o, cc-3's c) and
// no build-time scalar separates them from the winners (depth, dive floor and
// ceiling all refuted by measurement, 2026-07-03 diag — same face, same dive,
// opposite outcomes). The defect only exists ASSEMBLED, so the maker senses
// every fired exit seam alternate-vs-plain at identical positions and a
// losing offender parks itself back to the drawn exit.

/** One assembled seam zone, the corpus sensor's read (gap / cross / pool). */
export type SeamZoneRead = { cols: number; gapCols: number; crossCols: number; maxRuns: number; poolRatio: number };

// Verdict tolerances, calibrated on the banked Stage E sensor table (the
// test/fixtures/seam-sensor JSONs): the smallest director-confirmed WORSE
// crossing delta is +5 (signature o|o), the largest healthy jitter on a
// keep-side seam is ±2; pooling separates at +2.2 (handmade o|w) vs ±1
// healthy. Gap is absolute: an alternate must never introduce daylight.
const SEAM_FEEDBACK_CROSS_TOL = 2;
const SEAM_FEEDBACK_POOL_TOL = 1;

/** Per-seam drop verdict: gap regression is always worse; crossings (the knot
 *  metric, the defect class the milestone exists to remove) decide next;
 *  pooling breaks crossing ties. */
export function seamVerdict(alt: SeamZoneRead, plain: SeamZoneRead): 'worse' | 'better' | 'tie' {
  if (alt.gapCols > plain.gapCols) return 'worse';
  const crossD = alt.crossCols - plain.crossCols;
  if (crossD > SEAM_FEEDBACK_CROSS_TOL) return 'worse';
  if (crossD < -SEAM_FEEDBACK_CROSS_TOL) return 'better';
  const poolD = alt.poolRatio - plain.poolRatio;
  if (poolD > SEAM_FEEDBACK_POOL_TOL) return 'worse';
  if (poolD < -SEAM_FEEDBACK_POOL_TOL) return 'better';
  return 'tie';
}

// The seams whose crossing/pool verdicts VOTE: the corpus sensor's own pair
// set (JOIN_PAIRS + the triple-derived pairs in e2e-corpus/corpus.spec.ts),
// i.e. common English bigrams — what a reader actually sees. Exhaustive
// offender-by-rights sensing DILUTED the decision (validation catch: the
// signature o's five banked worse-seams were outvoted by 21 rare pairs the
// corpus never validated, ox/ob/oa), so rare pairs carry no crossing vote.
// Gap regressions are different: daylight is never legitimate, so the gap
// veto below reads EVERY sensed seam.
const SEAM_CLASSIC_BIGRAMS = new Set([
  'an', 'ne', 'en', 'nn', 'mi', 'in', 're', 'er', 'ou', 'un', 'th', 'he', 'ic', 'ck', 'ow', 'wn', 'el', 'll', 'or',
  'ab', 'cd', 'de', 'ef', 'ro', 'br', 'fr', 'lo', 'oo', 'ee',
  'aw', 'wa', 'na', 'am', 'ma', 'ar', 'ra', 'av', 'va', 'on', 'no', 'wo',
]);
// gap veto: drop when this fraction of an offender's base-follower seams
// introduce daylight (cc-3's p gaps on every one of its 24; the healthy
// jitter cases sit at 1-3 of 26)
const SEAM_GAP_VETO_FRAC = 1 / 3;

/** Decide which exit offenders park, from assembled seam reads. A seam is
 *  attributed to the LEFT glyph's exit only when the left carries the
 *  reconstruction (.jn01, or .jn03 whose exit half is the same synthesis);
 *  a plain-left or .jn02-left seam carries no exit information. The same
 *  pair sensed twice (probe texts, or base + collapsed follower forms)
 *  votes once. Two ways to drop:
 *  1. GAP VETO — daylight introduced on >= a third of the offender's
 *     base-follower seams (a collapsed .jn02 follower removes its own hook
 *     ink, so its gaps are not the left glyph's to answer for).
 *  2. CLASSIC VOTE — worse beats better on the common-bigram pairs (the
 *     banked calibration set); rare pairs don't vote.
 *  The park state is always the drawn hand. */
export function decideSeamDrops(seams: Array<{ seam: string; alt: SeamZoneRead; plain: SeamZoneRead }>): string[] {
  const votes = new Map<string, { worse: number; better: number; gapWorse: number; baseSeams: number }>();
  const seen = new Set<string>();
  for (const s of seams) {
    const [left = '', right = ''] = s.seam.split('|');
    const m = left.match(/^(.+)\.jn0([13])$/);
    if (!m) continue;
    const char = m[1];
    const follower = right.replace(/\.jn0\d$/, '');
    const key = `${char}|${follower}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const tally = votes.get(char) ?? { worse: 0, better: 0, gapWorse: 0, baseSeams: 0 };
    votes.set(char, tally);
    const collapsedFollower = /\.jn0[23]$/.test(right);
    if (!collapsedFollower) {
      tally.baseSeams++;
      if (s.alt.gapCols > s.plain.gapCols) tally.gapWorse++;
    }
    if (!SEAM_CLASSIC_BIGRAMS.has(char + follower)) continue;
    const v = seamVerdict(s.alt, s.plain);
    if (v === 'tie') continue;
    tally[v === 'worse' ? 'worse' : 'better']++;
  }
  return Array.from(votes.entries())
    .filter(([, t]) => (t.baseSeams > 0 && t.gapWorse / t.baseSeams >= SEAM_GAP_VETO_FRAC) || t.worse > t.better)
    .map(([c]) => c)
    .sort();
}

// The corpus sensor, ported to build time: parse the PROBE build's OTF (the
// engine's opentype.js is already on the page) and raster every fired exit
// seam alternate-vs-plain at the font's OWN metrics — advance plus the GPOS
// connect kern, the positions a reader gets. The first cut sensed cell paths
// at kernless fit advances instead and FAILED validation: the connect model
// corrects per-pair spacing through the kern, so the signature ow verdict
// flipped sign and cc-4 grew phantom gap columns. 100px x-height forensic
// raster, band -0.1..1.1 x-height, per-column ink runs of 2px+. Browser-only
// (canvas); production builds never reach it — the pass rides the seam hook.
function senseBuiltSeams(
  otf: Uint8Array,
  offenders: string[],
  rights: string[],
): Array<{ seam: string; seamW: number; alt: SeamZoneRead; plain: SeamZoneRead }> {
  if (!offenders.length || !rights.length) return [];
  const ot = w().opentype;
  if (!ot?.parse) return [];
  let font: any;
  try {
    font = ot.parse(otf.buffer.slice(otf.byteOffset, otf.byteOffset + otf.byteLength));
  } catch {
    return [];
  }
  const upm = font.unitsPerEm || 1000;
  const byName = new Map<string, any>();
  for (let i = 0; i < font.numGlyphs; i++) {
    const g = font.glyphs.get(i);
    if (g?.name && !byName.has(g.name)) byName.set(g.name, g);
  }
  const xg = font.charToGlyph('x');
  const xb = xg && xg.getBoundingBox ? xg.getBoundingBox() : null;
  const xh = xb && xb.y2 > 0 ? xb.y2 : upm * 0.5;
  const S = 100 / xh; // the corpus sensor's 100px x-height forensic raster
  const Y_TOP = 1.4 * xh; // canvas ceiling above baseline (font units, y up)
  const Y_BOT = -0.5 * xh;
  const H = Math.ceil((Y_TOP - Y_BOT) * S);
  // measured band rows: the connect/seam zone, -0.1..1.1 x-height
  const row0 = Math.max(0, Math.round((Y_TOP - 1.1 * xh) * S));
  const row1 = Math.min(H - 1, Math.round((Y_TOP - -0.1 * xh) * S));
  const mkCanvas = (cw: number, ch: number): OffscreenCanvas | HTMLCanvasElement => {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(cw, ch);
    const c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    return c;
  };
  const draw = (ctx: CanvasRenderingContext2D, g: any, dxUnits: number) => {
    if (!g?.path?.commands?.length) return;
    const tx = (x: number) => (x + dxUnits) * S;
    const ty = (y: number) => (Y_TOP - y) * S;
    ctx.fillStyle = '#000';
    ctx.beginPath();
    for (const c of g.path.commands) {
      if (c.type === 'M') ctx.moveTo(tx(c.x), ty(c.y));
      else if (c.type === 'L') ctx.lineTo(tx(c.x), ty(c.y));
      else if (c.type === 'C') ctx.bezierCurveTo(tx(c.x1), ty(c.y1), tx(c.x2), ty(c.y2), tx(c.x), ty(c.y));
      else if (c.type === 'Q') ctx.quadraticCurveTo(tx(c.x1), ty(c.y1), tx(c.x), ty(c.y));
      else if (c.type === 'Z') ctx.closePath();
    }
    ctx.fill('nonzero');
  };
  const alpha = (img: Uint8ClampedArray, W: number, x: number, y: number) => img[(y * W + x) * 4 + 3];
  // dense-body edges in font units (ink spanning most of the x-height; thin
  // connectors don't) — the corpus sensor's tall-column read
  const bodyCache = new Map<string, { bl: number; br: number } | null>();
  const bodyEdges = (g: any, key: string) => {
    if (bodyCache.has(key)) return bodyCache.get(key)!;
    if (!g?.path?.commands?.length) {
      bodyCache.set(key, null);
      return null;
    }
    const bb = g.getBoundingBox();
    const pad = 4;
    const W = Math.max(2, Math.ceil((bb.x2 - bb.x1) * S) + pad * 2);
    const cv = mkCanvas(W, H);
    const ctx = cv.getContext('2d') as CanvasRenderingContext2D;
    draw(ctx, g, -bb.x1 + pad / S);
    const img = ctx.getImageData(0, 0, W, H).data;
    const th = 0.45 * xh * S;
    let bl = -1;
    let br = -1;
    for (let x = 0; x < W; x++) {
      let cnt = 0;
      for (let y = 0; y < H; y++) if (alpha(img, W, x, y) > 128) cnt++;
      if (cnt > th) {
        if (bl < 0) bl = x;
        br = x;
      }
    }
    const out = bl < 0 ? null : { bl: (bl - pad) / S + bb.x1, br: (br - pad) / S + bb.x1 };
    bodyCache.set(key, out);
    return out;
  };
  const readZone = (img: Uint8ClampedArray, W: number, px0: number, px1: number): SeamZoneRead => {
    let gapCols = 0;
    let crossCols = 0;
    let maxRuns = 0;
    const inks: number[] = [];
    for (let x = px0; x <= px1; x++) {
      let runs = 0;
      let runLen = 0;
      let ink = 0;
      for (let y = row0; y <= row1; y++) {
        if (alpha(img, W, x, y) > 128) {
          runLen++;
          ink++;
        } else {
          if (runLen >= 2) runs++;
          runLen = 0;
        }
      }
      if (runLen >= 2) runs++;
      if (runs === 0) gapCols++;
      else inks.push(ink);
      if (runs >= 2) crossCols++;
      if (runs > maxRuns) maxRuns = runs;
    }
    inks.sort((a, b) => a - b);
    const inkMed = inks.length ? inks[Math.floor(inks.length / 2)] : 0;
    const inkMax = inks.length ? inks[inks.length - 1] : 0;
    return {
      cols: px1 - px0 + 1,
      gapCols,
      crossCols,
      maxRuns,
      poolRatio: inkMed > 0 ? Math.round((inkMax / inkMed) * 100) / 100 : 0,
    };
  };
  const kern = (l: any, r: any) => {
    try {
      return font.getKerningValue(l, r) || 0;
    } catch {
      return 0;
    }
  };
  const out: Array<{ seam: string; seamW: number; alt: SeamZoneRead; plain: SeamZoneRead }> = [];
  const margin = xh; // left margin in units (room for negative bearings)
  for (const char of offenders) {
    const baseL = font.charToGlyph(char);
    const altL = byName.get(char + SEAM_ALT_SUFFIX);
    if (!baseL?.path?.commands?.length || !altL) continue;
    for (const r of rights) {
      const baseR = font.charToGlyph(r);
      if (!baseR?.path?.commands?.length) continue;
      // mid-word the follower renders with its entry collapsed when it has
      // one — sense the seam the reader actually gets
      const altR = byName.get(r + SEAM_ENTRY_SUFFIX) ?? baseR;
      // metric transparency + kern fanout: the alternate render sits at the
      // base pair's advance and kern — identical positions by construction
      const adv = (baseL.advanceWidth ?? 0) + kern(baseL, baseR);
      const pair = (L: any, R: any, keyL: string, keyR: string): SeamZoneRead | null => {
        const bL = bodyEdges(L, keyL);
        const bR = bodyEdges(R, keyR);
        if (!bL || !bR) return null;
        const W = Math.max(2, Math.ceil((adv + (R.advanceWidth ?? 0) + 2 * margin) * S));
        const cv = mkCanvas(W, H);
        const ctx = cv.getContext('2d') as CanvasRenderingContext2D;
        draw(ctx, L, margin);
        draw(ctx, R, margin + adv);
        const img = ctx.getImageData(0, 0, W, H).data;
        // the seam window comes from each render's own glyphs (an entry
        // collapse can nudge a thin protrusion, never the dense body)
        const px0 = Math.floor((bL.br + margin) * S) + 1;
        const px1 = Math.ceil((adv + bR.bl + margin) * S) - 1;
        if (px1 - px0 + 1 < 2) return { cols: 0, gapCols: 0, crossCols: 0, maxRuns: 0, poolRatio: 0 };
        return readZone(img, W, Math.max(0, px0), Math.min(W - 1, px1));
      };
      const alt = pair(altL, altR, char + SEAM_ALT_SUFFIX, altR === baseR ? r : r + SEAM_ENTRY_SUFFIX);
      const plain = pair(baseL, baseR, char, r);
      if (!alt || !plain) continue;
      const bL = bodyEdges(baseL, char)!;
      const bR = bodyEdges(baseR, r)!;
      // the follower's rendered form rides in the seam name: a collapsed
      // .jn02 follower removes its own hook ink, and the drop rule must not
      // blame its gaps on the left glyph
      out.push({
        seam: `${char}${SEAM_ALT_SUFFIX}|${r}${altR !== baseR ? SEAM_ENTRY_SUFFIX : ''}`,
        seamW: Math.round(adv + bR.bl - bL.br),
        alt,
        plain,
      });
    }
  }
  return out;
}

// Reverse a closed M/L polyline path (the synthesized connector's own format).
function reverseClosedPath(d: string): string {
  const nums = d.match(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?/g)!;
  const pts: string[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push(`${nums[i]} ${nums[i + 1]}`);
  pts.reverse();
  return `M ${pts[0]}${pts
    .slice(1)
    .map((p) => ` L ${p}`)
    .join('')} Z`;
}

export function makeSeamAlternates(
  glyphs: Glyph[],
  profilesIn?: (ReturnType<typeof glyphColumnAreas>)[],
  /** Assembled-feedback drops (second pass): exit offenders whose sensed
   *  seams measured worse than plain park here — no .jn01/.jn03, out of the
   *  backtrack lefts (like a dive park), .jn02 untouched. */
  dropExits?: ReadonlySet<string>,
): {
  alternates: Glyph[];
  rights: string[];
  offenders: Array<{ char: string; exitFrac: number; width: number; run: number; widthProfile: number[] }>;
  joinFrac: number;
  /** the face x-height in cell px — the assembled-feedback sensor's scale */
  xhPx: number;
  terminals: Array<{ char: string; entryFrac: number | null; exitFrac: number | null }>;
  join: { tipOffsetX: number; tipFrac: number; tangent: { dx: number; dy: number } } | null;
  skipped: string[];
  /** required synthesized-descent slope per exit candidate (dive-gate diagnostics) */
  dives: Array<{ char: string; dive: number }>;
  /** entry-side offenders: letters whose drawn lead-in hook rides high, left
   *  of the body, above the join line (the director's w) */
  entryOffenders: Array<{ char: string; hookFrac: number; reach: number }>;
  /** the backtrack class for the entry-side calt rule: letters whose exit
   *  joins into a follower */
  lefts: string[];
} {
  const profiles = profilesIn ?? glyphs.map((g) => glyphColumnAreas(g));
  const fm = faceMetrics(glyphs, profiles);
  const xhPx = Math.max(1, fm.xhPx);
  type M = { i: number; char: string; joinsLeft: boolean; joinsRight: boolean; bodyMin: number; bodyMax: number; last: number; loopAbove: boolean; entryFrac: number | null; exitFrac: number | null; exitTipY: number; hookY: number; hookReach: number; loopLeft: boolean };
  const meas: M[] = [];
  // Stage A entry-terminal strokes, reduced to the STANDARD JOIN (ADR 0049
  // Stage C): the synthesized connector terminates at the median entry tip
  // position (its x-offset from the glyph origin — the leftmost ink, where
  // connect placement anchors the advance) and approaches along the median
  // entry-tip tangent. The join HEIGHT stays the banked rowLeft-based
  // joinFrac below, so the offender gate and the landing line agree.
  const entryStrokes: Array<{ reach: number; tipFrac: number; tangent: { dx: number; dy: number } }> = [];
  glyphs.forEach((g, i) => {
    const prof = profiles[i];
    if (!prof) return;
    const cls = joinClass(g.char);
    if (cls.kind !== 'join') return;
    const body = bodyBoundsFromColumns(prof.cols, BODY_CONNECT_OPTS, prof.spans);
    if (!body) return;
    let last = -1;
    for (let c = prof.cols.length - 1; c >= 0; c--)
      if (prof.cols[c] > 0) {
        last = c;
        break;
      }
    if (last < 0) return;
    const baseY = g.baselineYInCell;
    const topY = Math.max(0, Math.round(baseY - SEAM_ZONE_HI * xhPx));
    const botY = Math.min(g.cellH - 1, Math.round(baseY - CONNECT_BAND_LO * xhPx));
    // Entry hooks live in the low CONNECT band by definition; scanning higher
    // let an arch shoulder (m, n) occlude the low tick and read the entry at
    // shoulder height, dropping real followers from the lookahead set.
    const entryTopY = Math.max(0, Math.round(baseY - CONNECT_BAND_HI * xhPx));
    // tail tips, measured only on ink OUTSIDE the dense body: the y of the
    // furthest reach is the terminal's height. A bare stem topping the zone
    // has no tail and never registers.
    let entryReach = Infinity,
      entryY = -1,
      exitReach = -Infinity,
      exitY = -1;
    for (let y = topY; y <= botY; y++) {
      const l = prof.rowLeft[y];
      const r = prof.rowRight[y];
      if (y >= entryTopY && isFinite(l) && l < body.min - 1 && l < entryReach) {
        entryReach = l;
        entryY = y;
      }
      if (isFinite(r) && r > body.max + 1 && r > exitReach) {
        exitReach = r;
        exitY = y;
      }
    }
    // structure check: right-of-body ink continuing well above the exit ceiling
    let loopAbove = false;
    const loopTopY = Math.max(0, Math.round(baseY - SEAM_LOOP_CHECK_HI * xhPx));
    const loopBotY = Math.min(g.cellH - 1, Math.round(baseY - SEAM_LOOP_CHECK_LO * xhPx));
    for (let y = loopTopY; y <= loopBotY; y++) {
      const r = prof.rowRight[y];
      if (isFinite(r) && r > body.max + 1) {
        loopAbove = true;
        break;
      }
    }
    // Entry-side hook (the director's w): the drawn lead-in riding HIGH, left
    // of the body, above the connect band — the low-band entry scan reads
    // null there, so the hook floats un-joined over every seam. Measured in
    // the band between the connect ceiling and the exit-zone ceiling; the
    // structure guard mirrors the exit side (an ascender leaning LEFT of a
    // narrow body is letterform, never a hook).
    let hookY = -1;
    let hookReach = Infinity;
    const hookTopY = Math.max(0, Math.round(baseY - SEAM_ZONE_HI * xhPx));
    const hookBotY = Math.min(g.cellH - 1, Math.round(baseY - CONNECT_BAND_HI * xhPx));
    for (let y = hookTopY; y <= hookBotY; y++) {
      const l = prof.rowLeft[y];
      if (isFinite(l) && l < body.min - 1 && l < hookReach) {
        hookReach = l;
        hookY = y;
      }
    }
    let loopLeft = false;
    for (let y = loopTopY; y <= loopBotY; y++) {
      const l = prof.rowLeft[y];
      if (isFinite(l) && l < body.min - 1) {
        loopLeft = true;
        break;
      }
    }
    // entry-terminal stroke (Stage A model) for the standard-join median: the
    // tip's offset from the leftmost ink (where placement anchors the origin)
    // and the tangent AT THE TIP — the direction the connector must arrive
    // along. Band-filtered so an ascender leaning left of a narrow body (a
    // full-column cross-section reads mid-air there) never pollutes the median.
    if (cls.joinsLeft) {
      const es = traceTerminalStroke(prof, body, baseY, xhPx, 'left');
      if (es) {
        const tf = (baseY - es.tip.y) / xhPx;
        if (tf > -0.2 && tf < 0.8) {
          let firstInk = -1;
          for (let c = 0; c < prof.cols.length; c++)
            if (prof.cols[c] > 0) {
              firstInk = c;
              break;
            }
          const k = Math.min(3, es.points.length - 1);
          const a = es.points[es.points.length - 1 - k];
          const t = es.points[es.points.length - 1];
          const dl = Math.max(1e-6, Math.hypot(a.x - t.x, a.y - t.y));
          entryStrokes.push({
            reach: es.tip.x - (firstInk < 0 ? es.tip.x : firstInk),
            tipFrac: tf,
            tangent: { dx: (a.x - t.x) / dl, dy: (a.y - t.y) / dl },
          });
        }
      }
    }
    meas.push({
      i,
      char: g.char,
      joinsLeft: cls.joinsLeft,
      joinsRight: cls.joinsRight,
      bodyMin: body.min,
      bodyMax: body.max,
      last,
      loopAbove,
      entryFrac: entryY >= 0 ? (baseY - entryY) / xhPx : null,
      exitFrac: exitY >= 0 ? (baseY - exitY) / xhPx : null,
      exitTipY: exitY,
      hookY,
      hookReach: hookY >= 0 ? body.min - hookReach : 0,
      loopLeft,
    });
  });

  const terminals = meas.map((m) => ({ char: m.char, entryFrac: m.entryFrac, exitFrac: m.exitFrac }));
  const entries = meas.filter((m) => m.joinsLeft && m.entryFrac !== null).map((m) => m.entryFrac as number);
  if (entries.length < TAIL_MIN_JOINERS)
    return { alternates: [], rights: [], offenders: [], joinFrac: 0, xhPx, terminals, join: null, skipped: [], dives: [], entryOffenders: [], lefts: [] };
  const sorted = entries.slice().sort((a, b) => a - b);
  // The hand's OWN entry line, unclamped: a copperplate-class hand joins at
  // mid-height (entries and exits both ~0.45·xh, already meeting) and clamping
  // to the snap's 0.3 ceiling read every one of its exits as high — 18 needless
  // alternates on cc-3, caught by the corpus. The snap's clamp protects ITS
  // warp target; measurement compares exits against where the entries really
  // are. Floor at the baseline band only.
  const joinFrac = Math.max(SNAP_JOIN_LO, sorted[Math.floor(sorted.length / 2)]);

  // Followers whose entry the lowered exit can land on: a low entry hook, or a
  // hook-less letter whose body edge carries ink across the join line anyway.
  const rights = Array.from(
    new Set(meas.filter((m) => m.joinsLeft && (m.entryFrac === null || m.entryFrac <= joinFrac + SEAM_ENTRY_TOL)).map((m) => m.char)),
  );

  // The standard join (ADR 0049): median entry tip x-offset, height, tangent.
  // Without enough traceable entry strokes there is nothing measured to draw
  // the connector FROM — bail whole (reconstruction is measured-parameter
  // only; the doctrine bans invented geometry).
  const stdJoin = standardJoinFromEntries(entryStrokes);
  if (!stdJoin)
    return { alternates: [], rights, offenders: [], joinFrac, xhPx, terminals, join: null, skipped: [], dives: [], entryOffenders: [], lefts: [] };

  const offenders: Array<{ char: string; exitFrac: number; width: number; run: number; widthProfile: number[] }> = [];
  const alternates: Glyph[] = [];
  const skipped: string[] = [];
  const dives: Array<{ char: string; dive: number }> = [];
  const exitAltPaths = new Map<string, string[]>();
  const gapPx = Math.round(CONNECT_GAP_PCT * xhPx);
  for (const m of meas) {
    if (!m.joinsRight || m.exitFrac === null || m.loopAbove) continue;
    if (!SEAM_LOWERCASE.test(m.char)) continue;
    if (SEAM_CROSSBAR.has(m.char) || DESC_EXIT.has(m.char)) continue;
    if (m.exitFrac - joinFrac <= SEAM_EXIT_GATE) continue;
    // director park (taste class) and assembled-feedback park: the exit
    // keeps its drawn form — same treatment as a dive park
    if (SEAM_DIRECTOR_PARK.has(m.char) || dropExits?.has(m.char)) {
      skipped.push(m.char);
      continue;
    }
    const g = glyphs[m.i];
    const joinY = g.baselineYInCell - joinFrac * xhPx;
    const dy = joinY - m.exitTipY;
    if (dy < 1) continue;
    // Reconstruct, don't warp (ADR 0049, both warp geometries failed the
    // panel): read the drawn exit tail as a stroke, DRAW one tangent-blended
    // connector from the body attachment to just past the standard join point
    // (body edge + connector gap + the median entry tip offset — where the
    // follower's entry tip sits at assembly, since placement anchors each
    // glyph's origin at its leftmost ink), then collapse the drawn tail onto
    // the body-edge clip line so the synthesized stroke owns the span. The
    // collapse is y-banded to the join zone so ascender ink leaning right of
    // a narrow body (the b loop) never moves. An offender whose tail cannot
    // be traced (or whose span degenerates) is skipped whole — never an
    // amputated letter without its bridge.
    const es = traceTerminalStroke(profiles[m.i]!, { min: m.bodyMin, max: m.bodyMax }, g.baselineYInCell, xhPx, 'right');
    // Width: the whole-tail median (measured on the smooth hand it tracks
    // the true stroke run; the root columns are bowl-union/pinch noise).
    // Reach: the pair kern is fitted to the BASE outline's long flick, so
    // the follower sits near where the drawn flick ENDED — the synthesized
    // stroke spans to the flick's own reach (m.last, the hand's measured
    // span) or the bare join model plus overlap, whichever is longer, and
    // its taper hides in the final quarter of that overlap instead of
    // running naked in the kern gap (the Stage D waist-before-the-stem).
    let synth: ReturnType<typeof synthesizeConnector> = null;
    if (es) {
      const joinX = m.bodyMax + gapPx + stdJoin.reach;
      // capped at the flick's own span: a tip pushed past it overshot the
      // c's entry and poked a spur through the stroke's far edge (the round-3
      // sev-3); the kern was fitted to m.last, so the follower's ink is there
      const targetX = Math.min(Math.max(joinX + 1.5 * es.width, m.last - 0.5 * es.width), Math.max(joinX + es.width, m.last + 0.5 * es.width));
      // DIVE gate (Stage E calibration): the smooth hand's s carries a short
      // HIGH stub whose reconstruction would plunge ~2.6 units down per unit
      // across — no pen dives like that, and the render welded into the o
      // and dangled before the n. The healthy class (o/v/w/b/x) dives at
      // <= ~1.0. A steeper seam keeps its drawn exit; the per-pair answer
      // for that class is the parked assembled pass (ADR 0040).
      const dive = (joinY - es.attach.y) / Math.max(1, targetX - es.attach.x);
      dives.push({ char: m.char, dive: Math.round(dive * 100) / 100 });
      if (dive > SEAM_DIVE_MAX) {
        skipped.push(m.char);
        continue;
      }
      const overlap = (targetX - joinX) / Math.max(0.3, Math.abs(stdJoin.tangent.dx));
      synth = synthesizeConnector(es.attach, es.tangent, { x: joinX, y: joinY }, stdJoin.tangent, es.width, overlap);
    }
    if (!es || !synth) {
      skipped.push(m.char);
      continue;
    }
    offenders.push({ char: m.char, exitFrac: m.exitFrac, width: es.width, run: m.last - m.bodyMax, widthProfile: es.widths.map((w) => Math.round(w * 10) / 10) });
    const yLo = g.baselineYInCell - SEAM_ZONE_HI * xhPx;
    const yHi = g.baselineYInCell + 0.2 * xhPx;
    // clip at the connector-weight attach point, NOT the dense-body edge:
    // ink between them is the letter's own terminal structure (the w's
    // descent limb) and must survive the collapse
    const collapsed = g.paths.map((d) => collapseSeamTail(d, es.attach.x - 1, yLo, yHi));
    const baseSign = pathAreaSign(g.paths[0] ?? '');
    const ringD = baseSign !== 0 && pathAreaSign(synth.d) !== baseSign ? reverseClosedPath(synth.d) : synth.d;
    const exitPaths = [...collapsed, ringD];
    exitAltPaths.set(m.char, exitPaths);
    alternates.push({
      ...g,
      variantSuffix: SEAM_ALT_SUFFIX,
      paths: exitPaths,
    });
  }

  // Entry side (the director's catch, the deferred half of the v1 scope): a
  // lowercase joiner whose lead-in hook rides above the join line gains a
  // .jn02 copy with the hook collapsed onto the body edge, substituted by a
  // BACKTRACK calt rule only after a joining exit — word-initially the drawn
  // lead-in survives, the mirror of the word-final drawn flick. A letter
  // carrying BOTH treatments also gains .jn03 (the exit-reconstructed paths
  // entry-collapsed) so the two calt passes compose mid-word.
  const entryOffenders: Array<{ char: string; hookFrac: number; reach: number }> = [];
  for (const m of meas) {
    if (!m.joinsLeft || m.hookY < 0 || m.loopLeft) continue;
    if (!SEAM_LOWERCASE.test(m.char) || SEAM_CROSSBAR.has(m.char)) continue;
    // a letter with a REAL low entry has no floating lead-in: its high-band
    // ink is the entry sweep's own continuation crossing the band floor, and
    // collapsing it would chop a live connector mid-flight (live catch: h/k/q
    // fired at exactly 0.6 with 30px reaches on the smooth hand)
    if (m.entryFrac !== null) continue;
    const g = glyphs[m.i];
    const hookFrac = (g.baselineYInCell - m.hookY) / xhPx;
    if (hookFrac - joinFrac <= SEAM_EXIT_GATE) continue;
    entryOffenders.push({ char: m.char, hookFrac, reach: m.hookReach });
    const yLo = g.baselineYInCell - SEAM_ZONE_HI * xhPx;
    const yHi = g.baselineYInCell - CONNECT_BAND_HI * xhPx;
    const collapseEntry = (d: string) => collapseSeamTail(d, m.bodyMin, yLo, yHi, 'left', SEAM_HOOK_PAD * xhPx);
    alternates.push({ ...g, variantSuffix: SEAM_ENTRY_SUFFIX, paths: g.paths.map(collapseEntry) });
    const exitPaths = exitAltPaths.get(m.char);
    if (exitPaths) alternates.push({ ...g, variantSuffix: SEAM_BOTH_SUFFIX, paths: exitPaths.map(collapseEntry) });
  }
  // The backtrack class: lowercase joiners whose exit actually MEETS the
  // join line — low by measurement, or reconstructed onto it. A cap never
  // connects (break-class advances), and a PARKED high exit (the dive-gated
  // s) still lands on the follower's drawn hook, so collapsing that hook
  // after it would leave the drawn sweep landing on nothing.
  const reconstructed = new Set(offenders.map((o) => o.char));
  const lefts = entryOffenders.length
    ? Array.from(
        new Set(
          meas
            .filter(
              (m) =>
                m.joinsRight &&
                SEAM_LOWERCASE.test(m.char) &&
                (m.exitFrac === null || m.exitFrac <= joinFrac + SEAM_ENTRY_TOL || reconstructed.has(m.char)),
            )
            .map((m) => m.char),
        ),
      )
    : [];

  return {
    alternates,
    rights,
    offenders,
    joinFrac,
    xhPx,
    terminals,
    join: { tipOffsetX: stdJoin.reach, tipFrac: stdJoin.tipFrac, tangent: stdJoin.tangent },
    skipped,
    dives,
    entryOffenders,
    lefts,
  };
}

/** Connected-cursive fit: place each glyph by its connection plugs so the exit
 *  of one letter meets the entry of the next, instead of trimming tails. A
 *  sibling of trimGlyphOverhangs (never a wrapper). Mutates paths via
 *  translatePathX and cellW only; char/italic/cellH/baselineYInCell untouched.
 *  See docs/superpowers/specs/2026-06-28-connected-cursive-design.md. */
export function connectGlyphs(
  glyphs: Glyph[],
  opts: { overlapPct?: number; minAdvPct?: number; seamless?: boolean } = {},
  profilesIn?: (ReturnType<typeof glyphColumnAreas>)[],
): {
  glyphs: Glyph[];
  joined: number;
  broke: number;
  breaks: Array<{ char: string; reason: string }>;
  entrySd: number;
  entryMed: number;
  entryNorm: boolean;
} {
  // profilesIn lets tests inject column rasters (jsdom has no canvas, so
  // glyphColumnAreas returns null there); production always computes them.
  const profiles = profilesIn ?? glyphs.map((g) => glyphColumnAreas(g));
  const fm = faceMetrics(glyphs, profiles);
  const xhPx = Math.max(1, fm.xhPx);
  const overlapPx = Math.round((opts.overlapPct ?? (opts.seamless ? OVERLAP_SEAMLESS : OVERLAP_PCT)) * xhPx);
  const minAdvPx = Math.max(1, Math.round((opts.minAdvPct ?? MIN_ADV_PCT) * xhPx));
  // Natural-variation builds carry the .cvNN palette glyphs. A varied face is
  // often a lighter, more upright hand whose thin connecting strokes ride high
  // and fade at text size, so the body gap is tightened for variation builds: the
  // dense bodies carry the join (solid ink) and the thin strokes ride over it,
  // instead of relying on the hairlines to bridge the wider default gap. Scoped
  // to variation so the corpus (non-variation) keeps its calibrated 0.16 gap.
  // .cv-scoped on purpose: a .jnNN seam alternate (ADR 0048) is a same-sheet
  // copy and must not flip a plain build onto the variation gap.
  const hasVariants = glyphs.some((g) => !!g.variantSuffix && g.variantSuffix.startsWith('.cv'));
  const connectGapPx = Math.round((hasVariants ? 0.05 : CONNECT_GAP_PCT) * xhPx);
  const leftPadPx = Math.max(LEFT_PAD_FLOOR, Math.round((0.1 / 100) * (fm.maxAscBBox / 0.8)));
  const maxPenPx = Math.max(3, Math.round((0.018 * fm.maxAscBBox) / 0.8));

  const ink = profiles.map((prof) => {
    if (!prof) return null;
    let first = -1,
      last = -1;
    for (let i = 0; i < prof.cols.length; i++)
      if (prof.cols[i] > 0) {
        if (first < 0) first = i;
        last = i;
      }
    return first < 0 ? null : { first, last };
  });

  // Per-glyph baseline, re-derived to the dense BODY bottom so every glyph shares
  // one baseline. detectBaselineInRow runs per row and drifts between the caps
  // rows and the lowercase rows (lowercase came out ~14px high, so caps floated
  // above lowercase). The body bottom — the lowest row at least BODY_BASE_FRAC of
  // the glyph's widest row — is the true sit line: it ignores the thin connector
  // dip below the baseline and the narrow descender stroke. Falls back to the
  // traced baseline when there is no profile (jsdom) or no dense row.
  const baseY = glyphs.map((g, i) => {
    const prof = profiles[i];
    if (!prof) return g.baselineYInCell;
    let maxW = 0;
    const w = new Array<number>(prof.rowLeft.length).fill(0);
    for (let y = 0; y < prof.rowLeft.length; y++) {
      if (isFinite(prof.rowLeft[y]) && isFinite(prof.rowRight[y])) {
        w[y] = prof.rowRight[y] - prof.rowLeft[y] + 1;
        if (w[y] > maxW) maxW = w[y];
      }
    }
    if (maxW <= 0) return g.baselineYInCell;
    const need = BODY_BASE_FRAC * maxW;
    let denseBottom = -1;
    for (let y = w.length - 1; y >= 0; y--)
      if (w[y] >= need) {
        denseBottom = y;
        break;
      }
    const traced = g.baselineYInCell;
    // Only override the traced baseline when the dense body bottom is a MODERATE
    // DOWNWARD correction (the per-row cap-float drift: lowercase came out ~14px
    // high, denseBottom sits just below it and pulls them down to sit). Two shapes
    // break the dense-bottom heuristic and must keep the traced line: a TOP-HEAVY
    // letter (r's wide arm rides high while its narrow stem reaches the true
    // baseline, so denseBottom lands ABOVE traced) and a DESCENDER (f g j y, whose
    // loop is wide enough to count as body, so denseBottom lands FAR below traced).
    if (denseBottom >= traced && denseBottom - traced <= BASE_DOWN_TOL * xhPx) return denseBottom;
    // UP correction (drawn-high): a NORMAL letter whose dense bottom IS its ink bottom
    // (nothing narrow reaches below it, unlike a top-heavy stem or a descender loop)
    // is lifted onto its body bottom so it sits on the line instead of floating above
    // it. This levels the residual baseline wobble of a hand drawn unevenly.
    let inkBottom = -1;
    for (let y = prof.rowLeft.length - 1; y >= 0; y--)
      if (isFinite(prof.rowLeft[y])) {
        inkBottom = y;
        break;
      }
    const normalSit = inkBottom >= 0 && inkBottom - denseBottom <= BASE_NORMAL_TOL * xhPx;
    if (denseBottom < traced && traced - denseBottom <= BASE_UP_TOL * xhPx && normalSit) return denseBottom;
    return traced;
  });

  // plugs in a horizontal band: leftmost/rightmost ink across the band's rows,
  // plus how many band rows carry ink and the band's share of the glyph's total
  // horizontal EXTENT (sum of per-row left-to-right spans, not a pixel count) —
  // the no-band promotion signal. Extent, not ink, is fine here: the dominant
  // gate is BAND_MIN_ROWS and the area threshold is tiny.
  const bandPlugs = (i: number, lo: number, hi: number, hBase: number) => {
    const prof = profiles[i]!;
    const g = glyphs[i];
    const botY = Math.min(g.cellH - 1, Math.max(0, Math.round(baseY[i] - hBase * lo)));
    const topY = Math.min(g.cellH - 1, Math.max(0, Math.round(baseY[i] - hBase * hi)));
    let left = Infinity,
      right = -Infinity,
      rows = 0,
      bandInk = 0,
      totalInk = 0,
      lY = -1,
      rY = -1;
    for (let y = 0; y < prof.rowLeft.length; y++) if (isFinite(prof.rowLeft[y])) totalInk += prof.rowRight[y] - prof.rowLeft[y] + 1;
    for (let y = topY; y <= botY; y++) {
      if (!isFinite(prof.rowLeft[y]) || !isFinite(prof.rowRight[y])) continue;
      rows++;
      bandInk += prof.rowRight[y] - prof.rowLeft[y] + 1;
      if (prof.rowLeft[y] < left) {
        left = prof.rowLeft[y];
        lY = y;
      }
      if (prof.rowRight[y] > right) {
        right = prof.rowRight[y];
        rY = y;
      }
    }
    return { left, right, rows, area: totalInk > 0 ? bandInk / totalInk : 0, lY, rY };
  };

  // Entry-reach scatter gate (ADR 0043): measure every left-joiner's entry-tail
  // reach (dense-body left edge minus leftmost ink); when the face's reaches
  // scatter, place by the eye-body instead. Also surfaced via __lastConnect and
  // the corpus line as a permanent diagnostic. Variants are skipped (they
  // inherit base metrics).
  const entryFracs: number[] = [];
  const exitFracs: number[] = [];
  glyphs.forEach((g, i) => {
    if (g.variantSuffix) return;
    const prof = profiles[i];
    const sp = ink[i];
    if (!prof || !sp) return;
    const cls = joinClass(g.char);
    if (cls.kind !== 'join' || !cls.joinsLeft) return;
    const body = bodyBoundsFromColumns(prof.cols, BODY_CONNECT_OPTS, prof.spans);
    if (!body) return;
    entryFracs.push((body.min - sp.first) / xhPx);
    exitFracs.push(Math.max(0, sp.last - body.max) / xhPx);
  });
  let entrySd = 0;
  let entryMed = 0;
  let exitMed = 0;
  if (entryFracs.length >= TAIL_MIN_JOINERS) {
    const m = entryFracs.reduce((a, x) => a + x, 0) / entryFracs.length;
    entrySd = Math.sqrt(entryFracs.reduce((a, x) => a + (x - m) * (x - m), 0) / entryFracs.length);
    const sorted = entryFracs.slice().sort((a, b) => a - b);
    entryMed = sorted[Math.floor(sorted.length / 2)];
    const sortedX = exitFracs.slice().sort((a, b) => a - b);
    exitMed = sortedX.length ? sortedX[Math.floor(sortedX.length / 2)] : 0;
  }
  // Long-sweep exemption: a hand whose MEDIAN entry reach marks it a long-entry
  // hand keeps the ink anchor — its reaches are drawn deep on purpose, its
  // connectors are drawn to span its own pitch, and the classic body-edge path
  // builds it well (the nano hand judged 80 there). The exemption sits at 0.5,
  // WIDER than compressConnectorTails' 0.6: the nano hand's three sheets
  // measured 0.574/0.593/0.614 and the 0.6 boundary sliced through them, so
  // two of the three entered the bridged path, where a HIGH_EXIT letter's
  // short high flick over a low entry left every e floating off its word.
  const NORM_SWEEP_EXEMPT = 0.5;
  const normalizeEntry = entrySd > ENTRY_REACH_SD_GATE && entryMed <= NORM_SWEEP_EXEMPT;
  // On a firing face, place by the EYE-CONSISTENT dense body: the columns whose
  // ink pixel count spans most of the x-height (EYE_BODY_FRAC, the corpus
  // probe's own criterion, at full cell resolution). The thin-trim body
  // under-reads a tall exit stroke (an r arm) that the eye — and the next
  // letter — runs into, so normalizing only the entry side moves the scatter
  // into weld growths instead of removing it (ADR 0043 Stage A). Dense columns
  // on BOTH edges put the arm inside the advance.
  //
  // The columns are BAND-LIMITED to the join zone (baseline up to 1.25·xh):
  // counting a glyph's whole column let a descender loop (y g p q j) read as
  // body, dragging the anchor onto the loop's leftmost swing — the judged
  // "Quietl y" / "s poken" / "d o g" word fractures. jsdom (unit tests) has no
  // canvas, so the band raster falls back to the full-column profile.
  const eyeBody = (i: number): { body: { min: number; max: number } | null; bandFirst: number } => {
    const prof = profiles[i]!;
    const cols = glyphBandColumnInk(glyphs[i], Math.round(baseY[i] - 1.25 * xhPx), baseY[i]) ?? prof.cols;
    // bandFirst: the leftmost ink IN THE JOIN BAND — the true start of the
    // entry stroke. Measuring the tail from the glyph's global leftmost ink let
    // a descender loop (y) read as a long tail, zeroing its deficit and putting
    // it a full median gap from a hook that cannot span it (the ly re-break).
    let bandFirst = -1;
    for (let c = 0; c < cols.length; c++)
      if (cols[c] > 0) {
        bandFirst = c;
        break;
      }
    return { body: eyeBodyFromCols(cols, EYE_BODY_FRAC * xhPx), bandFirst };
  };
  // The daylight LEVEL between eye-bodies is the hand's own NATURAL pitch: the
  // connector gap plus the face's MEDIAN entry reach — the median pair as the
  // hand drew it. Evening at the bare connector gap (the first cut) crushed the
  // letters into each other (judged: welded i/n/m clusters, i-dots on seams,
  // "minimum" illegible); the hand's connectors are drawn to span its own
  // pitch, so they meet at this level by construction.
  const bridgedGapPx = Math.round((CONNECT_GAP_PCT + entryMed) * xhPx);

  const decisions: ({ dx: number; cellW: number } | null)[] = glyphs.map(() => null);
  let joined = 0,
    broke = 0;
  const breaks: Array<{ char: string; reason: string }> = [];

  const breakGlyph = (i: number, reason: string) => {
    breaks.push({ char: glyphs[i].char, reason });
    const sp = ink[i];
    if (!sp) {
      decisions[i] = { dx: 0, cellW: Math.max(minAdvPx, Math.ceil(glyphs[i].cellW)) };
    } else {
      // break-class glyphs (caps, digits, punctuation) take their FULL ink width
      // plus a pad each side, never a trimmed body. A swashy cap must contain its
      // own swash inside its advance, or the trimmed tail overhangs and welds the
      // next letter (the field-chancery G+n / cap-overhang failures).
      decisions[i] = { dx: leftPadPx - sp.first, cellW: sp.last - sp.first + 1 + 2 * leftPadPx };
    }
    broke++;
  };

  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    const prof = profiles[i];
    const sp = ink[i];
    const cls = joinClass(g.char);
    if (cls.kind === 'space') {
      decisions[i] = null; // the worker gives the space its own advance (spaceAdvance)
      continue;
    }
    if (cls.kind === 'break' || !prof || !sp) {
      breakGlyph(i, cls.kind === 'break' ? 'class' : 'no-ink');
      continue;
    }
    // Connection-POINT placement. Find the entry point (furthest-left reach) and
    // exit point (furthest-right reach) in the connection band, place the glyph so
    // its entry sits at the origin and the advance runs to its exit. The next
    // glyph's entry then lands exactly on this glyph's exit — the seam meets by
    // construction, measured the same way on both sides, so the rhythm is even and
    // the line is continuous. This replaces the old bounding-box plug + body-clamp,
    // whose per-letter body bounds caused the uneven joins and jagged baseline.
    const cp = bandPlugs(i, CONNECT_BAND_LO, CONNECT_BAND_HI, xhPx);
    if (cp.rows < BAND_MIN_ROWS || cp.area < BAND_MIN_AREA) {
      breakGlyph(i, `no-band(rows=${cp.rows},area=${cp.area.toFixed(3)})`);
      continue;
    }
    // Connect on the DENSE BODY edge, not the connecting-stroke tip. Real
    // handwriting (and an AI sheet) draws the entry/exit strokes at inconsistent
    // heights and lengths; matching tip-to-tip then leaves the seam gapping
    // whenever the two strokes ride at different heights. The body's left and
    // right edges, by contrast, carry ink across most of the x-height, so when
    // one body's right edge butts the next body's left edge they overlap across
    // a tall shared range and connect at every height — and each letter's real
    // thin strokes still ride out over the seam, keeping the cursive texture.
    const body = bodyBoundsFromColumns(prof.cols, BODY_CONNECT_OPTS, prof.spans);
    const entryX = body ? body.min : isFinite(cp.left) ? cp.left : sp.first;
    const exitX = body ? body.max : isFinite(cp.right) ? cp.right : sp.last;
    // Bodies sit a small CONNECTOR GAP apart (a negative overlap): butting them
    // edge-to-edge fuses the thin strokes deep into the neighbour; the gap leaves
    // room for the real connecting stroke to ride across the seam without the
    // bodies themselves colliding.
    // A round letter (o c e) with a long entry sweep FLOATS: anchoring its advance
    // on the leftmost ink folds the whole sweep into the advance, so the small bowl
    // sits off-centre with air around it. When the sweep is long, anchor the advance
    // on the BODY instead: the bowl centres in a tight advance and the (already
    // compressed) entry sweep rides left into the seam to meet the previous letter.
    // A tight round letter (a copperplate, a contained hand) keeps the leftmost-ink
    // anchor untouched, so only genuinely floating bowls move.
    const roundFloat = !!body && ROUND_BODY_ANCHOR.has(g.char) && body.min - sp.first > BODY_ANCHOR_MIN_TAIL * xhPx;
    // normalizeEntry (scattered-reach hand): place this glyph by its eye-body on
    // BOTH edges and anchor there, so per-pair daylight evens by construction and
    // the entry/exit strokes ride over the seams as bearings (ADR 0043), at the
    // hand's natural pitch (bridgedGapPx). The eye read is UNIONED with the
    // thin-trim body: a curved letterform (the u cup, the o bowl) never stacks
    // 0.45·xh of ink in one column, so the eye read alone truncates it to its
    // most vertical stroke — measured on handmade's u as a 161-unit advance
    // against 401 units of ink, the letter buried under both neighbours.
    const eyeRead = normalizeEntry ? eyeBody(i) : null;
    const eyeRaw = eyeRead ? eyeRead.body : null;
    const eye = normalizeEntry ? (eyeRaw && body ? { min: Math.min(eyeRaw.min, body.min), max: Math.max(eyeRaw.max, body.max) } : (eyeRaw ?? body)) : null;
    // Entry deficit per glyph: pull a letter closer only by the span the PAIR's
    // connectors cannot cover. The natural daylight (bridgedGapPx) is bridged
    // from BOTH sides — the previous letter's exit (the face median reach) plus
    // this letter's own entry tail — so the deficit is what remains after both,
    // plus a small merge margin. A first cut that ignored the exit side pulled
    // every short-tail letter to its hook length, crowding the i onto its
    // neighbour's seam (judged: the dot over the u-i join). The deficit folds
    // into the LEFT BEARING (anchor moves right), so the glyph's own advance to
    // its next letter is untouched.
    const tailPx = eye ? Math.max(0, eye.min - (eyeRead && eyeRead.bandFirst >= 0 ? eyeRead.bandFirst : sp.first)) : 0;
    // The exit side is trusted at HALF the median: the median overstates what a
    // specific previous letter's exit covers, and on a long-entry hand whose
    // sheets straddle the exemption boundary (the nano hand: medians 0.57-0.61)
    // 0.75 trust left every e floating off its word — d and s reach nowhere
    // near the median. Half the median is what the SHORT half of the exit
    // distribution can actually span.
    // Capped so daylight never drops below the base connector gap — the old
    // half-body cap bound NARROW letters first (the e: a small loop that needed
    // a deep pull and was allowed a shallow one, so it floated off its word).
    const deficitPx =
      eye && cls.joinsLeft
        ? Math.min(Math.max(0, bridgedGapPx - Math.round(0.5 * exitMed * xhPx) - tailPx + 2), Math.max(0, bridgedGapPx - connectGapPx))
        : 0;
    const anchorX = eye ? eye.min + deficitPx : 0;
    decisions[i] = anchorAdvance({
      leftPlug: eye ? anchorX : entryX,
      rightPlug: eye ? eye.max : exitX,
      inkLeft: eye && cls.joinsLeft ? anchorX : roundFloat ? body!.min : sp.first, // float: anchor on the body so the bowl centres; else the true left ink so a lead-in (f, t) is never clipped
      overlapPx: -(eye ? bridgedGapPx : connectGapPx),
      minAdvPx,
      leftPadPx,
      joinLeft: cls.joinsLeft,
      joinRight: cls.joinsRight,
    });
    joined++;
  }

  // Exit-overhang cap (bridged faces only): the placement-aware weld guard.
  // The next glyph's stem sits at the advance by construction, so a glyph whose
  // strip ink overhangs its advance beyond the lap allowance rides THROUGH the
  // following letter (the r arm slicing the stem on rl/rb, corpus structural
  // 269/298/207). Grow the advance so the overhang ends at the allowance; the
  // arm still laps the stem — the join — and the growth is per-glyph constant,
  // so the letter's own pairs stay even.
  if (normalizeEntry) {
    const armLapPx = Math.round(ARM_LAP_FRAC * xhPx);
    for (let i = 0; i < glyphs.length; i++) {
      const d = decisions[i];
      const prof = profiles[i];
      if (!d || !prof || glyphs[i].variantSuffix) continue;
      const cls = joinClass(glyphs[i].char);
      if (cls.kind !== 'join' || !cls.joinsRight) continue;
      // Scan past the weld strip to 1.25·xh: a lead-in arm (r) rides AT and
      // ABOVE the x-height, so a 1.1·xh ceiling misses its tip (run B: the cap
      // grabbed 70 units and structural still read 198 on rl). f and t stay
      // excluded above the strip — their crossbars overhang by design and
      // capping them would over-extend the advance (the old trim lesson).
      const scanTop = 'ft'.includes(glyphs[i].char) ? 1.1 : 1.25;
      let maxOver = -Infinity;
      for (let s = 0; s <= 36; s++) {
        const y = xhPx * 0.15 + xhPx * (scanTop - 0.15) * (s / 36);
        const row = Math.round(baseY[i] - y);
        if (row < 0 || row >= prof.rowRight.length) continue;
        if (!isFinite(prof.rowRight[row])) continue;
        const over = prof.rowRight[row] + d.dx - d.cellW;
        if (over > maxOver) maxOver = over;
      }
      if (isFinite(maxOver) && maxOver > armLapPx) d.cellW += maxOver - armLapPx;
    }
  }

  // loosen-only weld pass: grow a left glyph's advance where a misread-risk pair
  // penetrates the x-height body strip too deep. Mirrors trimGlyphOverhangs's
  // pairwise feedback; restores only ever grow advances, so one sweep is stable.
  // On a bridged face the overhang cap above is the weld guard (this formula
  // reads the deliberate bridge as a crash); the probe still measures.
  const byChar = new Map<string, number>();
  glyphs.forEach((g, i) => {
    if (profiles[i] && ink[i] && !byChar.has(g.char)) byChar.set(g.char, i);
  });
  const weldProbe: Array<{ pair: string; minGap: number; deepRows: number; rows: number; grew: number }> = [];
  for (const [lc, rc] of FUSION_CHECK_PAIRS) {
    const li = byChar.get(lc);
    const ri = byChar.get(rc);
    if (li === undefined || ri === undefined) continue;
    const Lp = profiles[li];
    const Rp = profiles[ri];
    if (!Lp || !Rp) continue;
    const dL = decisions[li];
    const dR = decisions[ri];
    const GLadv = dL ? dL.cellW : Math.max(1, Math.ceil(glyphs[li].cellW));
    const GLoff = dL ? dL.dx : 0;
    const GRoff = dR ? dR.dx : 0;
    let minGap = Infinity;
    let rows = 0,
      deepRows = 0;
    for (let s = 0; s <= 32; s++) {
      const y = xhPx * 0.15 + xhPx * 0.95 * (s / 32);
      const rowL = Math.round(baseY[li] - y);
      const rowR = Math.round(baseY[ri] - y);
      if (rowL < 0 || rowL >= Lp.rowRight.length || rowR < 0 || rowR >= Rp.rowLeft.length) continue;
      if (!isFinite(Lp.rowRight[rowL]) || !isFinite(Rp.rowLeft[rowR])) continue;
      rows++;
      const gap = GLadv + (Rp.rowLeft[rowR] + GRoff) - (Lp.rowRight[rowL] + GLoff);
      if (gap < -maxPenPx) deepRows++;
      if (gap < minGap) minGap = gap;
    }
    const exempt = normalizeEntry; // bridged face: the overhang cap is the guard
    let grew = 0;
    if (isFinite(minGap) && minGap < -maxPenPx && dL && !exempt) {
      grew = -minGap - maxPenPx;
      dL.cellW += grew;
    }
    if (isFinite(minGap)) weldProbe.push({ pair: lc + rc, minGap: Math.round(minGap), deepRows, rows, grew: Math.round(grew) });
  }
  (globalThis as unknown as { __lastWeld?: object }).__lastWeld = { pairs: weldProbe, maxPenPx };

  // Natural variation: a variant glyph (.cvNN) INHERITS its base letter's
  // horizontal connection metrics — the shift and the advance — so a calt
  // substitution is metrically TRANSPARENT. The body then connects exactly like
  // the proven no-variation build (which is clean and even), and only the outline
  // (the exit flick) varies. Without this each variant computes its own slightly-
  // different advance and entry, so the calt swap jolts the spacing mid-word and
  // drops or blobs letters. NOTE: baseY is NOT inherited — it lives in each
  // glyph's own cell coordinates, so the variant keeps its own corrected baseline
  // (copying the base's value would misplace the variant's ink vertically).
  const baseIdxByChar = new Map<string, number>();
  glyphs.forEach((g, i) => {
    if (!g.variantSuffix && !baseIdxByChar.has(g.char)) baseIdxByChar.set(g.char, i);
  });
  // Registered (body-aligned) paths, only for variant glyphs.
  const regPaths: (string[] | null)[] = glyphs.map(() => null);
  glyphs.forEach((g, i) => {
    if (!g.variantSuffix) return;
    const bi = baseIdxByChar.get(g.char);
    if (bi === undefined) return;
    decisions[i] = decisions[bi]; // base advance + shift = metrically transparent calt swap
    // REGISTER the variant's BODY onto the base's body (map the variant's body
    // x-range onto the base's), so the variant fills the base metric box. The 3
    // palette sheets are not perfectly aligned in scale/position, so a variant
    // traced a touch narrow or shifted would gap (its body ends before the base
    // advance) or overlap. Clamped so a mis-traced variant can't distort wildly;
    // for a well-matched variant (subtle variation) this is ~identity.
    const pb = profiles[bi] ? bodyBoundsFromColumns(profiles[bi]!.cols, BODY_CONNECT_OPTS, profiles[bi]!.spans) : null;
    const pv = profiles[i] ? bodyBoundsFromColumns(profiles[i]!.cols, BODY_CONNECT_OPTS, profiles[i]!.spans) : null;
    if (pb && pv && pv.max > pv.min && pb.max > pb.min) {
      const sx = Math.max(0.7, Math.min(1.4, (pb.max - pb.min) / (pv.max - pv.min)));
      const tx = pb.min - pv.min * sx;
      regPaths[i] = g.paths.map((p) => scaleTranslatePathX(p, sx, tx));
    }
  });

  // Apply the corrected baseline to every glyph so caps and lowercase share one
  // sit line, then the x placement on the joining glyphs.
  const out = glyphs.map((g, i) => {
    const base = baseY[i] !== g.baselineYInCell ? { baselineYInCell: baseY[i] } : null;
    const src = regPaths[i] ?? g.paths;
    const d = decisions[i];
    if (!d) return base || regPaths[i] ? { ...g, ...base, paths: src } : g;
    return { ...g, ...base, paths: src.map((p) => translatePathX(p, d.dx)), cellW: d.cellW };
  });
  return { glyphs: out, joined, broke, breaks, entrySd, entryMed, entryNorm: normalizeEntry };
}

/** Does the face read as a connected/script hand? Mirrors trimGlyphOverhangs's
 *  pass-1 self-classification (the share of glyphs carrying a deep tail), so the
 *  maker can auto-enable connect mode for a cursive sheet on the first build. */
export function isScriptFace(glyphs: Glyph[]): boolean {
  let withInk = 0,
    deepTails = 0;
  for (const g of glyphs) {
    const prof = glyphColumnAreas(g);
    if (!prof) continue;
    let first = -1,
      last = -1;
    for (let i = 0; i < prof.cols.length; i++)
      if (prof.cols[i] > 0) {
        if (first < 0) first = i;
        last = i;
      }
    if (first < 0) continue;
    withInk++;
    const b = bodyBoundsFromColumns(prof.cols, {}, prof.spans);
    if (!b) continue;
    const inkW = last - first + 1;
    const trim = Math.max(b.min - first, last - b.max);
    if (trim >= inkW * SCRIPT_TAIL_DEPTH) deepTails++;
  }
  return withInk > 0 && deepTails / withInk >= SCRIPT_TAIL_SHARE;
}

/** Map an explicit spacing percentage to worker flags. buildFont resolves
 * auto from the glyphs first; connected and fitted-body paths override these
 * flags because their cell widths already encode placement. */
export function spacingToBuildFlags(spacingPct?: number): {
  useCellWidth: boolean;
  tightAdvance: boolean;
  sideBearingPct: number;
} {
  const tight = typeof spacingPct === 'number' && Number.isFinite(spacingPct) && spacingPct > 0;
  return {
    useCellWidth: !tight,
    tightAdvance: tight,
    sideBearingPct: tight ? Math.min(Math.max(spacingPct, 1), 12) / 100 : 0.05,
  };
}

function rawWorkerBuild(payload: unknown, onProgress?: Progress): Promise<FontResult> {
  return new Promise((resolve, reject) => {
    const wk = getWorker();
    const id = ++_next;
    _reqs.set(id, { resolve, reject, progress: onProgress });
    wk.postMessage({ id, type: 'generate', payload });
  });
}

function measureBaselineBounds(g: Glyph): BaselineBounds | null {
  if (!g.paths.length) return null;
  // estimateBBox includes Bezier control points, which can extend past the
  // actual ink. Alignment needs the curve extrema from the engine's Path.
  const path = w().svgPathToOpentypePath(g.paths.join(' '), (x: number, y: number) => [x, y], false);
  if (!path.commands.length) return null;
  const bb = path.getBoundingBox();
  if (!(bb.y2 > bb.y1)) return null;
  const prof = glyphColumnAreas(g);
  let bodyTop = bb.y1;
  if (prof) {
    const need = (bb.x2 - bb.x1) * 0.5;
    for (let y = 0; y < prof.rowLeft.length; y++) {
      if (prof.rowRight[y] - prof.rowLeft[y] + 1 >= need) {
        bodyTop = Math.max(bb.y1, Math.min(bb.y2 - 0.01, y + 0.5));
        break;
      }
    }
  }
  let stemBottom: number | undefined;
  if ('Rk'.includes(g.char) && g.char.length === 1) {
    // Use complete curve segments inside the left stem region. Keeping their
    // real extrema avoids raster rounding and excludes the descending leg.
    const stem = new (w().opentype.Path)();
    const cutoff = bb.x1 + (bb.x2 - bb.x1) * 0.45;
    let x = 0, y = 0, startX = 0, startY = 0;
    for (const command of path.commands) {
      if (command.type === 'M') {
        x = startX = command.x; y = startY = command.y;
        continue;
      }
      const c = command.type === 'Z' ? { type: 'L', x: startX, y: startY } : command;
      if ([x, c.x, c.x1 ?? c.x, c.x2 ?? c.x].every(v => Number.isFinite(v) && v <= cutoff)) {
        stem.moveTo(x, y);
        stem.commands.push(c);
      }
      x = c.x; y = c.y;
    }
    if (stem.commands.length) stemBottom = stem.getBoundingBox().y2;
  }
  // Find the largest vertical ink band, then use exact curve extrema for its
  // top. A detached acute/diaeresis must not become the base letter's top.
  const bands: [number, number][] = [];
  if (prof) {
    let start = -1;
    for (let y = 0; y <= prof.rowLeft.length; y++) {
      const ink = y < prof.rowLeft.length && Number.isFinite(prof.rowLeft[y]);
      if (ink && start < 0) start = y;
      if (!ink && start >= 0) { bands.push([start, y]); start = -1; }
    }
  }
  const largest = bands.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]))[0];
  let baseTop = bb.y1, baseBottom = bb.y2;
  if (largest) {
    const boxes = g.paths.flatMap(d => d.split(/(?=M)/)).filter(Boolean).map(d => {
      const p = w().svgPathToOpentypePath(d, (x: number, y: number) => [x, y], false);
      return p.getBoundingBox();
    }).filter(b => b.y2 > largest[0] && b.y1 < largest[1]);
    if (boxes.length) {
      const main = boxes.reduce((a, b) => (a.x2 - a.x1) * (a.y2 - a.y1) > (b.x2 - b.x1) * (b.y2 - b.y1) ? a : b);
      baseTop = main.y1;
      baseBottom = main.y2;
    }
  }
  return { top: bb.y1, bottom: bb.y2, bodyTop, stemBottom, baseTop, baseBottom };
}

/** Build font files from traced glyphs via the worker, then correct table
 *  checksums (the worker's woff2 wrapped the uncorrected otf, so re-wrap from
 *  the fixed otf) and validate. Throws if the font fails validation. */
export async function buildFont(glyphs: Glyph[], opts: BuildOpts, onProgress?: Progress): Promise<FontResult> {
  let aligned = { glyphs, adjustments: [] as ReturnType<typeof alignGlyphBaselines>['adjustments'] };
  if (!opts.connect && opts.autoBaseline !== false) {
    if (glyphs.some(g => g.supplement)) {
      const base = alignGlyphBaselines(glyphs.filter(g => !g.supplement), measureBaselineBounds);
      const extras = alignGlyphBaselines([...base.glyphs, ...glyphs.filter(g => g.supplement)], measureBaselineBounds, { accentsOnly: true });
      // Base letters keep their original baseline decisions; the supplement
      // is aligned against them, never allowed to change those references.
      aligned = { glyphs: [...base.glyphs, ...extras.glyphs.slice(base.glyphs.length)], adjustments: [...base.adjustments, ...extras.adjustments] };
    } else aligned = alignGlyphBaselines(glyphs, measureBaselineBounds);
  }
  glyphs = aligned.glyphs;
  (globalThis as unknown as { __lastBaseline?: object }).__lastBaseline = { adjustments: aligned.adjustments };
  const manualSpacing = typeof opts.spacingPct === 'number' && Number.isFinite(opts.spacingPct) && opts.spacingPct > 0;
  const autoSpacing = !opts.connect && !manualSpacing ? measureAutoSpacing(glyphs) : null;
  const spacingPct = manualSpacing ? Math.min(Math.max(opts.spacingPct!, 1), 12) : autoSpacing?.pct ?? 3.5;
  const flags = spacingToBuildFlags(spacingPct);
  (globalThis as unknown as { __lastSpacing?: object }).__lastSpacing = opts.connect
    ? { mode: 'connected', pct: null } : { mode: manualSpacing ? 'manual' : 'auto', pct: spacingPct, ...autoSpacing };
  let glyphsIn = glyphs;
  let spaceAdvance: number | undefined;
  let uprightSpacing = false;
  let protectSpacingBounds = false;
  let leaning: ReturnType<typeof fitLeaning> = null;
  let styleOut = opts.style ?? 'Regular';
  // Set when connectGlyphs fires the entry-reach normalization: the placement
  // already carries the rhythm (even body gaps, deliberate connector bridges),
  // so the worker connect-kern must DEFER (ADR 0043). bridgedPlacement drops
  // the per-pair rhythm evening (its silhouette body measure disagrees with the
  // eye on tall-exit letters: handmade sdNoKern 26 re-scattered to sdKern 79)
  // and the lowercase collision/body floors (they read the bridge as a crash
  // and shoved 27/29 joins apart), keeping descender clearance, cap floors,
  // and the word-space evening.
  let connectBridged = false;
  let seamAltRights: string[] | undefined;
  let seamAltLefts: string[] | undefined;
  const compression = opts.connect && opts.smoothJoins !== true ? compressConnectorTails(glyphs) : null;
  const autoFit = opts.smoothJoins === undefined && !opts.naturalVariation &&
    !opts.seamAlternates && opts.connectOverlapPct === undefined && !glyphs.some(g => g.variantSuffix) &&
    compression !== null && compression.medianEntry > TAIL_GATE_FRAC;
  let fit: Awaited<ReturnType<typeof import('./cursive-terminals').smoothCursiveGlyphs>> | undefined;
  (globalThis as unknown as { __lastSmooth?: object | null }).__lastSmooth = null;
  if (opts.connect && (opts.smoothJoins || autoFit)) {
    if (opts.naturalVariation) throw new Error('smooth joins needs one alphabet sheet. Turn off natural variation.');
    onProgress?.('connect', 'smooth joins · measuring and rebuilding connecting strokes');
    const { smoothCursiveGlyphs, UnsupportedJoinGeometry } = await import('./cursive-terminals');
    try {
      fit = await smoothCursiveGlyphs(glyphs, {
        xhPx: faceMetrics(glyphs).xhPx,
        fallback: () => connectGlyphs(glyphs).glyphs,
        translatePathX,
        synthesizeConnector,
      }, autoFit);
    } catch (error) {
      if (!autoFit || !(error instanceof UnsupportedJoinGeometry)) throw error;
    }
  }
  const smoothJoins = !!fit;
  let joinFit: FontResult['joinFit'];
  if (fit) {
    joinFit = autoFit ? 'compact' : 'smooth';
    glyphsIn = fit.glyphs;
    seamAltRights = fit.rights;
    seamAltLefts = fit.lefts;
    flags.useCellWidth = true;
    flags.tightAdvance = false;
    spaceAdvance = 0.35;
    styleOut = 'Regular';
    (globalThis as unknown as { __lastSmooth?: object }).__lastSmooth = {
      joined: fit.rights.length, width: fit.width, joinFrac: fit.joinFrac, compact: autoFit,
    };
    (globalThis as unknown as { __lastConnect?: object }).__lastConnect = {
      joined: fit.lefts.length, broke: glyphs.length - fit.lefts.length, entryNorm: false,
    };
    (globalThis as unknown as { __lastSeamAlts?: object | null }).__lastSeamAlts = null;
  } else if (compression) {
    joinFit = 'standard';
    // Connected cursive. COMPOSES with natural variation: connectGlyphs runs on
    // the MERGED palette (it preserves variantSuffix), so the .cv01/.cv02 variant
    // glyphs get the same per-glyph connection advances as their bases and join
    // too; the calt feature then cycles them. A cursive hand joins AND varies.
    // cellW carries the plug-to-plug advance verbatim (useCellWidth, shiftX=0), so
    // tight advance must stay off or the worker re-measures the bbox and adds a
    // side bearing, voiding the join.
    flags.useCellWidth = true;
    flags.tightAdvance = false;
    onProgress?.('connect', opts.naturalVariation ? 'connected cursive · joining + cycling letters' : 'connected cursive · joining letters');
    (globalThis as unknown as { __lastCompress?: object | null }).__lastCompress = {
      compressed: compression.compressed,
      medianEntry: compression.medianEntry,
    };
    // Lower abnormally-high exit flicks onto the entries' join line so each seam meets
    // flush (self-gated inside on the hand's exit-vs-entry mismatch, so a copperplate
    // whose exits already meet its entries is skipped byte-for-byte).
    const snap = snapConnectorHeights(compression.glyphs);
    (globalThis as unknown as { __lastSnap?: object | null }).__lastSnap = {
      snapped: snap.snapped,
      mismatch: snap.mismatch,
    };
    // Seam alternates (ADR 0048, PARKED): explicit opt-in only — the warp
    // failed the judge panel twice and the feature has no user surface. The
    // path stays live under the e2e test hook so the banked machinery
    // (measurement, GSUB lookahead, kern hygiene) remains gated until the
    // stroke-model rework (ADR 0049) replaces the warp.
    let toFit = snap.glyphs;
    if (!opts.naturalVariation && opts.seamAlternates === true) {
      let sa = makeSeamAlternates(snap.glyphs);
      // The assembled seam feedback pass (ADR 0040's parked pass): build a
      // PROBE font with every alternate riding (real GSUB/GPOS, otf only),
      // sense each fired exit seam alternate-vs-plain at the font's own
      // metrics, and re-run selection with the measured losers parked. The
      // probe fit runs on copies — connectGlyphs mutates paths/cellW, and
      // the real fit below must see pristine glyphs. Sensing the built font
      // is load-bearing: the first cut measured cell paths at kernless fit
      // advances and the validation gate failed (the connect kern moves
      // per-pair positions enough to flip the signature ow verdict).
      let senses: ReturnType<typeof senseBuiltSeams> = [];
      let seamDrops: string[] = [];
      if (sa.alternates.length && sa.offenders.length) {
        onProgress?.('connect', 'connected cursive · sensing assembled seams');
        const clone = (g: Glyph) => ({ ...g, paths: [...g.paths] });
        const probeFit = connectGlyphs([...snap.glyphs, ...sa.alternates].map(clone), { overlapPct: opts.connectOverlapPct });
        const probePayload = {
          glyphs: probeFit.glyphs.map((g) => ({
            char: g.char,
            italic: false,
            paths: g.paths,
            cellW: g.cellW,
            cellH: g.cellH,
            baselineYInCell: g.baselineYInCell,
            variantSuffix: g.variantSuffix,
          })),
          family: opts.family,
          style: 'Regular',
          upm: opts.upm ?? 1000,
          // Seam probe is always a connected-cursive build, so keep coordinates unrounded to match connect exports.
          quantizeY: false,
          quantizeX: false,
          ...flags,
          spaceAdvance: 0.3,
          formats: ['otf'],
          features: {
            kerning: true,
            connectKern: probeFit.entryNorm ? { bridgedPlacement: true } : {},
            joinAltRights: sa.rights,
            joinAltLefts: sa.lefts.length ? sa.lefts : undefined,
          },
          embedHints: false,
          embedTTHints: false,
          opticalSidebearings: false,
        };
        try {
          const probeRaw = await rawWorkerBuild(probePayload);
          if (probeRaw.otf) {
            senses = senseBuiltSeams(fixSfntChecksums(probeRaw.otf), sa.offenders.map((o) => o.char), sa.rights);
            seamDrops = decideSeamDrops(senses);
            if (seamDrops.length) sa = makeSeamAlternates(snap.glyphs, undefined, new Set(seamDrops));
          }
        } catch {
          // a failed probe build parks nothing: the alternates ride as
          // measured by selection, exactly the pre-feedback behavior
        }
      }
      if (sa.alternates.length) {
        toFit = [...snap.glyphs, ...sa.alternates];
        seamAltRights = sa.rights;
        seamAltLefts = sa.lefts.length ? sa.lefts : undefined;
      }
      (globalThis as unknown as { __lastSeamAlts?: object | null }).__lastSeamAlts = {
        count: sa.alternates.length,
        offenders: sa.offenders,
        joinFrac: sa.joinFrac,
        rights: sa.rights,
        terminals: sa.terminals,
        join: sa.join,
        dives: sa.dives,
        skipped: sa.skipped,
        entryOffenders: sa.entryOffenders,
        lefts: sa.lefts,
        senses,
        drops: seamDrops,
      };
    } else {
      (globalThis as unknown as { __lastSeamAlts?: object | null }).__lastSeamAlts = null;
    }
    const fit = connectGlyphs(toFit, { overlapPct: opts.connectOverlapPct });
    glyphsIn = fit.glyphs;
    connectBridged = fit.entryNorm;
    // A bridged face's letter daylight sits at the hand's natural pitch (wider
    // than the bare connector gap), so the word break must widen with it or
    // words run together visually (judged: uneven, undersized word gaps).
    // connected runs read denser than upright; a touch more than the 0.28em
    // default keeps word breaks visible without gapping the join rhythm
    spaceAdvance = fit.entryNorm ? 0.38 : 0.3;
    // the worker slants on the STYLE NAME; a slant adds span to every advance
    // and shears every glyph, un-meeting the joins, so force upright here
    styleOut = 'Regular';
    (globalThis as unknown as { __lastConnect?: object }).__lastConnect = {
      joined: fit.joined,
      broke: fit.broke,
      breaks: fit.breaks,
      entrySd: fit.entrySd,
      entryMed: fit.entryMed,
      entryNorm: fit.entryNorm,
    };
  } else if (opts.naturalVariation) {
    // Natural variation WITHOUT connect (an upright hand): a plain build that
    // carries the .cv01/.cv02 palette; calt cycles the repeated letters.
    onProgress?.('variation', 'natural variation · cycling letter variants');
    if (autoSpacing) {
      glyphsIn = fitCompleteOutlines(glyphs, bodyPadPx(glyphs, spacingPct));
      flags.useCellWidth = true;
      flags.tightAdvance = false;
      protectSpacingBounds = true;
    }
  } else if (opts.trimFlourishes) {
    // body advances need cell-width mode: the trimmed cell IS the advance and
    // the tail rides outside it; tight advance would re-measure the full bbox
    // and put the tail back into the advance. When the spacing knob is set it
    // becomes the pad; auto chooses the pad from the letterforms. Both fit
    // every glyph, so arbitrary grid margins do not survive into the font.
    flags.useCellWidth = true;
    flags.tightAdvance = false;
    onProgress?.('trim', 'flourish overhang · body advances');
    const fit = trimGlyphOverhangs(glyphs, bodyPadPx(glyphs, spacingPct), { padAll: true, autoSpacing: !!autoSpacing });
    // Trimming reads a leaning stroke as a tail and lets letters collide, so an
    // alphabet it classes as script is spaced stood upright instead.
    if (fit.script) leaning = fitLeaning(glyphs, spacingPct, opts.upm ?? 1000);
    glyphsIn = leaning?.glyphs ?? fit.glyphs;
    uprightSpacing = !!fit.upright;
    protectSpacingBounds = !!fit.conservative;
    // script overhangs sweep into the word space; widen it so word breaks
    // survive (the engine default is 0.28em)
    if (fit.script && !leaning) spaceAdvance = 0.38;
    // diagnostics hook (harmless), mirrors __lastBuild
    (globalThis as unknown as { __lastTrim?: object }).__lastTrim = { script: fit.script, trimmed: fit.trimmed, upright: !!fit.upright };
    (globalThis as unknown as { __lastLean?: object | null }).__lastLean = leaning && { degrees: leaning.lean, pairs: leaning.pairs.length };
  } else if (autoSpacing) {
    glyphsIn = fitCompleteOutlines(glyphs, bodyPadPx(glyphs, spacingPct));
    flags.useCellWidth = true;
    flags.tightAdvance = false;
    protectSpacingBounds = true;
  }
  const payload = {
    glyphs: glyphsIn.map((g) => ({
      char: g.char,
      italic: opts.connect ? false : !!g.italic,
      paths: g.paths,
      cellW: g.cellW,
      cellH: g.cellH,
      baselineYInCell: g.baselineYInCell,
      // carried so the builder can append it unicode-less; undefined on a base
      variantSuffix: g.variantSuffix,
    })),
    family: opts.family,
    style: styleOut,
    upm: opts.upm ?? 1000,
    quantizeY: !opts.connect,
    quantizeX: !opts.connect,
    ...flags,
    spaceAdvance,
    formats: opts.formats ?? ['otf', 'ttf', 'woff2'],
    // Auto-kern: the worker's silhouette analyzer measures the classic pair
    // set on the real (post-trim) glyphs and the GPOS PairPos writer lands a
    // real kerning table in the bytes — the path every modern text stack
    // honors (the legacy `kern` table stays off; it was Safari-only and
    // shipped broken once, see font-engine-features.js). Connect mode runs a
    // CONNECT-specific kern (analyzeConnectKern): it evens every pair to one gap
    // and breaks descender-loop collisions, refining the body-edge placement
    // rather than fighting it.
    features: {
      kerning: !smoothJoins,
      kernAllLetters: uprightSpacing,
      kernProtectBounds: protectSpacingBounds,
      pairAdjustments: leaning?.pairs,
      connectKern: opts.connect && !smoothJoins ? (connectBridged ? { bridgedPlacement: true } : {}) : undefined,
      naturalVariation: opts.naturalVariation ? true : undefined,
      joinAltRights: seamAltRights,
      joinAltLefts: seamAltLefts,
    },
    embedHints: false,
    embedTTHints: false,
    opticalSidebearings: false,
  };
  const raw = await rawWorkerBuild(payload, onProgress);
  const otf = raw.otf ? fixSfntChecksums(raw.otf) : undefined;
  const ttf = raw.ttf ? fixSfntChecksums(raw.ttf) : undefined;
  let woff2 = raw.woff2;
  if (otf && w().wrapAsWoff2) {
    try {
      await w().wawoff2Ready;
      woff2 = await w().wrapAsWoff2(otf);
    } catch {
      /* fall back to the worker's woff2 */
    }
  }
  await assertValid(otf);
  return { otf, ttf, woff2, joinFit, lean: leaning?.lean, _hinting: raw._hinting };
}

// ---- sample sheet + download ----------------------------------------------

const MIME: Record<string, string> = {
  otf: 'font/otf',
  ttf: 'font/ttf',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

export function downloadFont(bytes: Uint8Array, family: string, fmt: string) {
  const blob = new Blob([bytes as BlobPart], { type: MIME[fmt] || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${family.replace(/\s+/g, '')}.${fmt}`;
  a.click();
  URL.revokeObjectURL(url);
}

/** Render a clean three-row sample alphabet sheet so the maker can be tried
 *  without an upload. Renders in a heavy face for crisp tracing. */
export function makeSampleSheet(family = 'Anton, system-ui, sans-serif'): HTMLCanvasElement {
  const W = 2000;
  const rowH = 240;
  const H = rowH * ROW_CHARS.length + 80;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#000000';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  ROW_CHARS.forEach((row, r) => {
    const y = 60 + r * rowH + rowH * 0.62;
    const n = row.length;
    const cellW = W / n;
    // Size the row so even its widest glyph leaves a clear gap inside its cell:
    // a condensed face (Anton) at full size touches its neighbours, and the
    // whitespace slicer needs an empty column between every pair to read them
    // as separate cells. Measure the widest letter and scale to fit.
    let size = 130;
    ctx.font = `700 ${size}px ${family}`;
    const widest = Math.max(...[...row].map((ch) => ctx.measureText(ch).width)) || 1;
    const maxGlyphW = cellW * 0.7;
    if (widest > maxGlyphW) {
      size = Math.max(48, Math.floor((size * maxGlyphW) / widest));
      ctx.font = `700 ${size}px ${family}`;
    }
    for (let i = 0; i < n; i++) {
      ctx.fillText(row[i], i * cellW + cellW / 2, y);
    }
  });
  return c;
}

// The exact rows guessCharset assumes for a 6-row split sheet, so a sheet
// drawn into the printed grid auto-fills the charset box with no edits.
const TEMPLATE_CHAR_LINES = [
  'ABCDEFGHIJKLM',
  'NOPQRSTUVWXYZ',
  'abcdefghijklm',
  'nopqrstuvwxyz',
  '0123456789',
  ".,!?:;'-&@#",
];

/** Render a blank, printable alphabet grid in US-letter landscape proportions.
 *  Every guide (cell walls, baselines, hint letters, instructions) is a light
 *  gray that sits far above the tracer's hard 128 luminance threshold, so on
 *  the photographed sheet only the pen ink survives binarization. The 6x13
 *  split layout matches guessCharset's 6-row template. */
export function makeTemplateSheet(): HTMLCanvasElement {
  const W = 2200;
  const H = 1700; // 11in x 8.5in
  const top = 70;
  const rowH = 265;
  const GUIDE = '#c9c9c9';
  const HINT = '#d4d4d4';
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // instructions live in the margins, in the same vanishing gray
  ctx.fillStyle = GUIDE;
  ctx.font = '600 26px system-ui, sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillText('fonthead.dev · draw one character per box with a dark pen', 40, 46);
  ctx.textAlign = 'right';
  ctx.fillText('photograph the sheet flat · the gray guides disappear when traced', W - 40, H - 24);
  ctx.textAlign = 'left';
  ctx.fillText('for a joined cursive: give each letter a short entry and exit stroke on the dotted line, but keep a gap between letters', 40, H - 24);

  TEMPLATE_CHAR_LINES.forEach((row, r) => {
    const y0 = top + r * rowH;
    const baseline = y0 + rowH * 0.62;
    const n = row.length;
    const cellW = W / n;

    ctx.strokeStyle = GUIDE;
    ctx.lineWidth = 2;
    // the row band
    ctx.strokeRect(1, y0 + 4, W - 2, rowH - 8);
    // cell walls
    for (let i = 1; i < n; i++) {
      const x = Math.round(i * cellW);
      ctx.beginPath();
      ctx.moveTo(x, y0 + 4);
      ctx.lineTo(x, y0 + rowH - 4);
      ctx.stroke();
    }
    // the baseline, dashed; descenders hang below it
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.moveTo(1, baseline);
    ctx.lineTo(W - 1, baseline);
    ctx.stroke();
    ctx.setLineDash([]);

    // the connector line: a fainter dotted guide just above the baseline where a
    // connected cursive's join strokes ride. A joined hand runs every letter
    // through this one height so the maker's connect mode links them; an upright
    // hand can ignore it (it sits above the trace threshold and never traces).
    ctx.setLineDash([3, 7]);
    ctx.beginPath();
    ctx.moveTo(1, baseline - rowH * 0.08);
    ctx.lineTo(W - 1, baseline - rowH * 0.08);
    ctx.stroke();
    ctx.setLineDash([]);

    // a small hint letter in each cell's top-left corner
    ctx.fillStyle = HINT;
    ctx.font = '600 30px system-ui, sans-serif';
    ctx.textAlign = 'left';
    for (let i = 0; i < n; i++) {
      ctx.fillText(row[i], i * cellW + 12, y0 + 42);
    }
  });
  return c;
}

/** Bucket a build error into a funnel failure class, so field failures count
 *  by kind without ever storing a message. */
export function classifyBuildError(message: string): string {
  const m = message.toLowerCase();
  if (m.includes('engine did not load')) return 'engine_load';
  if (m.includes('no glyphs')) return 'no_glyphs';
  if (m.includes('rows but your charset')) return 'rows_mismatch';
  if (m.includes('no character rows')) return 'no_rows';
  if (m.includes('charset')) return 'charset';
  if (m.includes('worker')) return 'worker';
  return 'other';
}

/** Trigger a PNG download of a rendered canvas. */
export function downloadCanvasPng(c: HTMLCanvasElement, filename: string) {
  c.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }, 'image/png');
}

export function canvasToImage(c: HTMLCanvasElement): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('sample sheet render failed'));
    img.src = c.toDataURL('image/png');
  });
}

// ---- color fonts (COLR/CPAL, built on the main thread) -------------------

export type ColorMode = 'flat' | 'gradient';

export interface ColorResult {
  otf: Uint8Array;
  woff2?: Uint8Array;
  mode: ColorMode;
  colrStatus: string;
  charCount: number;
  rowWarning?: string;
  glowWarning?: boolean;
  woff2Failed?: boolean;
  report?: GlyphReport[];
}

/** User-facing warnings for a color build's degrade states. Pure so it is
 *  unit-testable; the Maker readout renders these verbatim. Copy approved by
 *  the director before ship. */
export function colorBuildWarnings(colrStatus: string, woff2Failed: boolean): string[] {
  const out: string[] = [];
  if (colrStatus === 'error') {
    out.push('color layers failed to build, so this font is monochrome outlines only. Try fewer colors (K), or a cleaner sheet.');
  } else if (colrStatus === 'skipped') {
    out.push('only one ink color was found, so this built as a regular monochrome font.');
  }
  if (woff2Failed) {
    out.push('woff2 packing failed. The otf download still works and installs everywhere.');
  }
  return out;
}

/** Resolve once the color engine + main-thread wawoff2 are present. */
export function waitForColorEngine(timeoutMs = 20000): Promise<void> {
  return new Promise((resolve, reject) => {
    const ready = () =>
      w().ColorMaker && w().buildColorFont && w().buildGradientFont && w().ColorCore && w().wrapAsWoff2 &&
      w().validateFont && w().buildGposKern;
    if (ready()) return resolve();
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (ready()) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(iv);
        reject(new Error('color engine did not load'));
      }
    }, 50);
  });
}

/** Build a COLR/CPAL color font from a sheet. Runs on the main thread; woff2
 *  is compressed via the main-thread wawoff2. Returns OTF + WOFF2 (no TTF). */
export async function buildColorFontFromImage(
  img: HTMLImageElement | ImageBitmap,
  mode: ColorMode,
  family: string,
  charLines: string[],
  colorOpts: ColorOpts,
  onProgress?: Progress,
): Promise<ColorResult> {
  onProgress?.('separate', mode === 'gradient' ? 'palette + gradient sampling' : 'palette + color separation');
  const res = await w().ColorMaker.buildColorFromImage(img, {
    mode,
    familyName: family || 'Color Font',
    charLines: validateCharset(charLines),
    resolveRows: mergeAccentBands,
    alignAccents: (chars: any[]) => {
      const glyphs = chars.map(c => ({ ...c, italic: false, paths: [c.baseD] }));
      const aligned = alignGlyphBaselines(glyphs, measureBaselineBounds, { accentsOnly: true });
      // Color's existing row placement remains for ordinary letters. Only
      // accented cells use the body anchor, on every assemble/edit.
      return chars.map((c, i) => latinAccent(c.char)
        ? { ...c, baselineYInCell: aligned.glyphs[i].baselineYInCell, quantizeY: true } : c);
    },
    K: colorOpts.K,
    stops: colorOpts.stops,
    bgDist: colorOpts.bgDist,
    outline: colorOpts.outline,
    gloss: colorOpts.gloss,
    fineDetail: !!colorOpts.fineDetail,
    // the orchestrator takes an absolute side bearing in UPM units (its
    // default is 50, i.e. 5% of 1000); the knob speaks percent. Resolve auto
    // from the traced union outlines, also after edits in the color session.
    ...(Number.isFinite(colorOpts.spacingPct) && colorOpts.spacingPct! > 0
      ? { sideBearing: Math.round(Math.min(Math.max(colorOpts.spacingPct!, 1), 12) * 10) }
      : { resolveSideBearing: (chars: any[]) => {
        const auto = measureAutoSpacing(chars.map(c => ({ ...c, italic: false, paths: [c.baseD] })));
        (globalThis as unknown as { __lastSpacing?: object }).__lastSpacing = { mode: 'auto', ...auto };
        return auto.pct * 10;
      } }),
  });
  onProgress?.('build', `COLR ${res.colrStatus} · packing`);
  // correct table checksums BEFORE wrapping woff2 (so the woff2 wraps valid otf)
  const otf = fixSfntChecksums(res.otf as Uint8Array);
  let woff2: Uint8Array | undefined;
  let woff2Failed = false;
  try {
    woff2 = await w().wrapAsWoff2(otf);
  } catch {
    // woff2 is optional; the otf is the source of truth. But the failure is
    // surfaced, not swallowed: the readout tells the user what shipped.
    woff2Failed = true;
  }
  await assertValid(otf);
  return {
    otf,
    woff2,
    mode,
    colrStatus: res.colrStatus,
    charCount: res.charCount ?? 0,
    rowWarning: res.rowWarning || '',
    glowWarning: !!res.glowWarning,
    woff2Failed,
    report: res.report || [],
  };
}

export type EditAction = 'retrace' | 'reslice' | 'exclude';
export interface EditParams {
  turd?: number;
  left?: number;
  right?: number;
  excluded?: boolean;
}

/** Edit one glyph in the live color session (re-trace / re-slice / exclude) and
 *  re-assemble. Re-runs only that record + the records->font step, never the
 *  image pipeline. Returns the rebuilt font + the refreshed per-glyph report. */
export async function editColorGlyph(action: EditAction, idx: number, params: EditParams): Promise<ColorResult> {
  const res = await w().ColorMaker.editGlyph(action, idx, params);
  const otf = fixSfntChecksums(res.otf as Uint8Array);
  let woff2: Uint8Array | undefined;
  let woff2Failed = false;
  try {
    woff2 = await w().wrapAsWoff2(otf);
  } catch {
    // woff2 is optional; the otf is the source of truth. But the failure is
    // surfaced, not swallowed: the readout tells the user what shipped.
    woff2Failed = true;
  }
  await assertValid(otf);
  return {
    otf,
    woff2,
    mode: (res.mode as ColorMode) ?? 'gradient',
    colrStatus: res.colrStatus,
    charCount: res.charCount ?? 0,
    woff2Failed,
    report: res.report || [],
  };
}

/** A color sample sheet: the alphabet filled with a vertical flame gradient
 *  per row, so both gradient (smooth COLRv1) and flat (posterised COLRv0) modes
 *  have real color to separate. */
export function makeColorSampleSheet(family = 'Anton, system-ui, sans-serif'): HTMLCanvasElement {
  const W = 2000;
  const rowH = 240;
  const H = rowH * ROW_CHARS.length + 80;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  ROW_CHARS.forEach((row, r) => {
    const top = 60 + r * rowH;
    const baseY = top + rowH * 0.62;
    const n = row.length;
    const cellW = W / n;
    // size the row so its widest glyph leaves a clear gap inside its cell (see
    // makeSampleSheet) so the slicer reads every letter as its own cell
    let size = 130;
    ctx.font = `700 ${size}px ${family}`;
    const widest = Math.max(...[...row].map((ch) => ctx.measureText(ch).width)) || 1;
    const maxGlyphW = cellW * 0.7;
    if (widest > maxGlyphW) {
      size = Math.max(48, Math.floor((size * maxGlyphW) / widest));
      ctx.font = `700 ${size}px ${family}`;
    }
    // flame: deep red at the foot, gold at the top of the row band
    const grad = ctx.createLinearGradient(0, baseY, 0, top + rowH * 0.05);
    grad.addColorStop(0, '#c41608');
    grad.addColorStop(0.45, '#e64a0c');
    grad.addColorStop(0.8, '#f7a01e');
    grad.addColorStop(1, '#ffde5a');
    ctx.fillStyle = grad;
    for (let i = 0; i < n; i++) ctx.fillText(row[i], i * cellW + cellW / 2, baseY);
  });
  return c;
}

export function fileToImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('could not read that image'));
    };
    img.src = url;
  });
}
