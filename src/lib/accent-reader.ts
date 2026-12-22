// Shadow-only in-browser accent reader pass.
// Must ONLY be loaded via dynamic import() when fh-test-reader-shadow is set.
// Splits each unnamed accented cell into its bare letter and above-mark shapes,
// reads the bare letter with the loaded PP-OCRv5 model, classifies the mark
// shape with classifyMark(), and composes the accented character via NFC.

import {
  addStemReference,
  classifyMark,
  composeAccent,
  decideRowCase,
  findConnectedShapes,
  MARK_MIN_SHAPE_PIXELS,
  stemConfirmed,
  type ConnectedShape,
  type MarkBitmap,
  type MarkClassification,
  type RowCaseDecision,
  type StemReference,
} from './accent-reader-plan';
import type { SheetGeometry } from './maker';
import { UNASSIGNED_CHAR } from './maker-checks';
import { loadSheetReader, readCanvasStrip } from './sheet-reader';
import type { ClassifiedRow, DetectedRowBand } from './sheet-reader-plan';

const BODY_MIN_BOTTOM_FRAC = 0.6;
const MARK_MAX_CENTER_ABOVE_BODY_FRAC = 0.1;
const MARK_MAX_HEIGHT_OF_BODY_FRAC = 0.6;
const BARE_STRIP_SIDE_MARGIN_FRAC = 0.9;
const BARE_MIN_SCORE = 0.5;
const DOTLESS_I_MAX_BODY_FRAC = 0.82;
const WHOLE_CELL_MIN_SCORE = 0.8;
const MIN_CELLS_WITH_MARK_FRAC = 0.5;

const DOTLESS_I_LOOKALIKES = new Set(['l', 'I', '1', '|']);

export interface AccentCellDetail {
  bare: string;
  rawBare: string;
  bareScore: number;
  mark: MarkClassification | 'none';
  char: string;
  hasAboveMark: boolean;
  usedWholeCell: boolean;
  /** The thin stem rule blanked this cell (ADR 0103). */
  stemBlanked?: boolean;
}

export interface AccentRowResult {
  groupedIndex: number;
  charsetIndex: number;
  applied: boolean;
  rowCase: RowCaseDecision;
  heightCase?: 'upper' | 'lower' | null;
  voteCase?: 'upper' | 'lower' | null;
  rowMedianBodyH?: number | null;
  capMedianBodyH?: number | null;
  lowMedianBodyH?: number | null;
  line: string;
  cells: AccentCellDetail[];
}

export interface AccentPassOutput {
  classifiedWithAccents: ClassifiedRow[];
  accentCharset: string[];
  accentRows: AccentRowResult[];
  accentMs: number;
}

function otsuThreshold(gray: Uint8Array): number {
  const hist = new Int32Array(256);
  const total = gray.length;
  if (total === 0) return 128;
  for (let i = 0; i < total; i++) hist[gray[i]]++;

  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let best = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const diff = mB - mF;
    const between = wB * wF * diff * diff;
    if (between > maxVar) {
      maxVar = between;
      best = t;
    }
  }

  return Math.max(80, Math.min(210, best));
}

function isAccentedLatinChar(ch: string): boolean {
  const chars = Array.from(ch);
  if (chars.length !== 1) return false;
  const cp = chars[0].codePointAt(0) ?? 0;
  return cp >= 0x00c0 && cp <= 0x024f;
}

function makeStripCanvas(
  cellRgba: Uint8ClampedArray,
  cellW: number,
  cellH: number,
  rowH: number,
): HTMLCanvasElement {
  const sideMargin = Math.max(4, Math.round(rowH * BARE_STRIP_SIDE_MARGIN_FRAC));
  const vPad = Math.max(6, Math.round(rowH * 0.12));
  const stripW = cellW + 2 * sideMargin;
  const stripH = cellH + 2 * vPad;

  const strip = document.createElement('canvas');
  strip.width = stripW;
  strip.height = stripH;
  const sctx = strip.getContext('2d');
  if (!sctx) throw new Error('2D canvas context unavailable for accent strip');
  sctx.fillStyle = '#ffffff';
  sctx.fillRect(0, 0, stripW, stripH);

  const cellCanvas = document.createElement('canvas');
  cellCanvas.width = cellW;
  cellCanvas.height = cellH;
  const cctx = cellCanvas.getContext('2d');
  if (!cctx) throw new Error('2D canvas context unavailable for accent cell');
  const imgData = cctx.createImageData(cellW, cellH);
  imgData.data.set(cellRgba);
  cctx.putImageData(imgData, 0, 0);

  sctx.drawImage(cellCanvas, sideMargin, vPad);
  return strip;
}

interface AnalyzedCell {
  sliceX0: number;
  sliceW: number;
  cellH: number;
  rgba: Uint8ClampedArray;
  body: ConnectedShape | null;
  aboveMarks: ConnectedShape[];
  keepMask: Uint8Array;
}

function analyzeCell(
  rowRgba: Uint8ClampedArray,
  rowW: number,
  rowH: number,
  rowGray: Uint8Array,
  thresh: number,
  sliceX0: number,
  sliceX1: number,
  bodyMinX: number,
  bodyMaxX: number,
): AnalyzedCell {
  const sliceW = Math.max(1, sliceX1 - sliceX0);
  const bin = new Uint8Array(sliceW * rowH);
  const rgba = new Uint8ClampedArray(sliceW * rowH * 4);

  for (let y = 0; y < rowH; y++) {
    for (let x = 0; x < sliceW; x++) {
      const gx = sliceX0 + x;
      const srcIdx = y * rowW + gx;
      const dstIdx = y * sliceW + x;
      bin[dstIdx] = rowGray[srcIdx] < thresh ? 1 : 0;
      const sp = srcIdx * 4;
      const dp = dstIdx * 4;
      rgba[dp] = rowRgba[sp];
      rgba[dp + 1] = rowRgba[sp + 1];
      rgba[dp + 2] = rowRgba[sp + 2];
      rgba[dp + 3] = 255;
    }
  }

  const { shapes } = findConnectedShapes({ w: sliceW, h: rowH, data: bin });
  const sigShapes = shapes.filter((sh) => sh.area >= MARK_MIN_SHAPE_PIXELS);

  const minBottomY = rowH * BODY_MIN_BOTTOM_FRAC;
  const localBodyMinX = bodyMinX - sliceX0;
  const localBodyMaxX = bodyMaxX - sliceX0;

  const eligibleBodies = sigShapes.filter((sh) => sh.y1 >= minBottomY);
  const overlappingBodies = eligibleBodies.filter(
    (sh) => sh.x1 >= localBodyMinX && sh.x0 <= localBodyMaxX,
  );
  const bodyCandidates = overlappingBodies.length > 0 ? overlappingBodies : eligibleBodies;

  let body: ConnectedShape | null = null;
  for (const sh of bodyCandidates) {
    if (!body || sh.h > body.h || (sh.h === body.h && sh.area > body.area)) {
      body = sh;
    }
  }

  const aboveMarks: ConnectedShape[] = [];
  const keepMask = new Uint8Array(sliceW * rowH);

  if (body) {
    const maxMarkCenterY = body.y0 + body.h * MARK_MAX_CENTER_ABOVE_BODY_FRAC;
    const maxMarkH = body.h * MARK_MAX_HEIGHT_OF_BODY_FRAC;
    for (const sh of sigShapes) {
      if (sh === body) {
        for (const p of sh.pixels) keepMask[p] = 1;
        continue;
      }
      const centerY = (sh.y0 + sh.y1) / 2;
      if (centerY < maxMarkCenterY && sh.h < maxMarkH) {
        aboveMarks.push(sh);
      } else {
        for (const p of sh.pixels) keepMask[p] = 1;
      }
    }
  }

  return {
    sliceX0,
    sliceW,
    cellH: rowH,
    rgba,
    body,
    aboveMarks,
    keepMask,
  };
}

function buildBareCellRgba(cell: AnalyzedCell): Uint8ClampedArray {
  const out = new Uint8ClampedArray(cell.rgba);
  const { sliceW: w, cellH: h, aboveMarks, keepMask } = cell;
  // Paint out above-mark pixels plus a 1px halo (without touching body pixels)
  // so anti-aliased fringe does not linger above the bare letter.
  for (const sh of aboveMarks) {
    for (const idx of sh.pixels) {
      const px = idx % w;
      const py = (idx - px) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx;
          if (nx < 0 || nx >= w) continue;
          const nIdx = ny * w + nx;
          if (keepMask[nIdx]) continue;
          const p = nIdx * 4;
          out[p] = 255;
          out[p + 1] = 255;
          out[p + 2] = 255;
          out[p + 3] = 255;
        }
      }
    }
  }
  return out;
}

function buildMarkBitmap(cell: AnalyzedCell): MarkBitmap {
  const { sliceW: w, cellH: h, aboveMarks } = cell;
  if (aboveMarks.length === 0) {
    return { w: 0, h: 0, data: new Uint8Array(0) };
  }
  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  for (const sh of aboveMarks) {
    if (sh.x0 < minX) minX = sh.x0;
    if (sh.y0 < minY) minY = sh.y0;
    if (sh.x1 > maxX) maxX = sh.x1;
    if (sh.y1 > maxY) maxY = sh.y1;
  }
  const mw = maxX - minX + 1;
  const mh = maxY - minY + 1;
  const data = new Uint8Array(mw * mh);
  for (const sh of aboveMarks) {
    for (const idx of sh.pixels) {
      const px = idx % w;
      const py = (idx - px) / w;
      data[(py - minY) * mw + (px - minX)] = 1;
    }
  }
  return { w: mw, h: mh, data };
}

function medianNum(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function extractGroupedRowCells(
  img: HTMLImageElement | ImageBitmap,
  rowCanvas: HTMLCanvasElement,
  geom: SheetGeometry,
  gb: DetectedRowBand,
  imgW: number,
  imgH: number,
  scaleX: number,
  scaleY: number,
): { analyzed: AnalyzedCell[]; rowH: number; makerCellCount: number } | null {
  const constituent = geom.rows.filter((r) => r.y0 >= gb.y0 && r.y1 <= gb.y1);
  const makerBand = constituent[constituent.length - 1];
  if (!makerBand || makerBand.cells.length === 0) return null;
  const makerCells = makerBand.cells;

  const rowY0 = Math.max(0, Math.floor(gb.y0 * scaleY));
  const rowY1 = Math.min(imgH, Math.ceil(gb.y1 * scaleY));
  const rowH = Math.max(1, rowY1 - rowY0);

  rowCanvas.width = imgW;
  rowCanvas.height = rowH;
  const rctx = rowCanvas.getContext('2d');
  if (!rctx) throw new Error('2D canvas context unavailable for accent row extraction');
  rctx.fillStyle = '#ffffff';
  rctx.fillRect(0, 0, imgW, rowH);
  rctx.drawImage(img as CanvasImageSource, 0, rowY0, imgW, rowH, 0, 0, imgW, rowH);

  const rowRgba = rctx.getImageData(0, 0, imgW, rowH).data;
  const rowGray = new Uint8Array(imgW * rowH);
  for (let i = 0; i < imgW * rowH; i++) {
    const p = i * 4;
    rowGray[i] = Math.round(0.299 * rowRgba[p] + 0.587 * rowRgba[p + 1] + 0.114 * rowRgba[p + 2]);
  }
  const thresh = otsuThreshold(rowGray);

  const gaps: number[] = [];
  for (let k = 1; k < makerCells.length; k++) {
    const gap = (makerCells[k][0] - makerCells[k - 1][1]) * scaleX;
    if (gap > 0) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const edgePad = gaps.length > 0 ? gaps[gaps.length >> 1] * 0.5 : rowH * 0.35;

  const analyzed: AnalyzedCell[] = [];
  for (let k = 0; k < makerCells.length; k++) {
    const [cx0, cx1] = makerCells[k];
    const bx0 = cx0 * scaleX;
    const bx1 = cx1 * scaleX;
    const sliceX0 =
      k > 0
        ? Math.floor(((makerCells[k - 1][1] + cx0) / 2) * scaleX)
        : Math.max(0, Math.floor(bx0 - edgePad));
    const sliceX1 =
      k < makerCells.length - 1
        ? Math.ceil(((cx1 + makerCells[k + 1][0]) / 2) * scaleX)
        : Math.min(imgW, Math.ceil(bx1 + edgePad));
    analyzed.push(
      analyzeCell(rowRgba, imgW, rowH, rowGray, thresh, sliceX0, Math.max(sliceX0 + 1, sliceX1), bx0, bx1),
    );
  }

  return { analyzed, rowH, makerCellCount: makerCells.length };
}

/** Run the shadow accent pass over unnamed rows of a sheet. */
export async function readAccentRows(
  img: HTMLImageElement | ImageBitmap,
  geom: SheetGeometry,
  grouped: DetectedRowBand[],
  classified: ClassifiedRow[],
): Promise<AccentPassOutput> {
  const t0 = performance.now();
  const imgW = (img as HTMLImageElement).naturalWidth ?? (img as ImageBitmap).width;
  const imgH = (img as HTMLImageElement).naturalHeight ?? (img as ImageBitmap).height;
  const scaleX = geom.w > 0 ? imgW / geom.w : 1;
  const scaleY = geom.h > 0 ? imgH / geom.h : 1;

  // Characters already placed in known lines cannot be duplicated by accent rows.
  const usedChars = new Set<string>();
  const knownCapRowIndices: number[] = [];
  const knownLowRowIndices: number[] = [];
  for (let g = 0; g < classified.length; g++) {
    const row = classified[g];
    if (row.kind === 'known') {
      for (const ch of row.line) usedChars.add(ch);
      if (/^[A-Z]+$/.test(row.line)) knownCapRowIndices.push(g);
      else if (/^[a-z]+$/.test(row.line)) knownLowRowIndices.push(g);
    }
  }

  const classifiedWithAccents: ClassifiedRow[] = classified.map((r) => ({ ...r }));
  const accentRows: AccentRowResult[] = [];

  // Pre-build a canvas for extracting full grouped row pixel strips once per candidate row.
  const rowCanvas = document.createElement('canvas');
  let loadedReader: Awaited<ReturnType<typeof loadSheetReader>>['reader'] | null = null;
  let refHeightsComputed = false;
  let capMedianBodyH: number | null = null;
  let lowMedianBodyH: number | null = null;
  const stemRef: StemReference = { xHeights: [], tallHeights: [] };

  const ensureReferenceHeights = () => {
    if (refHeightsComputed) return;
    refHeightsComputed = true;
    const lowHeights: number[] = [];
    for (const g of knownLowRowIndices) {
      const gb = grouped[g];
      const row = classified[g];
      if (!gb || row.kind !== 'known') continue;
      const extracted = extractGroupedRowCells(img, rowCanvas, geom, gb, imgW, imgH, scaleX, scaleY);
      if (!extracted) continue;
      const heights = extracted.analyzed.map((c) => c.body?.h ?? null);
      for (const h of heights) if (h !== null && h > 0) lowHeights.push(h);
      addStemReference(stemRef, row.line, heights);
    }
    if (knownCapRowIndices.length === 0 || knownLowRowIndices.length === 0) return;

    const capHeights: number[] = [];
    for (const g of knownCapRowIndices) {
      const gb = grouped[g];
      if (!gb) continue;
      const extracted = extractGroupedRowCells(img, rowCanvas, geom, gb, imgW, imgH, scaleX, scaleY);
      if (!extracted) continue;
      for (const c of extracted.analyzed) {
        if (c.body && c.body.h > 0) capHeights.push(c.body.h);
      }
    }

    capMedianBodyH = medianNum(capHeights);
    lowMedianBodyH = medianNum(lowHeights);
  };

  let charsetIndex = -1;
  for (let g = 0; g < classified.length; g++) {
    const cls = classified[g];
    if (cls.kind === 'words') continue;
    charsetIndex++;
    if (cls.kind !== 'unnamed') continue;

    const gb = grouped[g];
    if (!gb) continue;

    const extracted = extractGroupedRowCells(img, rowCanvas, geom, gb, imgW, imgH, scaleX, scaleY);
    if (!extracted) continue;
    const { analyzed, rowH, makerCellCount } = extracted;

    const withAboveMarkCount = analyzed.filter((c) => c.aboveMarks.length > 0).length;
    if (withAboveMarkCount < makerCellCount * MIN_CELLS_WITH_MARK_FRAC) {
      continue;
    }

    ensureReferenceHeights();
    if (!loadedReader) {
      loadedReader = (await loadSheetReader()).reader;
    }

    // Pass 2: read bare letters (for cells with above marks) or whole cells (otherwise).
    const rawReadings: Array<{
      rawText: string;
      score: number;
      hasAboveMark: boolean;
      mark: MarkClassification | 'none';
    }> = [];

    const acceptedBareLetters: string[] = [];
    const rowBodyHeights: number[] = [];
    let maxBodyH = 0;
    for (const c of analyzed) {
      if (c.body && c.body.h > 0) {
        rowBodyHeights.push(c.body.h);
        if (c.body.h > maxBodyH) maxBodyH = c.body.h;
      }
    }

    for (const c of analyzed) {
      if (c.aboveMarks.length > 0) {
        const bareRgba = buildBareCellRgba(c);
        const strip = makeStripCanvas(bareRgba, c.sliceW, c.cellH, rowH);
        const reading = await readCanvasStrip(loadedReader, strip);
        const rawText = reading.text.trim().normalize('NFC');
        const mark = classifyMark(buildMarkBitmap(c));
        rawReadings.push({ rawText, score: reading.score, hasAboveMark: true, mark });

        if (reading.score >= BARE_MIN_SCORE && rawText.length === 1 && /^[A-Za-z]$/.test(rawText)) {
          acceptedBareLetters.push(rawText);
        }
      } else {
        const strip = makeStripCanvas(c.rgba, c.sliceW, c.cellH, rowH);
        const reading = await readCanvasStrip(loadedReader, strip);
        const rawText = reading.text.trim().normalize('NFC');
        rawReadings.push({ rawText, score: reading.score, hasAboveMark: false, mark: 'none' });
      }
    }

    // Rule 8 (Prompt 7 Part B): decide the row's case from height + distinct-letter vote.
    const rowMedianBodyH = medianNum(rowBodyHeights);
    const caseDecision = decideRowCase({
      bareLetters: acceptedBareLetters,
      rowMedianBodyH,
      capMedianBodyH,
      lowMedianBodyH,
    });
    const rowCase = caseDecision.rowCase;

    // Rules 4, 5, 6, 7: build per-cell characters (all □ if rowCase is undecided).
    const cellDetails: AccentCellDetail[] = [];
    const chars: string[] = [];

    if (rowCase === 'undecided') {
      for (let k = 0; k < analyzed.length; k++) {
        const r = rawReadings[k];
        chars.push(UNASSIGNED_CHAR);
        cellDetails.push({
          bare: '',
          rawBare: r.rawText,
          bareScore: Number(r.score.toFixed(3)),
          mark: r.mark,
          char: UNASSIGNED_CHAR,
          hasAboveMark: r.hasAboveMark,
          usedWholeCell: !r.hasAboveMark,
        });
      }
    } else {
      for (let k = 0; k < analyzed.length; k++) {
        const c = analyzed[k];
        const r = rawReadings[k];

        if (r.hasAboveMark) {
          let bare = '';
          const bodyH = c.body?.h ?? 0;
          if (
            r.score >= BARE_MIN_SCORE &&
            rowCase === 'lower' &&
            DOTLESS_I_LOOKALIKES.has(r.rawText) &&
            maxBodyH > 0 &&
            bodyH < maxBodyH * DOTLESS_I_MAX_BODY_FRAC
          ) {
            bare = 'i';
          } else if (r.score >= BARE_MIN_SCORE && /^[A-Za-z]$/.test(r.rawText)) {
            bare = rowCase === 'lower' ? r.rawText.toLowerCase() : r.rawText.toUpperCase();
          }

          const composed = bare && r.mark !== 'unknown' && r.mark !== 'none' ? composeAccent(bare, r.mark) : null;
          const stemBlanked = composed !== null && !stemConfirmed(r.rawText, bare, bodyH, stemRef);
          const ch = composed === null || stemBlanked ? UNASSIGNED_CHAR : composed;
          chars.push(ch);
          cellDetails.push({
            bare,
            rawBare: r.rawText,
            bareScore: Number(r.score.toFixed(3)),
            mark: r.mark,
            char: ch,
            hasAboveMark: true,
            usedWholeCell: false,
            stemBlanked,
          });
        } else {
          let ch = UNASSIGNED_CHAR;
          if (r.score >= WHOLE_CELL_MIN_SCORE && isAccentedLatinChar(r.rawText)) {
            let candidate = r.rawText;
            if (rowCase === 'lower') {
              const low = candidate.toLowerCase();
              if (isAccentedLatinChar(low)) candidate = low;
            } else {
              const up = candidate.toUpperCase();
              if (isAccentedLatinChar(up)) candidate = up;
            }
            ch = candidate;
          }
          chars.push(ch);
          cellDetails.push({
            bare: ch === UNASSIGNED_CHAR ? '' : ch,
            rawBare: r.rawText,
            bareScore: Number(r.score.toFixed(3)),
            mark: 'none',
            char: ch,
            hasAboveMark: false,
            usedWholeCell: true,
          });
        }
      }
    }

    // Rule 9: remove duplicates within this row and any char already used elsewhere.
    const counts = new Map<string, number>();
    for (const ch of chars) {
      if (ch === UNASSIGNED_CHAR) continue;
      counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    for (let k = 0; k < chars.length; k++) {
      const ch = chars[k];
      if (ch === UNASSIGNED_CHAR) continue;
      if ((counts.get(ch) ?? 0) > 1 || usedChars.has(ch)) {
        chars[k] = UNASSIGNED_CHAR;
        cellDetails[k].char = UNASSIGNED_CHAR;
      }
    }
    for (const ch of chars) {
      if (ch !== UNASSIGNED_CHAR) usedChars.add(ch);
    }

    const line = chars.join('');
    const namedAny = chars.some((ch) => ch !== UNASSIGNED_CHAR);
    classifiedWithAccents[g] = namedAny
      ? { kind: 'known', line }
      : { kind: 'unnamed', line };

    accentRows.push({
      groupedIndex: g,
      charsetIndex,
      applied: true,
      rowCase,
      heightCase: caseDecision.heightCase,
      voteCase: caseDecision.voteCase,
      rowMedianBodyH,
      capMedianBodyH,
      lowMedianBodyH,
      line,
      cells: cellDetails,
    });
  }

  const accentCharset = classifiedWithAccents
    .filter((r): r is { kind: 'known'; line: string } | { kind: 'unnamed'; line: string } => r.kind !== 'words')
    .map((r) => r.line);

  return {
    classifiedWithAccents,
    accentCharset,
    accentRows,
    accentMs: Math.round(performance.now() - t0),
  };
}
