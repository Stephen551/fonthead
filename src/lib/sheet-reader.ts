// In-browser PP-OCRv5 mobile Latin text-line reader.
// Must be loaded via dynamic import() so none of this module, onnxruntime-web,
// its WASM binary, or the model is fetched on a normal visit.
import * as ort from 'onnxruntime-web/wasm';

const MODEL_URL = '/reader/latin_PP-OCRv5_mobile_rec.onnx';
const DICT_URL = '/reader/latin_dict.txt';
const WASM_PATH_PREFIX = '/reader/';

const TARGET_HEIGHT = 48;
const MIN_WIDTH = 48;
const MIN_PAD_PX = 6;
const PAD_HEIGHT_FRAC = 0.12;

export interface RowCropBand {
  y0: number;
  y1: number;
  x0?: number;
  x1?: number;
}

export interface RowReading {
  text: string;
  score: number;
}

export interface LoadedReader {
  session: ort.InferenceSession;
  vocab: string[];
  inputName: string;
  outputName: string;
}

let cachedReader: Promise<LoadedReader> | null = null;

async function initReader(): Promise<LoadedReader> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = WASM_PATH_PREFIX;

  const [dictRes, session] = await Promise.all([
    fetch(DICT_URL),
    ort.InferenceSession.create(MODEL_URL, {
      executionProviders: ['wasm'],
    }),
  ]);
  if (!dictRes.ok) {
    throw new Error(`Failed to load reader dictionary (${dictRes.status})`);
  }
  const dictText = await dictRes.text();
  const lines = dictText
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  // Entry 0 is the CTC blank, entries 1..N are the dictionary lines in order,
  // and the final entry is a single space character.
  const vocab = ['', ...lines, ' '];

  return {
    session,
    vocab,
    inputName: session.inputNames[0],
    outputName: session.outputNames[0],
  };
}

export async function loadSheetReader(): Promise<{ reader: LoadedReader; loadMs: number }> {
  const t0 = performance.now();
  if (!cachedReader) {
    cachedReader = initReader().catch((err) => {
      cachedReader = null;
      throw err;
    });
  }
  const reader = await cachedReader;
  return { reader, loadMs: Math.round(performance.now() - t0) };
}

function cropRowToTensor(
  img: HTMLImageElement | ImageBitmap,
  band: RowCropBand,
  geomH: number,
  geomW = 0,
): ort.Tensor {
  const imgW = (img as HTMLImageElement).naturalWidth ?? (img as ImageBitmap).width;
  const imgH = (img as HTMLImageElement).naturalHeight ?? (img as ImageBitmap).height;
  const scaleY = geomH > 0 ? imgH / geomH : 1;
  const scaleX = geomW > 0 ? imgW / geomW : scaleY;

  const rowY0 = band.y0 * scaleY;
  const rowY1 = band.y1 * scaleY;
  const rowH = Math.max(1, rowY1 - rowY0);
  const pad = Math.max(MIN_PAD_PX, rowH * PAD_HEIGHT_FRAC);

  const sy0 = Math.max(0, Math.floor(rowY0 - pad));
  const sy1 = Math.min(imgH, Math.ceil(rowY1 + pad));
  const sh = Math.max(1, sy1 - sy0);

  let sx0 = 0;
  let sx1 = imgW;
  if (band.x0 != null && band.x1 != null && band.x1 > band.x0) {
    const padX = Math.max(12, rowH * 0.25);
    sx0 = Math.max(0, Math.floor(band.x0 * scaleX - padX));
    sx1 = Math.min(imgW, Math.ceil(band.x1 * scaleX + padX));
  }
  const sw = Math.max(1, sx1 - sx0);

  const targetW = Math.max(MIN_WIDTH, Math.round((sw / sh) * TARGET_HEIGHT));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = TARGET_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas context unavailable for sheet reader');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, TARGET_HEIGHT);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img as CanvasImageSource, sx0, sy0, sw, sh, 0, 0, targetW, TARGET_HEIGHT);

  const rgba = ctx.getImageData(0, 0, targetW, TARGET_HEIGHT).data;
  const plane = TARGET_HEIGHT * targetW;
  const data = new Float32Array(3 * plane);
  // Published inference.yml specifies DecodeImage img_mode: BGR, then
  // (value / 255 - 0.5) / 0.5 normalization in NCHW (channel-first) layout.
  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    data[i] = (rgba[p + 2] / 255 - 0.5) / 0.5;
    data[plane + i] = (rgba[p + 1] / 255 - 0.5) / 0.5;
    data[2 * plane + i] = (rgba[p] / 255 - 0.5) / 0.5;
  }

  return new ort.Tensor('float32', data, [1, 3, TARGET_HEIGHT, targetW]);
}

function decodeGreedyCtc(output: ort.Tensor, vocab: string[]): RowReading {
  const dims = output.dims;
  const steps = Number(dims[1] ?? 0);
  const classes = Number(dims[2] ?? 0);
  const probs = output.data as Float32Array;

  let text = '';
  let scoreSum = 0;
  let charCount = 0;
  let prevIdx = -1;

  for (let t = 0; t < steps; t++) {
    const offset = t * classes;
    let bestIdx = 0;
    let bestVal = probs[offset];
    for (let c = 1; c < classes; c++) {
      const v = probs[offset + c];
      if (v > bestVal) {
        bestVal = v;
        bestIdx = c;
      }
    }
    if (bestIdx !== prevIdx && bestIdx !== 0) {
      const ch = vocab[bestIdx];
      if (ch !== undefined) {
        text += ch;
        scoreSum += bestVal;
        charCount++;
      }
    }
    prevIdx = bestIdx;
  }

  return {
    text,
    score: charCount > 0 ? scoreSum / charCount : 0,
  };
}

export async function readSheetRows(
  img: HTMLImageElement | ImageBitmap,
  bands: RowCropBand[],
  geomH: number,
  geomW = 0,
): Promise<{ readings: RowReading[]; loadMs: number; readMs: number }> {
  const { reader, loadMs } = await loadSheetReader();
  const t0 = performance.now();
  const readings: RowReading[] = [];

  for (const band of bands) {
    const input = cropRowToTensor(img, band, geomH, geomW);
    const outputs = await reader.session.run({ [reader.inputName]: input });
    const outTensor = outputs[reader.outputName];
    readings.push(decodeGreedyCtc(outTensor, reader.vocab));
    input.dispose();
    outTensor.dispose();
  }

  return {
    readings,
    loadMs,
    readMs: Math.round(performance.now() - t0),
  };
}

/** Run the loaded PP-OCRv5 recognition model on a prepared canvas strip
 *  (e.g. a single bare letter or accented character centered on paper). */
export async function readCanvasStrip(
  reader: LoadedReader,
  strip: HTMLCanvasElement,
): Promise<RowReading> {
  const sw = Math.max(1, strip.width);
  const sh = Math.max(1, strip.height);
  const targetW = Math.max(MIN_WIDTH, Math.round((sw / sh) * TARGET_HEIGHT));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = TARGET_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas context unavailable for strip reader');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, TARGET_HEIGHT);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(strip, 0, 0, sw, sh, 0, 0, targetW, TARGET_HEIGHT);

  const rgba = ctx.getImageData(0, 0, targetW, TARGET_HEIGHT).data;
  const plane = TARGET_HEIGHT * targetW;
  const data = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    data[i] = (rgba[p + 2] / 255 - 0.5) / 0.5;
    data[plane + i] = (rgba[p + 1] / 255 - 0.5) / 0.5;
    data[2 * plane + i] = (rgba[p] / 255 - 0.5) / 0.5;
  }

  const input = new ort.Tensor('float32', data, [1, 3, TARGET_HEIGHT, targetW]);
  const outputs = await reader.session.run({ [reader.inputName]: input });
  const outTensor = outputs[reader.outputName];
  const reading = decodeGreedyCtc(outTensor, reader.vocab);
  input.dispose();
  outTensor.dispose();
  return reading;
}

function medianChannel(values: number[]): number {
  if (!values.length) return 255;
  values.sort((a, b) => a - b);
  return values[values.length >> 1];
}

/** Paint out non-character rows (titles/captions) on a fresh working copy of
 *  the sheet image using the median color of the pixel row halfway between each
 *  painted row and its nearest neighbor row. */
export async function paintOutWordsRows(
  img: HTMLImageElement | ImageBitmap,
  groupedBands: RowCropBand[],
  wordsIndexes: number[],
  geomH: number,
  origFileName: string,
): Promise<{ image: HTMLImageElement; file: File }> {
  const imgW = (img as HTMLImageElement).naturalWidth ?? (img as ImageBitmap).width;
  const imgH = (img as HTMLImageElement).naturalHeight ?? (img as ImageBitmap).height;
  const scaleY = geomH > 0 ? imgH / geomH : 1;

  const canvas = document.createElement('canvas');
  canvas.width = imgW;
  canvas.height = imgH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas context unavailable for paint-out');
  ctx.drawImage(img as CanvasImageSource, 0, 0, imgW, imgH);

  const wordsSet = new Set(wordsIndexes);
  for (const idx of wordsIndexes) {
    const band = groupedBands[idx];
    if (!band) continue;
    const rowY0 = band.y0 * scaleY;
    const rowY1 = band.y1 * scaleY;
    const rowH = Math.max(1, rowY1 - rowY0);
    const pad = Math.max(MIN_PAD_PX, rowH * PAD_HEIGHT_FRAC);

    const prev = groupedBands[idx - 1];
    const next = groupedBands[idx + 1];
    const distPrev = prev ? Math.max(0, rowY0 - prev.y1 * scaleY) : Infinity;
    const distNext = next ? Math.max(0, next.y0 * scaleY - rowY1) : Infinity;

    let sampleY: number;
    if (prev && distPrev <= distNext) {
      sampleY = Math.round((prev.y1 * scaleY + rowY0) / 2);
    } else if (next) {
      sampleY = Math.round((rowY1 + next.y0 * scaleY) / 2);
    } else {
      sampleY = Math.max(0, Math.floor(rowY0 - pad));
    }
    sampleY = Math.max(0, Math.min(imgH - 1, sampleY));

    const sampleRow = ctx.getImageData(0, sampleY, imgW, 1).data;
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let x = 0; x < imgW; x++) {
      const p = x * 4;
      rs.push(sampleRow[p]);
      gs.push(sampleRow[p + 1]);
      bs.push(sampleRow[p + 2]);
    }
    const r = medianChannel(rs);
    const g = medianChannel(gs);
    const b = medianChannel(bs);

    let fillY0 = Math.max(0, Math.floor(rowY0 - pad));
    let fillY1 = Math.min(imgH, Math.ceil(rowY1 + pad));
    if (prev && !wordsSet.has(idx - 1)) {
      fillY0 = Math.max(fillY0, Math.ceil((prev.y1 * scaleY + rowY0) / 2));
    }
    if (next && !wordsSet.has(idx + 1)) {
      fillY1 = Math.min(fillY1, Math.floor((rowY1 + next.y0 * scaleY) / 2));
    }

    if (fillY1 > fillY0) {
      ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
      ctx.fillRect(0, fillY0, imgW, fillY1 - fillY0);
    }
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Failed to encode working sheet copy'))), 'image/png');
  });
  const baseName = origFileName.replace(/\.[^.]+$/, '') || 'sheet';
  const file = new File([blob], `${baseName}.png`, { type: 'image/png' });
  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode working sheet copy'));
      el.src = url;
    });
    return { image, file };
  } finally {
    URL.revokeObjectURL(url);
  }
}
