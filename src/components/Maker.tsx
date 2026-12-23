import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { actions } from 'astro:actions';
import {
  waitForEngine,
  traceSheet,
  buildFont,
  mergeVariantSheets,
  matchVariantSheetScale,
  mergeSupplementSheet,
  matchSupplementSize,
  isExtendedLatinSheet,
  popLastVariantSheet,
  downloadFont,
  makeSampleSheet,
  makeTemplateSheet,
  downloadCanvasPng,
  classifyBuildError,
  fileToImage,
  detectGeometry,
  AUTO_FINE_ROWH,
  guessCharsetDetail,
  guessCharsetFromRows,
  inspectBuiltFont,
  retraceSummary,
  type BuiltFontChecks,
  DEFAULT_TRACE,
  TRACE_PRESETS,
  DEFAULT_COLOR_OPTS,
  DEFAULT_CHAR_LINES,
  SAMPLE_CHAR_LINES,
  parseCharset,
  type ColorOpts,
  waitForColorEngine,
  buildColorFontFromImage,
  colorBuildWarnings,
  editColorGlyph,
  editMonoRow,
  makeColorSampleSheet,
  type ColorMode,
  type FontResult,
  type GlyphReport,
  type EditAction,
  type SheetGeometry,
  type MonoRowInfo,
  type SlicerKind,
  type Glyph,
} from '../lib/maker';
import { BLANK_CHAR_PROBLEM, blankBuildPlan, dropClearsVariationSlots, mappingProblems, parseArmedCharset, sheetRowCount, shortRowCharset, UNASSIGNED_CHAR, variationRowPlan } from '../lib/maker-checks';
import { buildFailureMessage } from '../lib/build-failure';
import { BlankFillTracker } from '../lib/blank-fill';
import { analyticsEventFields, syncAnalyticsExclusion } from '../lib/analytics-session';
import BugReport from './BugReport';
import ReviewPrompt from './ReviewPrompt';
import LetterGrid from './LetterGrid';
import { EXTENDED_LATIN_ROWS } from '../lib/charsets';
import { suggestCharsetLayout } from '../lib/charset-layouts';
import { pairRowsWithLines, type PictureRow } from '../lib/row-pairing';
import { classifyRows, evaluateGuessTrust, groupMarkBands, guessContradicted, markTitleBlock, mergePlanWithGuess, nameSymbolRows, symbolRowsTallEnough, withMemberBands, type GroupedRow } from '../lib/sheet-reader-plan';
import { measureGuardedCell } from '../lib/symbol-shape';
import { flatBandShare, rgbaToGray, uploadAdvice, type SheetSignals } from '../lib/upload-advice';

const GUESS_CONTRADICTED_ALERT =
  'This sheet does not look like the rows Fonthead guessed. Check the list against your sheet, then build.';

type Phase = 'idle' | 'working' | 'done' | 'error';
type StageState = 'queued' | 'active' | 'done';
type Kind = 'mono' | 'gradient' | 'flat';

const MONO_STAGES = [
  { key: 'binarize', label: 'binarize', desc: 'threshold · otsu adaptive' },
  { key: 'slice', label: 'slice', desc: 'rows · cells · baseline' },
  { key: 'trace', label: 'trace', desc: 'contours · vectorize' },
  { key: 'build', label: 'build', desc: 'opentype · pack otf ttf woff2' },
];
const COLOR_STAGES = [
  { key: 'binarize', label: 'read', desc: 'sheet · background' },
  { key: 'separate', label: 'separate', desc: 'palette · color masks' },
  { key: 'paint', label: 'paint', desc: 'COLR / CPAL layers' },
  { key: 'pack', label: 'pack', desc: 'opentype · woff2' },
];

// engine step -> stage index (mono)
const STEP_STAGE: Record<string, number> = {
  binarize: 0,
  slice: 1,
  trace: 2,
  otf: 3, sidebearings: 3, hint: 3, 'hint-embed': 3, ttf: 3, woff: 3, woff2: 3,
};
// engine step -> stage index (color)
const COLOR_STEP_STAGE: Record<string, number> = { separate: 1, build: 2 };

const KINDS: { id: Kind; label: string }[] = [
  { id: 'mono', label: 'monochrome' },
  { id: 'gradient', label: 'color · gradient' },
  { id: 'flat', label: 'color · flat' },
];

function RangeRow({ label, min, max, value, onChange, fmt, disabled }: { label: string; min: number; max: number; value: number; onChange: (v: number) => void; fmt?: (v: number) => string; disabled?: boolean }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, opacity: disabled ? 0.4 : 1 }}>
      <span className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', width: 96 }}>{label}</span>
      <input type="range" aria-label={label} className="fh-range" min={min} max={max} value={value} disabled={disabled} onChange={(e) => onChange(+e.target.value)} style={{ flex: 1 }} />
      <span className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-soft)', width: fmt ? 32 : 20, textAlign: 'right' }}>{fmt ? fmt(value) : value}</span>
    </div>
  );
}

function ToggleRow({ label, on, onChange, disabled }: { label: string; on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" aria-pressed={on} disabled={disabled} onClick={() => onChange(!on)} className="fh-mono" style={{ fontSize: 11.5, padding: '6px 12px', borderRadius: 2, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.4 : 1, border: `1px solid ${on ? 'var(--ink)' : 'var(--line-2)'}`, background: on ? 'var(--ink)' : 'var(--paper)', color: on ? 'var(--paper)' : 'var(--ink-soft)' }}>
      {label}
      {on ? ' ✓' : ''}
    </button>
  );
}

// Day-bucketed usage counts; signed-in activity uses the existing account session.
// Fire-and-forget; a lost count never costs the user anything.
function track(
  event:
    | 'make_view'
    | 'sheet_drop'
    | 'sample_try'
    | 'grid_print'
    | 'build_ok'
    | 'build_fail'
    | 'reader_run'
    | 'reader_applied'
    | 'blank_hold'
    | 'blank_build'
    | 'blank_fill'
    | 'blank_fill_kind'
    | 'download'
    | 'publish_ok',
  meta?: string,
  source: 'upload' | 'sample' | 'unknown' = 'unknown',
  failure?: { kind: Kind; message: string },
) {
  if (syncAnalyticsExclusion(document.body?.dataset.admin === 'true')) return;
  // Session fields are worked out now, as this event is sent: never from a
  // value captured at mount, never relying on app.ts having run first.
  actions.trackFunnel({ event, meta, source, failure, ...analyticsEventFields() }).catch(() => {});
}

export default function Maker({ signedIn = false }: { signedIn?: boolean }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const buildBusyRef = useRef(false);
  const buildSourceRef = useRef<'upload' | 'sample' | 'unknown'>('unknown');
  const [family, setFamily] = useState('Handmade');
  const [specimenWord, setSpecimenWord] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('public');
  const [license, setLicense] = useState<'ofl' | 'cc0' | 'personal'>('ofl');
  const [publishing, setPublishing] = useState(false);
  const [publishedId, setPublishedId] = useState<string | null>(null);
  const [publishErr, setPublishErr] = useState('');
  const [stageIdx, setStageIdx] = useState(-1);
  const [statusNote, setStatusNote] = useState('');
  const [log, setLog] = useState<string>('');
  const [traceSummary, setTraceSummary] = useState('');
  const [result, setResult] = useState<FontResult | null>(null);
  const [downloads, setDownloads] = useState(0);
  const [glyphCount, setGlyphCount] = useState(0);
  const [builtVariantCount, setBuiltVariantCount] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [previewFam, setPreviewFam] = useState('');
  const [previewText, setPreviewText] = useState('Handmade');
  const [kind, setKind] = useState<Kind>('mono');
  const [colrStatus, setColrStatus] = useState('');
  const [charsetText, setCharsetText] = useState(DEFAULT_CHAR_LINES.join('\n'));
  const [mappingConfirmed, setMappingConfirmed] = useState(false);
  const [mappingNotice, setMappingNotice] = useState('');
  // a row-shape charset suggestion the maker chose to ignore for this sheet (ADR 0083)
  const [keptCharset, setKeptCharset] = useState<{ sheet: unknown; lines: string } | null>(null);
  const [knownSample, setKnownSample] = useState(false);
  const [fontChecks, setFontChecks] = useState<BuiltFontChecks | null>(null);
  const [builtBlankInfo, setBuiltBlankInfo] = useState<{ named: number; blank: number } | null>(null);
  const builtRowsRef = useRef<string[]>([]);
  const [blankFill] = useState(() => new BlankFillTracker());
  const builtKindRef = useRef<Kind>('mono');
  const sampleImagesRef = useRef(new WeakSet<HTMLImageElement | ImageBitmap>());
  const [warning, setWarning] = useState('');
  const [detectedRows, setDetectedRows] = useState<number | null>(null);
  const [report, setReport] = useState<GlyphReport[]>([]);
  const [editIdx, setEditIdx] = useState<number | null>(null);
  const [editTurd, setEditTurd] = useState(2);
  const [editLeft, setEditLeft] = useState(0);
  const [editRight, setEditRight] = useState(0);
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState('');
  const [preset, setPreset] = useState<'glyph' | 'logo' | 'sketch'>('glyph');
  const [colorOpts, setColorOpts] = useState<ColorOpts>(DEFAULT_COLOR_OPTS);
  // Fine-detail supersampled tracing. Auto-enabled for an under-resolved sheet
  // (a GPT image leaves ~80-160px rows whose outlines trace lumpy) unless the
  // user has touched the toggle; a hi-res sheet is a no-op by construction.
  // The auto decision rides a ref so the build that follows the drop sees it
  // (state set mid-drop is stale for the same tick, the variation-ref pattern).
  const [fineDetail, setFineDetail] = useState(false);
  const [fineTouched, setFineTouched] = useState(false);
  const fineAutoRef = useRef(false);
  // letter spacing: 0 = measured from the letterforms, 1-12 = percent of UPM per side.
  const [spacing, setSpacing] = useState(0);
  // flourish overhang: advances from the dense letter body, thin tails
  // overhang the neighbor (negative bearings). Mono only. Default ON: it is a
  // no-op for letters without thin tails, and the people who need it (script
  // sheets) never find an advanced toggle; the toggle is the off switch.
  const [trimFlourishes, setTrimFlourishes] = useState(true);
  // connected cursive: place each letter by its connection plugs so the strokes
  // join. Mono only, off until explicitly enabled; replaces flourish overhang,
  // spacing, and italic when on.
  const [connect, setConnect] = useState(false);
  const [smoothJoins, setSmoothJoins] = useState<boolean | undefined>(undefined);
  // seam joins (ADR 0048, PARKED): the warp-based alternates failed the judge
  // panel twice (eyelets/pigtails lowering through the entry; needle whiskers
  // and cracks truncating at the seam), so the feature has NO user surface and
  // fires only on the test hook below — the e2e suite keeps the banked
  // machinery gated until the stroke-model rework (ADR 0049) replaces the warp.
  // synthetic italic: the engine shears -14° and writes the italic metadata when
  // the build style says "Italic". Mono only for now (the color path is separate).
  const [italic, setItalic] = useState(false);
  // natural variation: trace 2-3 sheets of the SAME hand and cycle a repeated
  // letter through them (GSUB calt), so the type reads handwritten instead of
  // typeset. Mono only, mutually exclusive with connect. The base sheet is the
  // main drop; the extra sheets live in variationImgsRef (kept off React state so
  // the run() closure reads the latest without a re-render dependency).
  const [naturalVariation, setNaturalVariation] = useState(false);
  const naturalVariationRef = useRef(false);
  const updateNaturalVariation = (on: boolean) => {
    naturalVariationRef.current = on;
    setNaturalVariation(on);
  };
  const variationImgsRef = useRef<(HTMLImageElement | ImageBitmap | null)[]>([null, null]);
  // Associate exact uploads with decoded images; the successful build snapshots
  // only the files it actually used, even if variation slots change afterward.
  const sourceFilesRef = useRef(new WeakMap<HTMLImageElement | ImageBitmap, File>());
  const builtSourceFilesRef = useRef<File[]>([]);
  const builtSupplementFileRef = useRef<File | undefined>(undefined);
  const [variationNames, setVariationNames] = useState<(string | null)[]>([null, null]);
  const supplementImgRef = useRef<HTMLImageElement | ImageBitmap | null>(null);
  const supplementFileRef = useRef<HTMLInputElement>(null);
  const [supplementName, setSupplementName] = useState<string | null>(null);
  const [supplementCharset, setSupplementCharset] = useState(EXTENDED_LATIN_ROWS.join('\n'));
  const supplementCharsetRef = useRef(supplementCharset);
  const supplementCharsetEdited = useRef(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const dropRef = useRef<HTMLDivElement>(null);
  // the build readout / result column, scrolled into view on a phone when a build
  // starts so the most important feedback is not stranded below the input column
  const readoutRef = useRef<HTMLDivElement>(null);
  const lastImgRef = useRef<HTMLImageElement | ImageBitmap | null>(null);
  // the live preview face + its blob URL, so each new build/edit tears down the last
  const previewRef = useRef<{ face: FontFace; url: string } | null>(null);
  // the source sheet + detected geometry, drawn back so the user can confirm the cut
  const [sheet, setSheet] = useState<{ url: string; w: number; h: number; rawW: number; rawH: number; geom: SheetGeometry; signals: SheetSignals | null } | null>(null);
  const [sheetUsedReader, setSheetUsedReader] = useState(false);
  const [guessContradictionAlert, setGuessContradictionAlert] = useState('');
  const sheetUsedReaderRef = useRef(false);
  const updateSheetUsedReader = (used: boolean) => {
    sheetUsedReaderRef.current = used;
    setSheetUsedReader(used);
  };
  // small render of the built-in sample sheet, shown in the "what works" hint
  const [sampleThumb, setSampleThumb] = useState('');
  const sheetImgRef = useRef<HTMLImageElement | ImageBitmap | null>(null);
  // mono per-row slicing: diagnostics + which row (if any) is being re-sliced
  const [monoSheets, setMonoSheets] = useState<{ label: string; rows: MonoRowInfo[] }[]>([]);
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [rowErr, setRowErr] = useState('');
  const [rowSlicerSel, setRowSlicerSel] = useState<Record<string, SlicerKind>>({});
  const traceOpts = { ...TRACE_PRESETS[preset], fineDetail };
  const isColor = kind !== 'mono';
  const parsedCharset = parseCharset(charsetText);
  const detectedRowsForMapping = sheet ? sheetRowCount(sheet.geom.rows.map(r => [r.y0, r.y1]), parsedCharset) : undefined;
  const mappingErrors = mappingProblems(parsedCharset, detectedRowsForMapping);
  // The review grid's picture row for each line of the list (ADR 0107), and the
  // last one that worked on this sheet, kept while a row is half filled.
  const lastPairingRef = useRef<{ sheet: unknown; rows: PictureRow[] } | null>(null);
  const pairedRows = sheet
    ? pairRowsWithLines(sheet.geom.rows, parsedCharset, lastPairingRef.current?.sheet === sheet ? lastPairingRef.current.rows : null)
    : null;
  if (sheet && pairedRows) lastPairingRef.current = { sheet, rows: pairedRows };
  // A blank the visitor can type into: one in a row whose pictures match its line.
  const hasBlankBox = !!pairedRows?.some((row, ri) =>
    parsedCharset[ri].includes(UNASSIGNED_CHAR) && Array.from(parsedCharset[ri]).length === row.cells.length);
  // The review grid opens by itself once per sheet, then stays as the visitor
  // leaves it until another sheet is loaded.
  const [reviewGrid, setReviewGrid] = useState<{ sheet: unknown; open: boolean } | null>(null);
  if (sheet && reviewGrid?.sheet !== sheet && (hasBlankBox || shortRowCharset(sheet.geom.rows.map((r) => r.cells.length)))) {
    setReviewGrid({ sheet, open: true });
  }
  const gridOpen = !!sheet && reviewGrid?.sheet === sheet && reviewGrid.open;
  const gridRef = useRef<HTMLDetailsElement>(null);
  const buildButtonRef = useRef<HTMLButtonElement>(null);
  const hasVariation = !isColor && naturalVariation && variationNames.some(Boolean);
  const hasSupplement = !isColor && !!supplementName;
  const currentBlankPlan = !isColor && !hasVariation && !hasSupplement && sheetUsedReader
    ? blankBuildPlan(parsedCharset, detectedRowsForMapping)
    : { allowed: false, named: 0, blank: 0 };
  const mappingChanged = kind !== builtKindRef.current || JSON.stringify(parsedCharset) !== JSON.stringify(builtRowsRef.current);
  const publishBlocked = phase !== 'done' || editBusy || rowBusy !== null || !mappingConfirmed || mappingChanged ||
    mappingErrors.length > 0 || !fontChecks || fontChecks.missing.length > 0 || fontChecks.spacing.length > 0;

  const stages = isColor ? COLOR_STAGES : MONO_STAGES;
  // Row-shape charset match (ADR 0083): when the sheet's rows and shapes per
  // row do not fit the charset in the box but do fit a layout fonthead knows,
  // offer that layout. Mono only: color geometry is forced to the armed row
  // count and drop shadows skew its cell counts.
  const layoutSuggestion = !isColor && sheet ? suggestCharsetLayout(sheet.geom.rows.map((r) => r.cells.length), parseCharset(charsetText)) : null;
  const showLayoutPrompt = !!layoutSuggestion && !(keptCharset?.sheet === sheet && keptCharset.lines === layoutSuggestion.lines.join('\n'));
  // Plain advice when the loaded sheet looks like a screenshot, is very small,
  // or has rows with far fewer shapes than characters (ADR 0084). Shown beside
  // the sheet; it never holds a build.
  const sheetAdvice = sheet
    ? uploadAdvice({ signals: sheet.signals, cellsPerRow: sheet.geom.rows.map((r) => r.cells.length), charLines: parseCharset(charsetText), layoutSuggested: showLayoutPrompt })
    : [];
  const flaggedCount = report.filter((g) => g.status !== 'ok' || g.flags.length > 0).length;

  // Once the island hydrates, hide the server-rendered skeleton so the real
  // maker takes over (the skeleton covers the pre-hydration / no-JS window).
  useEffect(() => {
    const sk = document.getElementById('maker-skeleton');
    if (sk) sk.hidden = true;
    track('make_view');
  }, []);

  // Render the built-in sample sheet small for the "what works" hint, in the
  // same face the sample build uses. A failure just leaves the hint text-only.
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        await (document as any).fonts.load('700 130px "Anton"');
      } catch {
        /* fall back to system font */
      }
      try {
        const full = isColor ? makeColorSampleSheet() : makeSampleSheet();
        const c = document.createElement('canvas');
        c.width = 360;
        c.height = Math.round((full.height / full.width) * 360);
        const cx = c.getContext('2d');
        if (!cx) return;
        cx.drawImage(full, 0, 0, c.width, c.height);
        if (live) setSampleThumb(c.toDataURL('image/png'));
      } catch {
        /* the hint text still stands on its own */
      }
    })();
    return () => {
      live = false;
    };
  }, [isColor]);

  useEffect(() => {
    const sync = () => {
      if (supplementImgRef.current || supplementCharsetEdited.current) return;
      const rows = readArmedCharset('fh-gen-charset-supplement');
      if (rows) {
        supplementCharsetRef.current = rows.join('\n');
        setSupplementCharset(supplementCharsetRef.current);
      }
    };
    sync();
    window.addEventListener('fh-supplement-charset', sync);
    return () => window.removeEventListener('fh-supplement-charset', sync);
  }, []);

  // Escape closes the per-glyph editor, mirroring the site's dialogs.
  useEffect(() => {
    if (editIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setEditIdx(null);
        setEditErr('');
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [editIdx]);

  // What the bug report sends along (ADR 0060): the maker's own state, so the
  // person never has to explain their settings. Keys must match bugreport.ts.
  function bugContext(): Record<string, unknown> {
    return {
      where: 'maker',
      phase,
      stage: stages[stageIdx]?.key,
      kind,
      error: error || undefined,
      errorClass: error ? classifyBuildError(error) : undefined,
      warning: warning || undefined,
      preset,
      fineDetail,
      spacing,
      trimFlourishes,
      connect,
      italic,
      naturalVariation,
      charsetLines: charsetText.split('\n').filter((l) => l.trim()).length,
      detectedRows: detectedRows ?? undefined,
      glyphCount,
      flaggedCount,
      sheetW: sheet?.rawW ?? sheet?.w,
      sheetH: sheet?.rawH ?? sheet?.h,
      userAgent: navigator.userAgent,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      dpr: window.devicePixelRatio,
    };
  }

  // The sheet for a bug report, only when the person opts in: the source image
  // flattened onto white (JPEG has no alpha) and capped at 2400px on the long
  // side, which keeps enough detail to reproduce a bad trace at a modest size.
  async function bugSheet(): Promise<Blob | null> {
    const img = sheetImgRef.current;
    if (!img) return null;
    const iw = (img as HTMLImageElement).naturalWidth ?? (img as ImageBitmap).width;
    const ih = (img as HTMLImageElement).naturalHeight ?? (img as ImageBitmap).height;
    const scale = Math.min(1, 2400 / Math.max(iw, ih));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(iw * scale));
    c.height = Math.max(1, Math.round(ih * scale));
    const cx = c.getContext('2d');
    if (!cx) return null;
    cx.fillStyle = '#fff';
    cx.fillRect(0, 0, c.width, c.height);
    cx.drawImage(img as CanvasImageSource, 0, 0, c.width, c.height);
    return new Promise((resolve) => c.toBlob((b) => resolve(b), 'image/jpeg', 0.9));
  }

  const setStage = (i: number, msg: string) => {
    setStageIdx((cur) => (i > cur ? i : cur));
    setLog(msg);
  };

  // Draw the source sheet back at a small size and detect its row/cell geometry,
  // so the user can see the layout the maker found. Best-effort: a failure here
  // never blocks the build. Skipped when the image hasn't changed (e.g. rebuild).
  function captureSheet(img: HTMLImageElement | ImageBitmap) {
    if (sheetImgRef.current === img) return;
    sheetImgRef.current = img;
    try {
      const iw = (img as HTMLImageElement).naturalWidth ?? (img as ImageBitmap).width;
      const ih = (img as HTMLImageElement).naturalHeight ?? (img as ImageBitmap).height;
      const scale = Math.min(1, 520 / iw);
      const cw = Math.max(1, Math.round(iw * scale));
      const ch = Math.max(1, Math.round(ih * scale));
      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      const cx = c.getContext('2d');
      if (!cx) return;
      cx.drawImage(img as CanvasImageSource, 0, 0, cw, ch);
      const url = c.toDataURL('image/jpeg', 0.82);
      let signals: SheetSignals | null = null;
      try {
        const px = cx.getImageData(0, 0, cw, ch).data;
        signals = { width: iw, height: ih, flatBandShare: flatBandShare(rgbaToGray(px, cw, ch), cw, ch) };
      } catch {
        /* advice is optional */
      }
      const armed = readArmedCharset();
      const geom = detectGeometry(img, isColor, isColor && armed ? armed.length : 0);
      setSheet({ url, w: geom.w, h: geom.h, rawW: iw, rawH: ih, geom, signals });
    } catch {
      /* overlay is a nicety, not a gate */
    }
  }

  function recordFailure(message: string, source: 'sample' | 'upload' | 'unknown') {
    setError(message);
    setPhase('error');
    track('build_fail', classifyBuildError(message), source, { kind, message: buildFailureMessage(message) });
  }

  async function run(
    getImage: () => Promise<HTMLImageElement | ImageBitmap>,
    charLinesOverride?: string[],
    override?: { safeSpacing?: boolean; source?: 'sample'; detectedRows?: number },
  ) {
    buildBusyRef.current = true;
    const buildSource = override?.source ?? buildSourceRef.current;
    setPhase('working');
    // on a phone the result column stacks below the whole input column, so the
    // live readout is off-screen exactly when it updates: pull it into view.
    if (typeof window !== 'undefined' && window.innerWidth <= 920) {
      requestAnimationFrame(() => readoutRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    }
    setResult(null);
    setMappingConfirmed(false);
    setFontChecks(null);
    setBuiltBlankInfo(null);
    setKnownSample(false);
    setStageIdx(-1);
    setError('');
    setWarning('');
    setGuessContradictionAlert('');
    setDetectedRows(null);
    setPreviewFam('');
    setPublishedId(null);
    setPublishErr('');
    setColrStatus('');
    setReport([]);
    setEditIdx(null);
    setMonoSheets([]);
    setTraceSummary('');
    setRowSlicerSel({});
    setRowErr('');
    const rows = charLinesOverride ?? parseCharset(charsetText);
    const t0 = performance.now();
    const fam = family.trim() || 'Handmade';
    const buildSpacing = override?.safeSpacing ? 4 : spacing;
    const buildTrim = override?.safeSpacing ? false : trimFlourishes;
    let useSupplement = !isColor && !!supplementImgRef.current;
    const useVariationAtStart = !isColor && naturalVariationRef.current && variationImgsRef.current.some(Boolean);
    const detectedForRun = override?.detectedRows ?? (sheet ? sheetRowCount(sheet.geom.rows.map(r => [r.y0, r.y1]), rows) : undefined);
    const runBlankPlan = !isColor && !useSupplement && !useVariationAtStart && sheetUsedReaderRef.current
      ? blankBuildPlan(rows, detectedForRun)
      : { allowed: false, named: 0, blank: 0 };
    try {
      const errors = mappingProblems(rows);
      if (errors.length && !runBlankPlan.allowed) throw new Error(errors.join(' '));
      if (useSupplement && connect) throw new Error('Turn off connected cursive to use an accents sheet.');
      let res: FontResult;
      let count = 0;
      let colr = '';
      let warn = '';
      let rep: GlyphReport[] = [];
      let variantSheetCount = 0;
      let retraces: Partial<ReturnType<typeof retraceSummary>> = {};
      const buildSources: File[] = [];
      let buildSupplement: File | undefined;
      let sample = false;
      if (isColor) {
        await waitForColorEngine();
        const img = await getImage();
        sample = sampleImagesRef.current.has(img);
        const source = sourceFilesRef.current.get(img);
        if (source) buildSources.push(source);
        lastImgRef.current = img;
        captureSheet(img);
        setStage(0, 'reading the sheet');
        const cres = await buildColorFontFromImage(img, kind as ColorMode, fam, rows, { ...colorOpts, fineDetail, spacingPct: buildSpacing }, (step, message) =>
          setStage(COLOR_STEP_STAGE[step] ?? 1, message),
        );
        res = { otf: cres.otf, woff2: cres.woff2 };
        count = cres.charCount;
        colr = cres.colrStatus;
        setColrStatus(colr);
        warn = cres.rowWarning || (cres.glowWarning ? 'several letters look filled in (counters lost). Check the result, or raise the threshold.' : '');
        rep = cres.report || [];
        const degrade = colorBuildWarnings(cres.colrStatus, !!cres.woff2Failed);
        warn = [warn, ...degrade].filter(Boolean).join(' ');
        // color verification hook (harmless, mirrors __lastBuild): the corpus
        // gates colrStatus, row alignment, and the confidence-flag budget
        const flagCounts: Record<string, number> = {};
        for (const r of rep) for (const f of r.flags) flagCounts[f] = (flagCounts[f] ?? 0) + 1;
        (window as any).__lastColor = {
          colrStatus: cres.colrStatus,
          rowWarning: cres.rowWarning || '',
          glowWarning: !!cres.glowWarning,
          flags: flagCounts,
          warnings: degrade,
        };
      } else {
        await waitForEngine();
        const img = await getImage();
        sample = sampleImagesRef.current.has(img);
        const source = sourceFilesRef.current.get(img);
        if (source) buildSources.push(source);
        lastImgRef.current = img;
        captureSheet(img);
        // the auto decision from the drop (ref, current for this build) unless
        // the user has taken the toggle over
        const effTraceOpts = { ...traceOpts, fineDetail: fineTouched ? traceOpts.fineDetail : traceOpts.fineDetail || fineAutoRef.current };
        const useConnect = connect;
        const useVariation = naturalVariationRef.current && variationImgsRef.current.some(Boolean);
        const sheetCount = 1 + (useVariation ? variationImgsRef.current.filter(Boolean).length : 0) + Number(useSupplement);
        const trace = await traceSheet(img, rows, effTraceOpts, (step, message) =>
          setStage(STEP_STAGE[step] ?? 2, `sheet 1/${sheetCount} · ${message}`),
        );
        setDetectedRows(trace.detectedRows);
        if (!trace.glyphs.length) throw new Error('no glyphs traced. Try a cleaner sheet (dark letters on white).');
        count = trace.glyphs.length;
        warn = trace.rowWarning;
        rep = trace.report;
        const sheetRows = [{ label: 'Sheet 1 · base alphabet', rows: trace.rows }];
        let tracedRows = trace.rows.length;
        let tracedDrawings = trace.glyphs.length;
        // natural variation: trace each extra sheet against the SAME charset and
        // merge into one glyph list (bases + .cv01/.cv02) before building, so a
        // repeated letter cycles through its variants. Driven by naturalVariationRef
        // so both one-shot multi-file drops and turning the toggle off take effect
        // immediately without stale state closures.
        let glyphsForBuild = trace.glyphs;
        if (useVariation) {
          const variantSheets: Glyph[][] = [];
          let tracingSheet = 1;
          for (const [slot, vimg] of variationImgsRef.current.entries()) {
            if (!vimg) continue;
            tracingSheet++;
            // If a second dropped sheet is actually an Extended Latin accents
            // supplement (7 rows of 17-18 accented letters + 7 floating mark
            // bands = 14 bands), promote it into the accents slot automatically
            // instead of failing with a 14-vs-7 variation row mismatch.
            if (!useSupplement && !useConnect && isExtendedLatinSheet(vimg, effTraceOpts, rows)) {
              supplementImgRef.current = vimg;
              variationImgsRef.current[slot] = null;
              const promotedName = variationNames[slot] ?? 'accents-sheet';
              setSupplementName(promotedName);
              setVariationNames((prev) => {
                const next = [...prev];
                next[slot] = null;
                return next;
              });
              if (!variationImgsRef.current.some(Boolean)) {
                updateNaturalVariation(false);
              }
              if (!supplementCharsetEdited.current) {
                const armedSupp = readArmedCharset('fh-gen-charset-supplement');
                supplementCharsetRef.current = (armedSupp ?? EXTENDED_LATIN_ROWS).join('\n');
                setSupplementCharset(supplementCharsetRef.current);
              }
              useSupplement = true;
              warn = [warn, 'Detected an Extended Latin accents sheet in variation and moved it to the accents slot so all accented characters are included.'].filter(Boolean).join(' ');
              continue;
            }
            let vtrace = await traceSheet(vimg, rows, effTraceOpts, (_step, message) =>
              setStage(2, `sheet ${tracingSheet}/${sheetCount} · ${message}`), 'variation');
            let usedGlyphs = vtrace.glyphs;
            if (vtrace.detectedRows !== rows.length) {
              if (vtrace.glyphs.length) popLastVariantSheet();
              const vgeom = detectGeometry(vimg, false);
              const plan = variationRowPlan(slot, vtrace.detectedRows, rows, guessCharsetFromRows(vgeom.rows.map((r) => r.cells.length)));
              if (plan.kind === 'skip') {
                // a different layout (often a sheet left in a slot from an earlier
                // font): build without it and say so, instead of failing the base
                warn = [warn, plan.warning].filter(Boolean).join(' ');
                continue;
              }
              if (plan.kind === 'shared') {
                vtrace = await traceSheet(vimg, plan.lines, effTraceOpts, (_step, message) =>
                  setStage(2, `sheet ${tracingSheet}/${sheetCount} · ${message}`), 'variation');
                const allowedChars = new Set(plan.sharedLines.flatMap((line) => Array.from(line)));
                usedGlyphs = vtrace.glyphs.filter((g) => allowedChars.has(g.char));
                warn = [
                  warn,
                  `Variation sheet ${slot + 2} has ${vtrace.detectedRows} rows (${rows.length} on base); used its ${plan.sharedLines.length} matching rows.`,
                ].filter(Boolean).join(' ');
              }
            }
            tracedRows += vtrace.rows.length;
            tracedDrawings += usedGlyphs.length;
            if (usedGlyphs.length) {
              variantSheets.push(matchVariantSheetScale(trace.glyphs, usedGlyphs));
              sheetRows.push({ label: `Sheet ${sheetRows.length + 1} · variation`, rows: vtrace.rows });
              const source = sourceFilesRef.current.get(vimg);
              if (source) buildSources.push(source);
            }
          }
          if (variantSheets.length) {
            glyphsForBuild = mergeVariantSheets([trace.glyphs, ...variantSheets]);
            variantSheetCount = variantSheets.length;
          }
        }
        if (useSupplement) {
          buildSupplement = sourceFilesRef.current.get(supplementImgRef.current!);
          const supplementRows = parseCharset(supplementCharsetRef.current);
          if (!supplementRows.length) throw new Error('Add at least one row to the accents charset.');
          if (supplementRows.some((l) => l.includes(UNASSIGNED_CHAR))) {
            throw new Error('Replace each □ with the character shown in that cell.');
          }
          const extra = await traceSheet(supplementImgRef.current!, supplementRows, effTraceOpts, (_step, message) =>
            setStage(2, `sheet ${sheetCount}/${sheetCount} · accents · ${message}`), 'supplement');
          if (!extra.glyphs.length) throw new Error('No glyphs traced on the accents sheet. Try dark letters on white.');
          const baseChars = new Set(trace.glyphs.map(g => g.char));
          glyphsForBuild = mergeSupplementSheet(glyphsForBuild, matchSupplementSize(trace.glyphs, extra.glyphs));
          count = glyphsForBuild.filter(g => !g.variantSuffix).length;
          rep = [...rep, ...extra.report.filter(g => !baseChars.has(g.char))];
          warn = [warn, extra.rowWarning && `Accents sheet: ${extra.rowWarning}`].filter(Boolean).join(' ');
          tracedRows += extra.rows.length;
          tracedDrawings += extra.glyphs.length;
          sheetRows.push({ label: `Sheet ${sheetRows.length + 1} · accents`, rows: extra.rows });
        }
        const activeSheetCount = sheetRows.length;
        retraces = retraceSummary(glyphsForBuild);
        setMonoSheets(sheetRows);
        setTraceSummary(`${tracedRows} rows · ${tracedDrawings} drawings · ${activeSheetCount} ${activeSheetCount === 1 ? 'sheet' : 'sheets'}`);
        res = await buildFont(
          glyphsForBuild,
          {
            family: fam,
            style: italic && !useConnect ? 'Italic' : 'Regular',
            formats: ['otf', 'ttf', 'woff2'],
            spacingPct: buildSpacing,
            trimFlourishes: useConnect ? false : buildTrim,
            connect: useConnect,
            smoothJoins: useConnect && smoothJoins,
            naturalVariation: variantSheetCount > 0,
            seamAlternates: typeof localStorage !== 'undefined' && localStorage.getItem('fh-test-seam-alts') === '1',
          },
          (step, message) => setStage(STEP_STAGE[step] ?? 3, `${step} · ${message}`),
        );
      }
      if (warn) setWarning(warn);
      const excludedForCheck = [
        ...rep.filter(g => g.status === 'excluded').map(g => g.char),
        ...(runBlankPlan.allowed ? [UNASSIGNED_CHAR] : []),
      ];
      const checks = inspectBuiltFont(res.otf!, rows, !isColor && (connect || italic), excludedForCheck, res.lean !== undefined);
      const trustedSample = sample && JSON.stringify(rows) === JSON.stringify(SAMPLE_CHAR_LINES);
      builtRowsRef.current = rows.slice();
      builtKindRef.current = kind;
      setFontChecks(checks);
      setBuiltBlankInfo(runBlankPlan.allowed ? { named: runBlankPlan.named, blank: runBlankPlan.blank } : null);
      setKnownSample(trustedSample);
      setMappingConfirmed(trustedSample);
      setReport(rep);
      setGlyphCount(count);
      setBuiltVariantCount(variantSheetCount);
      setStageIdx(stages.length);
      setResult(res);
      builtSourceFilesRef.current = buildSources;
      builtSupplementFileRef.current = buildSupplement;
      setElapsed((performance.now() - t0) / 1000);
      // verification hook (harmless)
      (window as any).__lastBuild = {
        kind,
        glyphCount: count,
        colrStatus: isColor ? colr : 'n/a',
        otf: res.otf?.length ?? 0,
        ttf: res.ttf?.length ?? 0,
        woff2: res.woff2?.length ?? 0,
        variants: variantSheetCount,
        supplement: useSupplement,
        ...retraces,
      };
      // live preview from the built woff2 (fall back to otf); COLR renders in color
      const previewBytes = res.woff2 || res.otf;
      if (previewBytes) {
        const pf = await loadPreviewFont(previewBytes as Uint8Array);
        setPreviewFam(pf);
        setPreviewText(fam);
      }
      setPhase('done');
      const fitScript = !isColor && !!(window as unknown as { __lastTrim?: { script?: boolean } }).__lastTrim?.script;
      track('build_ok', `${kind}${useSupplement ? '+accents' : fitScript ? '+script' : ''}`, buildSource);
      if (runBlankPlan.allowed) track('blank_build');
      for (const { event, meta } of blankFill.built(rows)) track(event, meta);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      recordFailure(msg, buildSource);
    } finally {
      buildBusyRef.current = false;
    }
  }

  async function publish() {
    if (buildBusyRef.current) return;
    if (!result?.otf || !result?.woff2 || publishBlocked) return;
    setPublishing(true);
    setPublishErr('');
    try {
      const fd = new FormData();
      fd.set('name', family.trim() || 'Handmade');
      fd.set('specimenWord', specimenWord.trim());
      fd.set('visibility', visibility);
      fd.set('license', license);
      fd.set('glyphCount', String(glyphCount));
      fd.set('treat', kind === 'mono' ? 'normal' : kind);
      fd.set('charset', builtRowsRef.current.join('\n'));
      fd.set('mappingConfirmed', 'true');
      fd.set('spacingChecked', 'true');
      fd.set('otf', new File([result.otf as BlobPart], 'font.otf', { type: 'font/otf' }));
      fd.set('woff2', new File([result.woff2 as BlobPart], 'font.woff2', { type: 'font/woff2' }));
      if (result.ttf) fd.set('ttf', new File([result.ttf as BlobPart], 'font.ttf', { type: 'font/ttf' }));
      for (const file of builtSourceFilesRef.current) fd.append('sourceSheets', file);
      if (builtSupplementFileRef.current) fd.set('supplementSheet', builtSupplementFileRef.current);
      // a per-font share card, rendered from the built font (best-effort)
      const cardText = specimenWord.trim() || family.trim() || 'Handmade';
      const card = previewFam ? await renderOgCard(cardText, previewFam) : null;
      if (card) fd.set('ogImage', new File([card], 'card.png', { type: 'image/png' }));
      const { data, error } = await actions.publishFont(fd);
      if (error) {
        setPublishErr(error.message || 'publish failed');
      } else if (data) {
        setPublishedId(data.id);
        track('publish_ok');
      }
    } catch (e) {
      setPublishErr(e instanceof Error ? e.message : 'publish failed');
    } finally {
      setPublishing(false);
    }
  }

  async function loadPreviewFont(bytes: Uint8Array): Promise<string> {
    // tear down the previous preview face + blob URL before adding a new one,
    // so repeated builds and per-glyph edits don't pile up fonts/URLs
    const prev = previewRef.current;
    if (prev) {
      try {
        (document as any).fonts.delete(prev.face);
      } catch {}
      URL.revokeObjectURL(prev.url);
    }
    const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
    const pf = `built-${Date.now()}`;
    const face = new FontFace(pf, `url(${url})`);
    await face.load();
    (document as any).fonts.add(face);
    previewRef.current = { face, url };
    return pf;
  }

  // Render a 1200x630 social card from the built font: the specimen word big in
  // its own face on the paper background, with fonthead chrome. Best-effort; a
  // failure just falls back to the generic og image. (A color COLR font renders
  // as its monochrome silhouette here, since a 2D canvas ignores COLR layers.)
  async function renderOgCard(text: string, fam: string): Promise<Blob | null> {
    try {
      const W = 1200;
      const H = 630;
      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      const ctx = c.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      // the specimen word, shrunk to fit a safe width
      ctx.fillStyle = '#15140f';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const maxW = W - 180;
      let size = 240;
      const widthAt = (s: number) => {
        ctx.font = `${s}px '${fam}', sans-serif`;
        return ctx.measureText(text).width;
      };
      while (size > 56 && widthAt(size) > maxW) size -= 6;
      ctx.font = `${size}px '${fam}', sans-serif`;
      ctx.fillText(text, W / 2, H / 2);
      // chrome: the wordmark top-left
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.font = "700 30px 'JetBrains Mono', ui-monospace, monospace";
      ctx.fillStyle = '#15140f';
      ctx.fillText('fonthead', 64, 88);
      ctx.fillStyle = '#d4342a';
      ctx.fillText('.dev', 64 + ctx.measureText('fonthead').width, 88);
      // footer note, centered
      ctx.textAlign = 'center';
      ctx.fillStyle = '#75726a';
      ctx.font = "22px 'JetBrains Mono', ui-monospace, monospace";
      ctx.fillText('made on fonthead.dev', W / 2, H - 56);
      return await new Promise<Blob | null>((res) => c.toBlob((b) => res(b), 'image/png'));
    } catch {
      return null;
    }
  }

  function openEditor(i: number) {
    setEditIdx(i);
    setEditLeft(0);
    setEditRight(0);
    setEditTurd(2);
    setEditErr('');
  }

  async function applyEdit(action: EditAction) {
    if (editIdx == null) return;
    setEditBusy(true);
    setEditErr('');
    try {
      const params =
        action === 'exclude'
          ? { excluded: report[editIdx]?.status !== 'excluded' }
          : action === 'reslice'
            ? { left: editLeft, right: editRight, turd: editTurd }
            : { turd: editTurd };
      const cres = await editColorGlyph(action, editIdx, params);
      setFontChecks(inspectBuiltFont(cres.otf, builtRowsRef.current, false, (cres.report || []).filter(g => g.status === 'excluded').map(g => g.char)));
      setMappingConfirmed(false);
      setKnownSample(false);
      setPublishedId(null);
      setResult({ otf: cres.otf, woff2: cres.woff2 });
      setReport(cres.report || []);
      setColrStatus(cres.colrStatus);
      setGlyphCount(cres.charCount);
      const degrade = colorBuildWarnings(cres.colrStatus, !!cres.woff2Failed);
      const warn = degrade.filter(Boolean).join(' ');
      if (warn) setWarning(warn);
      const bytes = cres.woff2 || cres.otf;
      if (bytes) setPreviewFam(await loadPreviewFont(bytes));
      (window as any).__lastBuild = {
        kind,
        glyphCount: cres.charCount,
        colrStatus: cres.colrStatus,
        otf: cres.otf?.length ?? 0,
        ttf: 0,
        woff2: cres.woff2?.length ?? 0,
      };
      const flagCounts: Record<string, number> = {};
      for (const r of cres.report || []) for (const f of r.flags) flagCounts[f] = (flagCounts[f] ?? 0) + 1;
      (window as any).__lastColor = {
        colrStatus: cres.colrStatus,
        rowWarning: cres.rowWarning || '',
        glowWarning: !!cres.glowWarning,
        flags: flagCounts,
        warnings: degrade,
      };
    } catch (e) {
      // the session rolled back; keep the prior result and tell the user why
      setEditErr(e instanceof Error ? e.message : 'edit failed');
    } finally {
      setEditBusy(false);
    }
  }

  // mono: re-slice one row with a chosen slicer and rebuild the font
  async function applyRowEdit(sheetIndex: number, rowIndex: number, slicer: SlicerKind) {
    if (buildBusyRef.current) return;
    buildBusyRef.current = true;
    setRowBusy(`${sheetIndex}:${rowIndex}`);
    setRowErr('');
    try {
      const r = await editMonoRow(rowIndex, slicer, family, traceOpts, spacing, connect ? false : trimFlourishes, connect, undefined, undefined, connect && smoothJoins, italic && !connect ? 'Italic' : 'Regular', sheetIndex);
      setFontChecks(inspectBuiltFont(r.result.otf!, builtRowsRef.current, connect || italic, builtBlankInfo ? [UNASSIGNED_CHAR] : [], r.result.lean !== undefined));
      setMappingConfirmed(false);
      setKnownSample(false);
      setPublishedId(null);
      setResult(r.result);
      setReport(r.report);
      setGlyphCount(r.glyphCount);
      setBuiltVariantCount(r.variants);
      const updatedSheets = monoSheets.map((sheet, i) => i === sheetIndex ? { ...sheet, rows: r.rows } : sheet);
      setMonoSheets(updatedSheets);
      setTraceSummary(`${updatedSheets.reduce((n, sheet) => n + sheet.rows.length, 0)} rows · ${updatedSheets.reduce((n, sheet) => n + sheet.rows.reduce((count, row) => count + row.glyphCount, 0), 0)} drawings · ${updatedSheets.length} ${updatedSheets.length === 1 ? 'sheet' : 'sheets'}`);
      const bytes = r.result.woff2 || r.result.otf;
      if (bytes) setPreviewFam(await loadPreviewFont(bytes as Uint8Array));
      (window as any).__lastBuild = {
        kind,
        glyphCount: r.glyphCount,
        colrStatus: 'n/a',
        otf: r.result.otf?.length ?? 0,
        ttf: r.result.ttf?.length ?? 0,
        woff2: r.result.woff2?.length ?? 0,
        variants: r.variants,
        retraced: r.retraced,
        retracedBy: r.retracedBy,
      };
    } catch (e) {
      // the row rolled back; keep the prior font and say why
      setRowErr(e instanceof Error ? e.message : 're-slice failed');
    } finally {
      buildBusyRef.current = false;
      setRowBusy(null);
    }
  }

  const onSample = () => {
    if (buildBusyRef.current) return;
    track('sample_try');
    updateSheetUsedReader(false);
    setGuessContradictionAlert('');
    setMappingNotice('');
    variationImgsRef.current = [null, null];
    setVariationNames([null, null]);
    updateNaturalVariation(false);
    setEditIdx(null);
    setCharsetText(SAMPLE_CHAR_LINES.join('\n')); // the sample is exactly these 3 rows
    blankFill.start(null);
    run(async () => {
      try {
        await (document as any).fonts.load('700 130px "Anton"');
      } catch {
        /* fall back to system font */
      }
      const canvas = isColor ? makeColorSampleSheet() : makeSampleSheet();
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('sample sheet render failed');
      const file = new File([blob], 'sample-sheet.png', { type: 'image/png' });
      const img = await fileToImage(file);
      sourceFilesRef.current.set(img, file);
      sampleImagesRef.current.add(img);
      buildSourceRef.current = 'sample';
      return img;
    }, SAMPLE_CHAR_LINES, { source: 'sample' });
  };

  // Every edit of the list, typed in the text box or in the review grid.
  function editCharset(text: string) {
    setCharsetText(text);
    setGuessContradictionAlert('');
    setMappingConfirmed(false);
    setKnownSample(false);
  }

  function nameTheBlanks() {
    flushSync(() => setReviewGrid({ sheet, open: true }));
    const box = gridRef.current?.querySelector<HTMLInputElement>('[data-blank]');
    box?.scrollIntoView({ block: 'center' });
    box?.focus({ preventScroll: true });
  }

  function rebuild() {
    if (buildBusyRef.current) return;
    const img = lastImgRef.current;
    if (img) run(() => Promise.resolve(img));
  }

  // The maker accepted the row-shape suggestion: swap the charset and rebuild
  // the loaded sheet with it. This is the only path that applies a suggestion.
  function applySuggestedCharset(lines: string[], label: string) {
    if (buildBusyRef.current) return;
    setGuessContradictionAlert('');
    setCharsetText(lines.join('\n'));
    blankFill.replace(lines);
    setMappingNotice(`Charset set to ${label}. Check the letters against the sheet before publishing.`);
    setMappingConfirmed(false);
    setKnownSample(false);
    const img = lastImgRef.current;
    if (img) run(() => Promise.resolve(img), lines);
  }

  // The charset stashed by the generate block (make.astro) when a preset prompt
  // was used: the exact characters that preset told the AI to draw.
  function readArmedCharset(key = 'fh-gen-charset'): string[] | null {
    try {
      return parseArmedCharset(localStorage.getItem(key));
    } catch {
      return null;
    }
  }

  const onFile = async (file: File | undefined, source: 'file' | 'camera' = 'file') => {
    if (!file) return;
    updateSheetUsedReader(false);
    setGuessContradictionAlert('');
    setMappingConfirmed(false);
    setKnownSample(false);
    setFontChecks(null);
    setResult(null);
    setPublishedId(null);
    setPhase('working');
    track('sheet_drop', source);
    try {
      if (isColor) await waitForColorEngine();
      else await waitForEngine();
      const img = await fileToImage(file);
      sourceFilesRef.current.set(img, file);
      // If this sheet came from a generate preset, trace it against that preset's
      // exact charset (what the AI was asked to draw) instead of guessing the
      // characters from shapes. A mono sheet only uses it when the detected row
      // count matches; a COLOR sheet uses it regardless, because drop shadows
      // defeat the geometry probe's row count but the color build recovers the
      // rows from the expected count (shadow-stripped, profile-based).
      const armed = readArmedCharset();
      // a color sheet with a known layout: force that row count so the overlay
      // shows the right rows too (the gap detector under-counts shadowed rows)
      const shadowOn = typeof localStorage !== 'undefined' && localStorage.getItem('fh-test-reader-shadow') === '1';
      // Keep the black and white image for every mono upload, so the guarded
      // symbol check has ink to measure when the reader runs (ADR 0101). Whether
      // it runs is known only after the geometry, and keeping it costs no work.
      const geom = detectGeometry(img, isColor, isColor && armed ? armed.length : 0, shadowOn || !isColor);
      const cellsPerRow = geom.rows.map((r) => r.cells.length);
      // under-resolved sheet: supersample the trace (auto, unless the user has
      // touched the fine-detail toggle)
      const rowHs = geom.rows.map((r) => r.y1 - r.y0).sort((a, b) => a - b);
      const medRowH = rowHs.length ? rowHs[Math.floor(rowHs.length / 2)] : 0;
      fineAutoRef.current = medRowH > 0 && medRowH < AUTO_FINE_ROWH;
      if (!fineTouched && fineAutoRef.current !== fineDetail) setFineDetail(fineAutoRef.current);
      const guessDetail = guessCharsetDetail(cellsPerRow);
      const useArmed = !!(armed && (isColor || armed.length === cellsPerRow.length || armed.some(l => /[^\x00-\x7f]/.test(l))));
      const trust = evaluateGuessTrust(guessDetail.lines, guessDetail.bankGuessed, cellsPerRow);
      if (shadowOn) (window as unknown as { __readerShadow?: unknown }).__readerShadow = undefined;

      let activeImg: HTMLImageElement | ImageBitmap = img;
      let activeGeom = geom;
      let activeCellsPerRow = cellsPerRow;
      let charLines = useArmed ? armed! : guessDetail.lines;
      let readerUsed = false;
      let readerPaintedOutCount = 0;
      let guessGuardFired = false;
      const useVariationUpload = !isColor && naturalVariationRef.current && variationImgsRef.current.some(Boolean);
      const useSupplementUpload = !isColor && !!supplementImgRef.current;
      let shadowPayload: Record<string, unknown> | null = null;
      let shadowAccentInput: {
        grouped: ReturnType<typeof withMemberBands>;
        classified: ReturnType<typeof classifyRows>;
      } | null = null;

      const withReaderTimeout = <T,>(promise: Promise<T>, ms = 45_000): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('sheet reader timed out')), ms);
          promise.then(
            (v) => { clearTimeout(timer); resolve(v); },
            (e) => { clearTimeout(timer); reject(e); },
          );
        });

      const detectedBands = geom.rows.map((r) => ({ y0: r.y0, y1: r.y1, cells: r.cells.length }));
      // The shape of the ink in each cell of one detected row, for the guarded
      // symbol check. No ink kept means no shapes, and so no guarded names.
      const symbolShapesOf = (row: GroupedRow) => {
        const found = geom.rows.find((r) => r.y0 === row.y0 && r.y1 === row.y1);
        const ink = geom.ink;
        return found && ink ? found.cells.map(([x0, x1]) => measureGuardedCell(ink, x0, found.y0, x1, found.y1)) : [];
      };
      const cropBandsFor = (grouped: Array<{ y0: number; y1: number; cells: number }>) =>
        grouped.map((gb) => {
          let x0 = Infinity;
          let x1 = -Infinity;
          for (const r of geom.rows) {
            if (r.y0 < gb.y0 || r.y1 > gb.y1) continue;
            for (const [cx0, cx1] of r.cells) {
              if (cx0 < x0) x0 = cx0;
              if (cx1 > x1) x1 = cx1;
            }
          }
          return Number.isFinite(x0) && x1 > x0 ? { y0: gb.y0, y1: gb.y1, x0, x1 } : { y0: gb.y0, y1: gb.y1 };
        });

      // Live reader: only for mono uploads with no saved preset where today's
      // shape-based guess is not trusted. Any failure or safety-check mismatch
      // falls back silently to today's guess.
      if (!isColor && !useArmed && !trust.trusted) {
        track('reader_run');
        setStatusNote('Reading your sheet…');
        try {
          const outcome = await withReaderTimeout((async () => {
            const grouped = groupMarkBands(detectedBands);
            const { readSheetRows, paintOutWordsRows } = await import('../lib/sheet-reader');
            const { readings, loadMs, readMs } = await readSheetRows(img, cropBandsFor(grouped), geom.h, geom.w);
            const { classified, groupedRows } = markTitleBlock(
              classifyRows(grouped.map((b, idx) => ({ text: readings[idx]?.text ?? '', cells: b.cells }))),
              withMemberBands(grouped, detectedBands),
            );
            const readerCharset = classified
              .filter((r): r is { kind: 'known'; line: string } | { kind: 'unnamed'; line: string } => r.kind !== 'words')
              .map((r) => r.line);
            const merged = mergePlanWithGuess(classified, groupedRows.length, geom.rows.length, guessDetail.lines);
            const combinedCharset = merged.use === 'reader' ? merged.lines : guessDetail.lines;

            const contradiction =
              merged.use !== 'reader' && !useVariationUpload && !useSupplementUpload
                ? guessContradicted({
                    detectedRowCount: geom.rows.length,
                    groupedRows: grouped,
                    readings,
                    guessLines: guessDetail.lines,
                  })
                : null;

            const payload = shadowOn
              ? {
                  trusted: trust.trusted,
                  hasBlank: trust.hasBlank,
                  bankGuessed: trust.bankGuessed,
                  fitsRows: trust.fitsRows,
                  charset: readerCharset,
                  mergedUse: merged.use,
                  mergedCharset: combinedCharset,
                  wordsRows: merged.use === 'reader' ? merged.wordsRows : [],
                  combinedCharset,
                  combinedMappingProblems: mappingProblems(combinedCharset),
                  kinds: classified.map((r) => r.kind),
                  mappingProblems: mappingProblems(readerCharset),
                  texts: readings.map((r) => r.text),
                  scores: readings.map((r) => r.score),
                  detectedRowCount: geom.rows.length,
                  groupedRowCount: grouped.length,
                  guessGuard: contradiction,
                  loadMs,
                  readMs,
                }
              : null;
            if (shadowOn) shadowAccentInput = { grouped: groupedRows, classified };

            if (merged.use !== 'reader') return { payload, applied: null, contradiction };

            // Name qualifying symbol rows from their own reading, keeping a guarded
            // character only when its shape confirms it (ADR 0097, ADR 0100, ADR 0101).
            // With no ink every guarded character stays blank.
            const lines = nameSymbolRows({
              lines: merged.lines,
              classified,
              groupedRows,
              readings: readings.map((r) => ({ text: r.text, score: r.score })),
              shapesOf: symbolShapesOf,
            });

            if (merged.wordsRows.length > 0) {
              const wordsBandCount = merged.wordsRows.reduce((sum, wi) => {
                const gb = groupedRows[wi];
                if (!gb) return sum;
                return sum + geom.rows.filter((r) => r.y0 >= gb.y0 && r.y1 <= gb.y1).length;
              }, 0);
              const painted = await paintOutWordsRows(img, groupedRows, merged.wordsRows, geom.h, file.name);
              const newGeom = detectGeometry(painted.image, false);
              if (newGeom.rows.length !== geom.rows.length - wordsBandCount) {
                return { payload, applied: null, contradiction: null };
              }
              return {
                payload,
                applied: {
                  img: painted.image,
                  file: painted.file,
                  geom: newGeom,
                  cellsPerRow: newGeom.rows.map((r) => r.cells.length),
                  lines,
                  paintedOutCount: merged.wordsRows.length,
                },
                contradiction: null,
              };
            }

            return {
              payload,
              applied: {
                img,
                file: null as File | null,
                geom,
                cellsPerRow,
                lines,
                paintedOutCount: 0,
              },
              contradiction: null,
            };
          })(), 45_000);

          shadowPayload = outcome.payload;
          if (outcome.applied) {
            activeImg = outcome.applied.img;
            activeGeom = outcome.applied.geom;
            activeCellsPerRow = outcome.applied.cellsPerRow;
            if (outcome.applied.file) sourceFilesRef.current.set(outcome.applied.img, outcome.applied.file);
            charLines = outcome.applied.lines;
            readerUsed = true;
            readerPaintedOutCount = outcome.applied.paintedOutCount;
            track('reader_applied');
          } else if (outcome.contradiction?.contradicted) {
            guessGuardFired = true;
            setGuessContradictionAlert(GUESS_CONTRADICTED_ALERT);
          }
        } catch (err) {
          if (shadowOn) {
            shadowPayload = { error: err instanceof Error ? err.message : String(err) };
          }
        } finally {
          setStatusNote('');
        }
      }

      updateSheetUsedReader(readerUsed);
      setCharsetText(charLines.join('\n'));
      blankFill.start(charLines);
      buildSourceRef.current = 'upload';
      const shortRows = shortRowCharset(activeCellsPerRow);
      if (readerUsed) {
        const leftOut = readerPaintedOutCount > 0
          ? ` It left out ${readerPaintedOutCount} row${readerPaintedOutCount === 1 ? '' : 's'} of text that ${readerPaintedOutCount === 1 ? 'is' : 'are'} not characters.`
          : '';
        setMappingNotice(`Fonthead read your sheet and named the rows it recognised. Check the list against your sheet.${leftOut}`);
      } else {
        setMappingNotice(charLines.some((l) => l.includes(UNASSIGNED_CHAR)) && !shortRows
          ? 'Some characters on this sheet could not be named. Replace each □ in the list with the character drawn in that spot, then build.'
          : shortRows
            ? 'Short rows detected. Consecutive capitals are suggested. Check every row and replace each □ before building.'
            : 'The maker assigns keys by position. Check the original shapes against the suggested keys before publishing.');
      }
      lastImgRef.current = activeImg;
      captureSheet(activeImg);

      const finishReaderShadow = async () => {
        try {
          let basePayload = shadowPayload;
          let accentInput = shadowAccentInput;
          if (basePayload && 'error' in basePayload) {
            (window as unknown as { __readerShadow?: unknown }).__readerShadow = basePayload;
            return;
          }
          if (!basePayload || !accentInput) {
            const { readSheetRows } = await import('../lib/sheet-reader');
            const grouped = groupMarkBands(detectedBands);
            const { readings, loadMs, readMs } = await readSheetRows(img, cropBandsFor(grouped), geom.h, geom.w);
            const { classified, groupedRows } = markTitleBlock(
              classifyRows(grouped.map((b, idx) => ({ text: readings[idx]?.text ?? '', cells: b.cells }))),
              withMemberBands(grouped, detectedBands),
            );
            const readerCharset = classified
              .filter((r): r is { kind: 'known'; line: string } | { kind: 'unnamed'; line: string } => r.kind !== 'words')
              .map((r) => r.line);
            const merged = mergePlanWithGuess(classified, groupedRows.length, geom.rows.length, guessDetail.lines);
            const combinedCharset = trust.trusted
              ? guessDetail.lines
              : merged.use === 'reader'
                ? merged.lines
                : guessDetail.lines;
            basePayload = {
              trusted: trust.trusted,
              hasBlank: trust.hasBlank,
              bankGuessed: trust.bankGuessed,
              fitsRows: trust.fitsRows,
              charset: readerCharset,
              mergedUse: merged.use,
              mergedCharset: merged.use === 'reader' ? merged.lines : guessDetail.lines,
              wordsRows: merged.use === 'reader' ? merged.wordsRows : [],
              combinedCharset,
              combinedMappingProblems: mappingProblems(combinedCharset),
              kinds: classified.map((r) => r.kind),
              mappingProblems: mappingProblems(readerCharset),
              texts: readings.map((r) => r.text),
              scores: readings.map((r) => r.score),
              detectedRowCount: geom.rows.length,
              groupedRowCount: grouped.length,
              loadMs,
              readMs,
            };
            accentInput = { grouped: groupedRows, classified };
          }
          // Shadow measurement: the same symbol row naming the live path applies
          // (ADR 0101), scored against the list without it. The unchecked one shows
          // what the shape check removed.
          const { classified, grouped } = accentInput;
          const combined = basePayload.combinedCharset as string[];
          let symbolCharset = combined;
          let symbolCharsetUnchecked = combined;
          let symbolShapes: ReturnType<typeof symbolShapesOf>[] = [];
          let symbolTallEnough: boolean[] = [];
          if (!trust.trusted && basePayload.mergedUse === 'reader') {
            const texts = basePayload.texts as string[];
            const scores = basePayload.scores as number[];
            const input = {
              lines: combined,
              classified,
              groupedRows: grouped,
              readings: texts.map((text, i) => ({ text, score: scores[i] })),
            };
            symbolCharset = nameSymbolRows({ ...input, shapesOf: symbolShapesOf });
            symbolCharsetUnchecked = nameSymbolRows({ ...input, shapesOf: null });
            symbolShapes = grouped.filter((_, i) => classified[i].kind !== 'words').map(symbolShapesOf);
            symbolTallEnough = symbolRowsTallEnough(classified, grouped).filter((_, i) => classified[i].kind !== 'words');
          }
          const symbolScores = grouped
            .filter((_, i) => classified[i].kind !== 'words')
            .map((g) => (g.readingIndex === null ? null : (basePayload!.scores as number[])[g.readingIndex]));
          const { readAccentRows } = await import('../lib/accent-reader');
          const accent = await readAccentRows(img, geom, accentInput.grouped, accentInput.classified);
          const mergedAccent = mergePlanWithGuess(
            accent.classifiedWithAccents,
            accentInput.grouped.length,
            geom.rows.length,
            guessDetail.lines,
          );
          const combinedAccentCharset = trust.trusted
            ? guessDetail.lines
            : mergedAccent.use === 'reader'
              ? mergedAccent.lines
              : guessDetail.lines;
          (window as unknown as { __readerShadow?: unknown }).__readerShadow = {
            ...basePayload,
            symbolCharset,
            symbolCharsetUnchecked,
            symbolShapes,
            symbolTallEnough,
            symbolScores,
            accentCharset: accent.accentCharset,
            combinedAccentCharset,
            combinedAccentMappingProblems: mappingProblems(combinedAccentCharset),
            accentRows: accent.accentRows,
            accentMs: accent.accentMs,
          };
        } catch (err) {
          (window as unknown as { __readerShadow?: unknown }).__readerShadow = {
            error: err instanceof Error ? err.message : String(err),
          };
        }
      };

      // Hold the build when the charset is unusable, or when an armed charset
      // does not fit the sheet's row shape and a known layout does: the maker
      // picks in the prompt above the charset box instead of getting a
      // misaligned font. A single-sheet mono build may proceed with □ cells
      // left out when blankBuildPlan allows it.
      const detectedForUpload = sheetRowCount(activeGeom.rows.map(r => [r.y0, r.y1]), charLines);
      const uploadBlankPlan = !isColor && !useVariationUpload && !useSupplementUpload && readerUsed
        ? blankBuildPlan(charLines, detectedForUpload)
        : { allowed: false, named: 0, blank: 0 };
      const shouldHold =
        guessGuardFired ||
        (mappingProblems(charLines).length > 0 && !uploadBlankPlan.allowed) ||
        (!isColor && charLines === armed && !!suggestCharsetLayout(activeCellsPerRow, charLines));
      if (shouldHold) {
        setDetectedRows(detectedForUpload);
        setPhase('idle');
        if (mappingProblems(charLines, detectedForUpload).includes(BLANK_CHAR_PROBLEM)) {
          track('blank_hold');
        }
        if (shadowOn) void finishReaderShadow();
        return;
      }
      await run(() => Promise.resolve(activeImg), charLines, { detectedRows: detectedForUpload });
      if (isColor) setDetectedRows(activeGeom.rows.length);
      if (shadowOn) void finishReaderShadow();
    } catch (e) {
      recordFailure(e instanceof Error ? e.message : 'could not read that image', 'upload');
    }
  };

  // One-shot multi-sheet load. The script generate preset hands the user a
  // 3-version palette of the same hand; dropping or choosing more than one sheet
  // at once loads the first as the base and the next two as variation sheets,
  // flips natural variation on, and builds the cycling font in a single action
  // instead of three separate drops. Mono only (variation is a mono feature), so
  // a color build falls back to the single-sheet path.
  const onFiles = async (files: FileList | null | undefined, source: 'file' | 'camera' = 'file') => {
    const list = files ? Array.from(files) : [];
    if (!list.length || buildBusyRef.current) return;
    buildBusyRef.current = true;
    setPhase('working');
    setResult(null);
    if (dropClearsVariationSlots(list.length, isColor, !!lastImgRef.current)) {
      // a new main sheet starts a new font: the variation sheets loaded for the
      // old one go with it, while the natural variation toggle stays as set
      variationImgsRef.current = [null, null];
      setVariationNames([null, null]);
      for (const slot of [0, 1]) {
        const input = typeof document !== 'undefined' ? (document.getElementById(`variation-file-${slot}`) as HTMLInputElement | null) : null;
        if (input) input.value = '';
      }
    }
    if (list.length <= 1 || isColor) {
      await onFile(list[0], source);
      buildBusyRef.current = false;
      return;
    }
    updateNaturalVariation(true);
    try {
      await waitForEngine();
      const names: (string | null)[] = [null, null];
      for (let slot = 0; slot < 2; slot++) {
        const f = list[slot + 1];
        variationImgsRef.current[slot] = f ? await fileToImage(f) : null;
        if (f && variationImgsRef.current[slot]) sourceFilesRef.current.set(variationImgsRef.current[slot]!, f);
        names[slot] = f ? f.name : null;
      }
      setVariationNames(names);
    } catch (e) {
      recordFailure(e instanceof Error ? e.message : 'could not read those images', 'upload');
      buildBusyRef.current = false;
      return;
    }
    // run() merges the loaded variation sheets via its ref-driven useVariation,
    // so the base build cycles even before the toggle state propagates.
    await onFile(list[0], source);
    buildBusyRef.current = false;
  };

  // Natural variation: a 2nd/3rd sheet of the SAME hand. Stored off React state
  // (variationImgsRef) so run() reads the latest without a render dependency.
  // Adding one rebuilds from the base sheet so the cycling shows immediately.
  const onVariationFile = async (slot: number, file: File | undefined) => {
    if (!file || buildBusyRef.current) return;
    buildBusyRef.current = true;
    updateNaturalVariation(true);
    // Invalidate the old export before decoding, so a loaded sheet can never
    // appear alongside a downloadable font built from the previous palette.
    setPhase('working');
    setResult(null);
    setPreviewFam('');
    try {
      await waitForEngine();
      variationImgsRef.current[slot] = await fileToImage(file);
      sourceFilesRef.current.set(variationImgsRef.current[slot]!, file);
      setVariationNames((n) => {
        const c = [...n];
        c[slot] = file.name;
        return c;
      });
      const img = lastImgRef.current;
      if (img) await run(() => Promise.resolve(img));
      else setPhase('idle');
    } catch (e) {
      recordFailure(e instanceof Error ? e.message : 'could not read that image', 'upload');
    } finally {
      buildBusyRef.current = false;
    }
  };

  const removeVariation = (slot: number) => {
    if (buildBusyRef.current) return;
    variationImgsRef.current[slot] = null;
    setVariationNames((n) => {
      const c = [...n];
      c[slot] = null;
      return c;
    });
    const input = typeof document !== 'undefined' ? (document.getElementById(`variation-file-${slot}`) as HTMLInputElement | null) : null;
    if (input) input.value = '';
    if (!variationImgsRef.current.some(Boolean)) {
      updateNaturalVariation(false);
    }
    if (lastImgRef.current) rebuild();
    else {
      setResult(null);
      setPhase('idle');
    }
  };

  const onSupplementFile = async (file: File | undefined) => {
    if (!file || buildBusyRef.current || isColor || connect) return;
    buildBusyRef.current = true;
    setPhase('working'); setResult(null); setPreviewFam('');
    try {
      await waitForEngine();
      const img = await fileToImage(file);
      const armed = !supplementCharsetEdited.current && readArmedCharset('fh-gen-charset-supplement');
      if (armed) {
        supplementCharsetRef.current = armed.join('\n');
        setSupplementCharset(supplementCharsetRef.current);
      }
      supplementImgRef.current = img;
      sourceFilesRef.current.set(img, file);
      setSupplementName(file.name);
      if (lastImgRef.current) await run(() => Promise.resolve(lastImgRef.current!));
      else setPhase('idle');
    } catch (e) {
      recordFailure(e instanceof Error ? e.message : 'Could not read the accents sheet.', 'upload');
    } finally { buildBusyRef.current = false; }
  };

  const removeSupplement = () => {
    if (buildBusyRef.current) return;
    supplementImgRef.current = null; setSupplementName(null);
    if (supplementFileRef.current) supplementFileRef.current.value = '';
    if (lastImgRef.current) rebuild();
    else { setResult(null); setPhase('idle'); }
  };

  const stageStateOf = (i: number): StageState =>
    stageIdx > i ? 'done' : stageIdx === i ? 'active' : 'queued';

  // One build button: below the review grid while it is open, else under the list.
  const buildButton = (
    <button
      ref={buildButtonRef}
      className="fh-btn fh-btn--ghost"
      style={{ marginTop: 12 }}
      disabled={phase === 'working' || (mappingErrors.length > 0 && !currentBlankPlan.allowed)}
      onClick={rebuild}
    >
      {currentBlankPlan.allowed ? 'build without the blank characters' : 'build with this mapping'}
    </button>
  );
  const nameBlanksButton = (
    <button type="button" className="fh-btn fh-btn--ghost" onClick={nameTheBlanks}>
      name the blanks
    </button>
  );

  return (
    <div className="fh-maker-grid">
      {/* left: the sheet / input */}
      <div style={{ padding: '26px 32px 30px', borderRight: '1px solid var(--line)' }}>
        {/* build kind */}
        <div style={{ display: 'flex', gap: 6, marginBottom: 18, flexWrap: 'wrap' }}>
          {KINDS.map((k) => (
            <button
              key={k.id}
              type="button"
              aria-pressed={kind === k.id}
              onClick={() => setKind(k.id)}
              className="fh-mono"
              disabled={phase === 'working'}
              style={{
                fontSize: 12,
                padding: '7px 12px',
                borderRadius: 2,
                cursor: 'pointer',
                border: `1px solid ${kind === k.id ? 'var(--ink)' : 'var(--line-2)'}`,
                background: kind === k.id ? 'var(--ink)' : 'var(--paper)',
                color: kind === k.id ? 'var(--paper)' : 'var(--ink-soft)',
                transition: 'all var(--dur) var(--ease)',
              }}
            >
              {k.label}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <span className="fh-eyebrow">01 · the sheet</span>
          <span className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
            {isColor ? 'color letters on white' : 'dark letters on white'}
          </span>
        </div>

        {/* what works: shown before the first upload so visitors start with a
            sheet the tracer is built for, typed or handwritten (ADR 0084) */}
        <div role="note" aria-label="What kind of sheet works" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          {sampleThumb && (
            <img
              src={sampleThumb}
              width={120}
              alt={isColor
                ? 'Sample sheet: typed color letters on white in three rows, A to Z, a to z and 0 to 9, with space between every letter'
                : 'Sample sheet: typed black letters on white in three rows, A to Z, a to z and 0 to 9, with space between every letter'}
              style={{ display: 'block', width: 120, height: 'auto', border: '1px solid var(--line)', borderRadius: 2, background: '#fff' }}
            />
          )}
          <p style={{ flex: '1 1 200px', fontSize: 12.5, lineHeight: 1.55, color: 'var(--ink-soft)', margin: 0 }}>
            <span className="fh-mono" style={{ fontSize: 11, color: 'var(--ink)', marginRight: 6 }}>what works</span>
            {isColor
              ? 'Type each line of the charset below as its own row, in color on a plain white background, with a little space between letters. '
              : 'Type each line of the charset below as its own row, in black on a plain white page, with a little space between letters. '}
            Export or crop to just the letters at a good size, 1000 pixels wide or more. Handwriting works too: dark ink on white paper, in good light or scanned.
          </p>
        </div>

        <div
          ref={dropRef}
          onDragOver={(e) => {
            e.preventDefault();
            dropRef.current?.style.setProperty('border-color', 'var(--ink)');
          }}
          onDragLeave={() => dropRef.current?.style.setProperty('border-color', 'var(--line-2)')}
          onDrop={(e) => {
            e.preventDefault();
            dropRef.current?.style.setProperty('border-color', 'var(--line-2)');
            onFiles(e.dataTransfer.files);
          }}
          style={{
            border: '1px dashed var(--line-2)',
            borderRadius: 3,
            background: 'var(--paper-3)',
            padding: '38px 16px',
            textAlign: 'center',
            transition: 'border-color var(--dur) var(--ease)',
          }}
        >
          <div className="fh-mono" style={{ fontSize: 13, color: 'var(--ink-soft)' }}>
            drop an alphabet sheet
          </div>
          <div className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-soft)', marginTop: 6 }}>
            png or jpg · rows of A–Z, a–z, 0–9
          </div>
          <div className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-soft)', marginTop: 4 }}>
            drop all three versions of one hand together for natural variation
          </div>
          <div style={{ marginTop: 16, display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            <label className="fh-btn fh-btn--ghost" style={{ cursor: 'pointer', display: 'inline-flex' }}>
              choose a file
              <input
                id="sheet-file"
                type="file"
                disabled={phase === 'working' || rowBusy !== null}
                accept="image/*"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => onFiles(e.target.files)}
              />
            </label>
            {/* phones get a straight-to-camera path: photograph the sheet flat
                and the tracer takes it from there (shown on coarse pointers) */}
            <label className="fh-btn fh-camera" style={{ cursor: 'pointer' }}>
              take a photo
              <input
                type="file"
                accept="image/*"
                capture="environment"
                disabled={phase === 'working' || rowBusy !== null}
                style={{ display: 'none' }}
                onChange={(e) => onFiles(e.target.files, 'camera')}
              />
            </label>
          </div>
        </div>

        {sheetAdvice.length > 0 && (
          <div
            role="status"
            aria-label="Sheet advice"
            className="fh-mono"
            style={{
              marginTop: 12,
              padding: '11px 13px',
              borderRadius: 2,
              background: 'var(--warn-bg)',
              border: '1px solid var(--warn-line)',
              color: 'var(--warn-ink)',
              fontSize: 11.5,
              lineHeight: 1.5,
            }}
          >
            <div style={{ display: 'flex', gap: 9 }}>
              <span aria-hidden="true">▲</span>
              <span>This sheet might not trace well. The maker will still try.</span>
            </div>
            {sheetAdvice.map((line) => (
              <p key={line} style={{ margin: '6px 0 0 20px' }}>{line}</p>
            ))}
          </div>
        )}

        {!isColor && (
          <div role="group" aria-label="Accents sheet" style={{ marginTop: 18, border: '1px dashed var(--line-2)', borderRadius: 3, padding: 14, minWidth: 0 }}
            onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); onSupplementFile(e.dataTransfer.files[0]); }}>
            <div className="fh-mono" style={{ fontSize: 12, color: 'var(--ink)' }}>Accents sheet · optional</div>
            <p style={{ fontSize: 12, color: 'var(--ink-soft)', lineHeight: 1.5, margin: '7px 0 12px' }}>
              Add new characters to this font. Drop a separate sheet here; its letters will be sized to match your main alphabet. Existing characters keep the main sheet’s drawing.
            </p>
            <input ref={supplementFileRef} id="supplement-file" type="file" accept="image/*" style={{ display: 'none' }}
              disabled={phase === 'working' || rowBusy !== null || connect} onChange={e => onSupplementFile(e.target.files?.[0])} />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="fh-btn fh-btn--ghost" disabled={phase === 'working' || rowBusy !== null || connect}
                onClick={() => supplementFileRef.current?.click()}>Choose accents sheet</button>
              {supplementName && <button type="button" className="fh-btn fh-btn--ghost" disabled={phase === 'working' || rowBusy !== null} onClick={removeSupplement}>Remove accents sheet</button>}
            </div>
            {supplementName && <p className="fh-mono" style={{ fontSize: 11, overflowWrap: 'anywhere', color: 'var(--ink-soft)' }}>{supplementName}</p>}
            {connect && <p style={{ fontSize: 12, color: 'var(--ink-soft)' }}>Turn off connected cursive to add an accents sheet.</p>}
            <label htmlFor="supplement-charset" className="fh-mono" style={{ display: 'block', fontSize: 11, margin: '12px 0 6px', color: 'var(--ink-soft)' }}>ACCENTS CHARSET · one row per line</label>
            <textarea id="supplement-charset" className="fh-input" aria-label="Accents sheet character rows" spellCheck={false}
              disabled={phase === 'working' || rowBusy !== null} value={supplementCharset}
              style={{ width: '100%', minHeight: 176, resize: 'vertical', fontFamily: 'var(--mono)', fontSize: 12.5, lineHeight: 1.6, whiteSpace: 'pre', overflowWrap: 'normal' }}
              onChange={e => {
                supplementCharsetEdited.current = true;
                supplementCharsetRef.current = e.target.value; setSupplementCharset(e.target.value);
                if (supplementImgRef.current) { setResult(null); setPreviewFam(''); setMonoSheets([]); setPhase('idle'); }
              }} />
            <p style={{ fontSize: 12, color: 'var(--ink-soft)', lineHeight: 1.5, margin: '6px 0 0' }}>
              Match these rows to the accents sheet. The Extended Latin prompt above makes a matching sheet from a reference image of your first alphabet.
            </p>
            {supplementName && lastImgRef.current && <button type="button" className="fh-btn fh-btn--ghost" style={{ marginTop: 12 }}
              disabled={phase === 'working' || rowBusy !== null} onClick={rebuild}>Rebuild with accents</button>}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 16 }}>
          <button className="fh-btn fh-btn--ghost" onClick={onSample} disabled={phase === 'working' || rowBusy !== null}>
            try a sample sheet
          </button>
          <span className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
            renders + traces a demo alphabet
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10 }}>
          <button
            className="fh-btn fh-btn--ghost"
            onClick={() => {
              track('grid_print');
              downloadCanvasPng(makeTemplateSheet(), 'fonthead-grid.png');
            }}
          >
            print a blank grid
          </button>
          <span className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
            draw into it, photograph it, drop it here
          </span>
        </div>

        {/* source overlay: the sheet drawn back with the rows + cells the maker found */}
        {sheet && (
          <div style={{ marginTop: 18 }}>
            <div className="fh-mono" style={{ fontSize: 11, letterSpacing: '.06em', display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 7 }}>
              <span style={{ color: 'var(--ink-faint)' }}>DETECTED LAYOUT</span>
              <span style={{ color: 'var(--ink-faint)' }}>
                {sheet.geom.rows.length} rows · {sheet.geom.rows[0]?.cells.length ?? 0} cells in row 1
              </span>
            </div>
            <div style={{ position: 'relative', border: '1px solid var(--line)', borderRadius: 3, overflow: 'hidden', background: 'var(--paper-3)', lineHeight: 0 }}>
              <img src={sheet.url} alt="your sheet with the detected rows and cells" style={{ display: 'block', width: '100%', height: 'auto' }} />
              <svg viewBox={`0 0 ${sheet.w} ${sheet.h}`} preserveAspectRatio="none" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}>
                {sheet.geom.rows.map((r, ri) =>
                  r.cells.map((cell, ci) => (
                    <g key={`${ri}-${ci}`}>
                      <rect x={cell[0]} y={r.y0} width={cell[1] - cell[0]} height={r.y1 - r.y0} fill="none" stroke="#ffffff" strokeOpacity={0.85} strokeWidth={2.6} vectorEffect="non-scaling-stroke" />
                      <rect x={cell[0]} y={r.y0} width={cell[1] - cell[0]} height={r.y1 - r.y0} fill="none" stroke="var(--ink)" strokeOpacity={0.9} strokeWidth={1.1} vectorEffect="non-scaling-stroke" />
                    </g>
                  )),
                )}
              </svg>
            </div>
            <div className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', marginTop: 6, lineHeight: 1.5 }}>
              The boxes are the cells the maker found, row by row. If one misses a letter or splits it, fix the charset rows below or nudge the threshold.
            </div>
          </div>
        )}

        <div style={{ marginTop: 22 }}>
          <label className="fh-mono" style={{ fontSize: 11, letterSpacing: '.06em', display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 7 }}>
            <span style={{ color: 'var(--ink-faint)' }}>CHARSET · one row per line</span>
            <span style={{ color: detectedRows != null && detectedRows !== parseCharset(charsetText).length ? 'var(--signal)' : 'var(--ink-faint)' }}>
              {parseCharset(charsetText).length} rows{detectedRows != null ? ` · ${detectedRows} detected` : ''}
            </span>
          </label>
          {showLayoutPrompt && layoutSuggestion && (
            <div role="group" aria-label="Charset suggestion" style={{ border: '1px solid var(--line-2)', padding: '10px 12px', marginBottom: 10 }}>
              <p role="status" className="fh-mono" style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--ink)', margin: 0 }}>
                Looks like {layoutSuggestion.label}. Use this charset?
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                <button className="fh-btn" disabled={phase === 'working'} onClick={() => applySuggestedCharset(layoutSuggestion.lines, layoutSuggestion.label)}>
                  use this charset
                </button>
                <button className="fh-btn fh-btn--ghost" onClick={() => setKeptCharset({ sheet, lines: layoutSuggestion.lines.join('\n') })}>
                  keep mine
                </button>
              </div>
            </div>
          )}
          <textarea
            id="maker-charset"
            className="fh-input"
            style={{ width: '100%', resize: 'vertical', minHeight: 92, fontFamily: 'var(--mono)', fontSize: 12.5, lineHeight: 1.6, whiteSpace: 'pre', overflowWrap: 'normal' }}
            value={charsetText}
            rows={Math.min(10, Math.max(4, parseCharset(charsetText).length))}
            spellCheck={false}
            aria-label="Charset, one row of characters per line"
            onChange={(e) => editCharset(e.target.value)}
          />
          <div className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', marginTop: 6, lineHeight: 1.5 }}>
            Match these rows to your sheet, top to bottom and left to right. Include accented letters such as éñüç as one character each. Use a sheet without headings or divider lines.
          </div>
          {mappingNotice && <p className="fh-mono" role="status" style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--ink-soft)' }}>{mappingNotice}</p>}
          {phase === 'idle' && hasBlankBox && nameBlanksButton}
          {sheet && (
            <details ref={gridRef} open={gridOpen} style={{ marginTop: 12 }}>
              <summary
                onClick={(e) => {
                  e.preventDefault();
                  setReviewGrid({ sheet, open: !gridOpen });
                }}
                className="fh-mono" style={{ cursor: 'pointer', fontSize: 12, color: 'var(--ink)', padding: '12px 0', minHeight: 44 }}>Review letters against the sheet</summary>
              <p className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-soft)', lineHeight: 1.6 }}>Type the character you see under each picture.</p>
              {gridOpen && (
                <LetterGrid
                  key={sheet.url}
                  sheet={{ url: sheet.url, w: sheet.w, h: sheet.h, rows: sheet.geom.rows }}
                  paired={pairedRows}
                  lines={parsedCharset}
                  onLines={(lines) => editCharset(lines.join('\n'))}
                  buildButtonRef={buildButtonRef}
                />
              )}
            </details>
          )}
          {gridOpen && buildButton}
          {sheet && (mappingErrors.length > 0 || guessContradictionAlert) && (
            <p role="alert" className="fh-mono" style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--signal)' }}>
              {mappingErrors.length > 0 ? mappingErrors.join(' ') : guessContradictionAlert}
            </p>
          )}
          {sheet && !gridOpen && buildButton}
        </div>

        <div style={{ marginTop: 22 }}>
          <label htmlFor="font-name" className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)', letterSpacing: '.06em', display: 'block', marginBottom: 7 }}>
            NAME
          </label>
          <input
            id="font-name"
            className="fh-input"
            style={{ width: '100%' }}
            value={family}
            onChange={(e) => setFamily(e.target.value)}
            placeholder="your font's name"
          />
        </div>

        {/* advanced: trace preset (mono) or color knobs */}
        <div style={{ marginTop: 20, borderTop: '1px solid var(--line)', paddingTop: 14 }}>
          <button
            onClick={() => setShowAdvanced((v) => !v)}
            className="fh-mono"
            style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 11, color: 'var(--ink-soft)', letterSpacing: '.04em', padding: 0, display: 'flex', alignItems: 'center', gap: 8 }}
          >
            <span style={{ color: 'var(--ink-faint)', display: 'inline-block', transform: showAdvanced ? 'rotate(45deg)' : 'none', transition: 'transform var(--dur) var(--ease)' }}>+</span>
            advanced
          </button>
          {showAdvanced && (
            <div style={{ marginTop: 12 }}>
              {!isColor ? (
                <div>
                  <label className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', letterSpacing: '.06em', display: 'block', marginBottom: 7 }}>TRACE PRESET</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {(['glyph', 'logo', 'sketch'] as const).map((p) => (
                      <button key={p} type="button" aria-pressed={preset === p} onClick={() => setPreset(p)} className="fh-mono" style={{ fontSize: 11.5, padding: '6px 12px', borderRadius: 2, cursor: 'pointer', border: `1px solid ${preset === p ? 'var(--ink)' : 'var(--line-2)'}`, background: preset === p ? 'var(--ink)' : 'var(--paper)', color: preset === p ? 'var(--paper)' : 'var(--ink-soft)' }}>{p}</button>
                    ))}
                  </div>
                  <p className="fh-mono" style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 7, lineHeight: 1.5 }}>glyph for clean letters, logo for bolder art, sketch for rough or hand-drawn.</p>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
                  {kind === 'flat' && <RangeRow label="colors (K)" min={2} max={6} value={colorOpts.K ?? 3} onChange={(v) => setColorOpts((o) => ({ ...o, K: v }))} />}
                  {kind === 'gradient' && <RangeRow label="gradient stops" min={2} max={8} value={colorOpts.stops ?? 5} onChange={(v) => setColorOpts((o) => ({ ...o, stops: v }))} />}
                  <RangeRow label="background" min={6} max={40} value={colorOpts.bgDist ?? 20} onChange={(v) => setColorOpts((o) => ({ ...o, bgDist: v }))} />
                  {kind === 'gradient' && (
                    <div style={{ display: 'flex', gap: 10 }}>
                      <ToggleRow label="outline" on={!!colorOpts.outline} onChange={(v) => setColorOpts((o) => ({ ...o, outline: v }))} />
                      <ToggleRow label="gloss" on={!!colorOpts.gloss} onChange={(v) => setColorOpts((o) => ({ ...o, gloss: v }))} />
                    </div>
                  )}
                </div>
              )}
              <div style={{ marginTop: 13, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
                <RangeRow label="spacing" min={0} max={12} value={spacing} onChange={setSpacing} fmt={(v) => (v === 0 ? 'auto' : String(v))} disabled={!isColor && connect} />
                <p className="fh-mono" style={{ fontSize: 10, color: 'var(--ink-faint)', margin: '7px 0 11px', lineHeight: 1.5 }}>
                  auto chooses spacing from the letter shapes. Set a number to adjust the margins yourself; higher numbers give letters more room. Connected cursive uses its joining strokes instead.
                </p>
                <ToggleRow label="fine detail" on={fineDetail} onChange={(v) => { setFineDetail(v); setFineTouched(true); }} />
                <p className="fh-mono" style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 7, lineHeight: 1.5 }}>
                  resample each letter at higher resolution before tracing, so serifs and sharp corners survive. Slower.
                </p>
                {!isColor && (
                  <div style={{ marginTop: 11 }}>
                    <ToggleRow label="connected cursive" on={connect} onChange={setConnect} disabled={!!supplementName} />
                    <p className="fh-mono" style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 7, lineHeight: 1.5 }}>
                      joins the letters into a connected script. Off by default. Turns off flourish overhang, spacing, and italic while on.
                    </p>
                    {connect && (
                      <div style={{ marginTop: 11 }}>
                        <label htmlFor="join-fit">Join style </label>
                        <select id="join-fit" className="fh-input" value={smoothJoins === undefined ? 'auto' : smoothJoins ? 'smooth' : 'standard'}
                          onChange={(e) => setSmoothJoins(e.target.value === 'auto' ? undefined : e.target.value === 'smooth')}
                          disabled={naturalVariation || variationNames.some(Boolean)}>
                          <option value="auto">Automatic</option>
                          <option value="standard">Standard placement</option>
                          <option value="smooth">Smooth joins only</option>
                        </select>
                        <p className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-soft)', marginTop: 7, lineHeight: 1.5 }}>
                          Automatic shortens long lowercase tails and smooths their joins when the strokes can be measured. Other scripts and variation sheets use standard placement.
                        </p>
                      </div>
                    )}
                  </div>
                )}
                {!isColor && (
                  <div style={{ marginTop: 11 }}>
                    <ToggleRow label="flourish overhang" on={connect ? false : trimFlourishes} onChange={setTrimFlourishes} disabled={connect} />
                    <p className="fh-mono" style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 7, lineHeight: 1.5 }}>
                      spaces each letter by its body and lets thin tails overlap the next letter, like a real italic. For script faces with long swashes.
                    </p>
                  </div>
                )}
                {!isColor && (
                  <div style={{ marginTop: 11 }}>
                    <ToggleRow label="italic" on={connect ? false : italic} onChange={setItalic} disabled={connect} />
                    <p className="fh-mono" style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 7, lineHeight: 1.5 }}>
                      slant it into an italic. Build again with this off for the upright.
                    </p>
                  </div>
                )}
                {!isColor && (
                  <div style={{ marginTop: 11 }}>
                    <ToggleRow label="natural variation" on={naturalVariation} onChange={updateNaturalVariation} disabled={connect && smoothJoins} />
                    <p className="fh-mono" style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 7, lineHeight: 1.5 }}>
                      cycles a repeated letter through a few versions of the same hand, so the type reads handwritten instead of typeset. Drop two more sheets of the same alphabet below. Works alongside connected cursive.
                    </p>
                    {(naturalVariation || variationNames.some(Boolean)) && (
                      <div style={{ marginTop: 10, display: 'grid', gap: 7 }}>
                        {[0, 1].map((slot) => (
                          <div key={slot} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <label
                              className="fh-mono"
                              style={{
                                flex: 1,
                                minWidth: 0,
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: 10,
                                fontSize: 11.5,
                                padding: '8px 11px',
                                border: '1px dashed var(--line-2)',
                                borderRadius: 3,
                                cursor: 'pointer',
                                color: 'var(--ink-soft)',
                              }}
                            >
                              <span>variation {slot + 2}</span>
                              <span style={{ color: variationNames[slot] ? 'var(--ink)' : 'var(--ink-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '58%' }}>
                                {variationNames[slot] ?? 'choose a sheet'}
                              </span>
                              <input id={`variation-file-${slot}`} type="file" accept="image/*" disabled={phase === 'working' || rowBusy !== null} style={{ display: 'none' }} onChange={(e) => onVariationFile(slot, e.target.files?.[0] ?? undefined)} />
                            </label>
                            {variationNames[slot] && (
                              <button
                                type="button"
                                className="fh-btn fh-btn--ghost"
                                aria-label={`Remove variation ${slot + 2}`}
                                disabled={phase === 'working' || rowBusy !== null}
                                onClick={() => removeVariation(slot)}
                                style={{ fontSize: 11, padding: '8px 10px', flexShrink: 0 }}
                              >
                                remove
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
              {lastImgRef.current && (
                <button className="fh-btn fh-btn--ghost" disabled={phase === 'working' || rowBusy !== null} onClick={rebuild} style={{ marginTop: 12 }}>
                  rebuild with these settings
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* right: build readout + result */}
      <div ref={readoutRef} style={{ padding: '26px 32px 30px', background: 'var(--paper-2)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <span className="fh-eyebrow">02 · the build</span>
          <span className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)' }}>honest readout · real work</span>
        </div>

        {/* dark terminal readout */}
        <div role="status" aria-live="polite" aria-label="Build progress" style={{ background: 'var(--term)', borderRadius: 3, padding: '16px 18px', fontFamily: 'var(--mono)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <span style={{ fontSize: 10.5, letterSpacing: '.14em', textTransform: 'uppercase', color: 'rgba(255,255,255,.62)' }}>
              build · fonthead maker
            </span>
            <span style={{ fontSize: 11, color: phase === 'done' ? '#6fcf97' : phase === 'error' ? 'var(--signal-on-dark)' : 'rgba(255,255,255,.55)' }}>
              {phase === 'done' ? `done · ${elapsed.toFixed(1)}s` : phase === 'working' ? (statusNote || 'running') : phase === 'error' ? 'failed' : 'idle'}
            </span>
          </div>
          {stages.map((s, i) => {
            const st = stageStateOf(i);
            return (
              <div key={s.key} className="fh-build-row" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0', fontSize: 12.5, opacity: st === 'queued' ? 0.55 : 1, transition: 'opacity .3s var(--ease)' }}>
                <span style={{ width: 13, color: st === 'done' ? '#6fcf97' : st === 'active' ? 'var(--signal-on-dark)' : 'rgba(255,255,255,.62)' }}>
                  {st === 'done' ? '✓' : st === 'active' ? '●' : '·'}
                </span>
                <span style={{ width: 74, color: '#fff' }}>{s.label}</span>
                <span className="fh-build-desc" style={{ flex: 1, minWidth: 0, color: 'rgba(255,255,255,.66)', lineHeight: 1.5, overflowWrap: 'anywhere' }}>
                  {st === 'active' && log ? log : s.key === 'trace' && traceSummary ? traceSummary : s.desc}
                </span>
                <span className="fh-build-tick" style={{ color: 'rgba(255,255,255,.62)', width: 30, textAlign: 'right' }}>
                  {st === 'done' ? '✓' : st === 'active' ? '···' : '–'}
                </span>
              </div>
            );
          })}
          <div style={{ height: 2, background: 'rgba(255,255,255,.12)', marginTop: 12, borderRadius: 2, overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${Math.max(0, Math.min(100, ((stageIdx + 1) / stages.length) * 100))}%`, background: 'var(--signal)', transition: 'width .4s var(--ease)' }} />
          </div>
        </div>

        {/* warning: the font built, but something looks off (row mismatch, lost counters).
            Only while showing a built result – never alongside an error from a later attempt. */}
        {warning && phase === 'done' && (
          <div
            className="fh-mono"
            style={{
              marginTop: 16,
              padding: '11px 13px',
              borderRadius: 2,
              background: 'var(--warn-bg)',
              border: '1px solid var(--warn-line)',
              color: 'var(--warn-ink)',
              fontSize: 11.5,
              lineHeight: 1.5,
              display: 'flex',
              gap: 9,
            }}
          >
            <span aria-hidden="true">▲</span>
            <span>{warning}</span>
          </div>
        )}

        {/* result / preview */}
        <div style={{ marginTop: 16, minHeight: 92 }}>
          {phase === 'error' && (
            <div>
              <p role="alert" className="fh-mono" style={{ fontSize: 12, color: 'var(--signal)', lineHeight: 1.5 }}>{error}</p>
              {/engine did not load/i.test(error) && (
                <div style={{ marginTop: 10 }}>
                  <button className="fh-btn fh-btn--ghost" onClick={() => window.location.reload()}>
                    reload and try again
                  </button>
                  <p className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', marginTop: 7, lineHeight: 1.5 }}>
                    usually a network blip. Reloading refetches the engine.
                  </p>
                </div>
              )}
            </div>
          )}
          {phase === 'done' && result && (
            <div>
              {result.joinFit && <p className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-soft)' }}>
                {{ compact: 'Lowercase joins tightened and smoothed.', smooth: 'Connecting strokes smoothed.', standard: 'Standard cursive placement applied.' }[result.joinFit]}
              </p>}
              {/* type into your freshly made font: the concept the rest of the site
                  is built on, on the screen where you actually make the font */}
              <div
                style={{
                  fontFamily: previewFam ? `'${previewFam}', var(--sans)` : 'var(--sans)',
                  fontSize: 60,
                  color: 'var(--ink)',
                  lineHeight: 1.04,
                  minHeight: 74,
                  wordBreak: 'break-word',
                }}
              >
                {previewText || family}
              </div>
              <input
                type="text"
                value={previewText}
                onChange={(e) => setPreviewText(e.target.value.slice(0, 60))}
                placeholder="type to preview your font"
                aria-label="Type to preview your font"
                className="fh-input"
                style={{ marginTop: 12, width: '100%', maxWidth: 340 }}
              />
              <div className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)', margin: '10px 0 14px' }}>
                {glyphCount} glyphs · {isColor ? `color ${colrStatus === 'ok' ? 'COLR/CPAL ✓' : colrStatus || 'mono fallback'}` : 'traced'} · built in your browser
                {builtVariantCount > 0 && ` · natural variation: ${builtVariantCount + 1} sheets`}
              </div>
              {builtBlankInfo && (
                <>
                <p className="fh-mono" style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--warn-ink)', margin: '0 0 14px' }}>
                  Built with {builtBlankInfo.named} characters. {builtBlankInfo.blank} character{builtBlankInfo.blank === 1 ? ' is' : 's are'} not named yet and {builtBlankInfo.blank === 1 ? 'was' : 'were'} left out. Type each one under its picture, then build again to add them.
                </p>
                {hasBlankBox && <div style={{ margin: '0 0 14px' }}>{nameBlanksButton}</div>}
                </>
              )}

              {/* glyph inspection grid: every glyph rendered in the built font + health badge */}
              {report.length > 0 && (
                <div style={{ margin: '0 0 16px' }}>
                  <div className="fh-mono" style={{ fontSize: 10.5, letterSpacing: '.06em', marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--ink-faint)' }}>GLYPHS</span>
                    <span style={{ color: flaggedCount ? 'var(--flag-ink)' : 'var(--ok)' }}>{flaggedCount ? `${flaggedCount} flagged` : 'all clean'}</span>
                  </div>
                  <div className="fh-glyph-grid" style={{ display: 'grid', gap: 5 }}>
                    {report.map((g, i) => {
                      const flagged = g.flags.length > 0;
                      const dropped = g.status !== 'ok';
                      const border = dropped ? 'var(--line-2)' : flagged ? 'var(--flag-line)' : 'var(--line)';
                      const tip = `${g.char}${g.flags.length ? ' · ' + g.flags.join(', ') : dropped ? ' · ' + g.status : ''}`;
                      return (
                        <div
                          key={i}
                          title={isColor ? `${tip} · click to fix` : tip}
                          onClick={isColor ? () => openEditor(i) : undefined}
                          role={isColor ? 'button' : undefined}
                          tabIndex={isColor ? 0 : undefined}
                          aria-label={isColor ? `Edit glyph ${g.char}${flagged ? ', flagged' : dropped ? `, ${g.status}` : ''}` : undefined}
                          onKeyDown={
                            isColor
                              ? (e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    openEditor(i);
                                  }
                                }
                              : undefined
                          }
                          style={{ border: `1px solid ${editIdx === i ? 'var(--ink)' : border}`, borderRadius: 2, background: 'var(--paper)', aspectRatio: '1', display: 'grid', placeItems: 'center', position: 'relative', opacity: dropped ? 0.45 : 1, cursor: isColor ? 'pointer' : 'default' }}
                        >
                          <span style={{ fontFamily: previewFam ? `'${previewFam}', var(--sans)` : 'var(--sans)', fontSize: 24, lineHeight: 1 }}>{g.char}</span>
                          {(flagged || dropped) && (
                            <span style={{ position: 'absolute', top: 2, right: 3, width: 5, height: 5, borderRadius: '50%', background: dropped ? 'var(--ink-faint)' : 'var(--flag-dot)' }} />
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* per-glyph editor: re-trace / re-slice / exclude, re-assembles instantly */}
                  {isColor && editIdx != null && report[editIdx] && (
                    <div style={{ marginTop: 12, padding: '14px', border: '1px solid var(--line-2)', borderRadius: 3, background: 'var(--paper)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 12 }}>
                        <div style={{ width: 60, height: 60, border: '1px solid var(--line)', borderRadius: 2, display: 'grid', placeItems: 'center', flexShrink: 0 }}>
                          <span style={{ fontFamily: previewFam ? `'${previewFam}', var(--sans)` : 'var(--sans)', fontSize: 38, lineHeight: 1 }}>{report[editIdx].char}</span>
                        </div>
                        <div style={{ flex: 1 }}>
                          <div className="fh-mono" style={{ fontSize: 12, color: 'var(--ink)' }}>
                            editing {report[editIdx].char}
                            {report[editIdx].flags.length ? ` · ${report[editIdx].flags.join(', ')}` : report[editIdx].status !== 'ok' ? ` · ${report[editIdx].status}` : ' · ok'}
                          </div>
                          <div className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', marginTop: 3 }}>
                            re-trace to clear specks, re-slice to fix the cut, or exclude it
                          </div>
                        </div>
                        <button type="button" aria-label="Close glyph editor" className="fh-mono" onClick={() => { setEditIdx(null); setEditErr(''); }} style={{ background: 'none', border: '1px solid var(--line-2)', borderRadius: 2, padding: '4px 9px', fontSize: 14, cursor: 'pointer', color: 'var(--ink-soft)' }}><span aria-hidden="true">×</span></button>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 9 }}>
                        <span className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', width: 48 }}>speckle</span>
                        <input type="range" aria-label="Speckle" className="fh-range" min={0} max={15} value={editTurd} onChange={(e) => setEditTurd(+e.target.value)} style={{ flex: 1 }} />
                        <span className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-soft)', width: 18 }}>{editTurd}</span>
                        <button className="fh-btn fh-btn--ghost" disabled={editBusy} onClick={() => applyEdit('retrace')}>re-trace</button>
                      </div>

                      <div role="group" aria-label="Cell edges" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 11 }}>
                        <span className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', width: 48 }}>edges</span>
                        <span className="fh-mono" aria-hidden="true" style={{ fontSize: 10, color: 'var(--ink-faint)' }}>L</span>
                        <input type="range" aria-label="Left edge" className="fh-range" min={-40} max={40} value={editLeft} onChange={(e) => setEditLeft(+e.target.value)} style={{ flex: 1 }} />
                        <span className="fh-mono" aria-hidden="true" style={{ fontSize: 10, color: 'var(--ink-faint)' }}>R</span>
                        <input type="range" aria-label="Right edge" className="fh-range" min={-40} max={40} value={editRight} onChange={(e) => setEditRight(+e.target.value)} style={{ flex: 1 }} />
                        <button className="fh-btn fh-btn--ghost" disabled={editBusy} onClick={() => applyEdit('reslice')}>re-slice</button>
                      </div>

                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <button className="fh-btn fh-btn--ghost" disabled={editBusy} onClick={() => applyEdit('exclude')}>
                          {report[editIdx].status === 'excluded' ? 'include' : 'exclude'}
                        </button>
                        {editBusy && <span className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)' }}>working…</span>}
                      </div>

                      {editErr && (
                        <p role="alert" className="fh-mono" style={{ fontSize: 11, color: 'var(--signal)', margin: '10px 0 0', lineHeight: 1.5 }}>{editErr}</p>
                      )}
                    </div>
                  )}

                  {/* mono per-row slicing: rescue a row whose cut came out wrong */}
                  {!isColor && monoSheets.length > 0 && (
                    <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--line)' }}>
                      <div className="fh-mono" style={{ fontSize: 10.5, letterSpacing: '.06em', marginBottom: 8, color: 'var(--ink-faint)' }}>
                        ROWS · re-slice any that came out wrong
                      </div>
                      <p className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-soft)', lineHeight: 1.5, margin: '0 0 12px' }}>Each tile shows the letter cut from that sheet, with its assigned character below. Check for clipped, mixed-up, or empty letters before re-slicing.</p>
                      {monoSheets.map((sheet, sheetIndex) => (
                        <div key={sheetIndex} role="group" aria-label={sheet.label} style={{ marginTop: 14 }}>
                          <h3 className="fh-mono" style={{ fontSize: 12, color: 'var(--ink-soft)', margin: '0 0 8px' }}>{sheet.label}</h3>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                            {sheet.rows.map((r) => {
                              const off = r.cellCount !== r.expected || r.forced;
                              const rowKey = `${sheetIndex}:${r.index}`;
                              const sel = rowSlicerSel[rowKey] ?? 'auto';
                              const busy = rowBusy === rowKey;
                              return (
                                <div key={r.index} style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', padding: '7px 9px', border: `1px solid ${off ? 'var(--flag-line)' : 'var(--line)'}`, borderRadius: 2, background: 'var(--paper)' }}>
                                  <span className="fh-mono" style={{ fontSize: 11, color: 'var(--ink)', minWidth: 38 }}>row {r.index + 1}</span>
                                  <span className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', flex: 1, minWidth: 70, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.chars}</span>
                                  <span className="fh-mono" style={{ fontSize: 10.5, color: off ? 'var(--flag-ink)' : 'var(--ok)' }}>
                                    {r.cellCount}/{r.expected} · {r.slicer}{r.forced ? ' (forced)' : ''}
                                  </span>
                                  <select
                                    value={sel}
                                    disabled={rowBusy !== null}
                                    aria-label={`${sheet.label}, slicer for row ${r.index + 1}`}
                                    onChange={(e) => setRowSlicerSel((m) => ({ ...m, [rowKey]: e.target.value as SlicerKind }))}
                                    className="fh-mono"
                                    style={{ fontSize: 10.5, padding: '4px 6px', border: '1px solid var(--line-2)', borderRadius: 2, background: 'var(--paper)', color: 'var(--ink-soft)', cursor: 'pointer' }}
                                  >
                                    <option value="auto">auto</option>
                                    <option value="whitespace">whitespace</option>
                                    <option value="anchored">anchored</option>
                                    <option value="components">components</option>
                                    <option value="ownership">ownership</option>
                                  </select>
                                  <button className="fh-btn fh-btn--ghost" disabled={rowBusy !== null} onClick={() => applyRowEdit(sheetIndex, r.index, sel)}>
                                    {busy ? 'slicing…' : 're-slice'}
                                  </button>
                                  <div role="list" aria-label={`Row ${r.index + 1} sliced letters`} style={{ width: '100%', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(48px, 1fr))', gap: 5 }}>
                                    {r.cells.map((glyph, cellIndex) => (
                                      <div key={cellIndex} role="listitem" aria-label={r.chars[cellIndex]} style={{ minWidth: 0, padding: '5px 3px', border: `1px ${glyph ? 'solid' : 'dashed'} ${glyph ? 'var(--line)' : 'var(--flag-line)'}`, borderRadius: 2, textAlign: 'center', color: 'var(--ink)' }}>
                                        {glyph ? (
                                          <svg role="img" aria-label={`${r.chars[cellIndex]} sliced letter`} viewBox={`0 0 ${glyph.cellW} ${glyph.cellH}`} style={{ display: 'block', width: '100%', height: 56 }}>
                                            {glyph.paths.map((d, pathIndex) => <path key={pathIndex} d={d} fill="currentColor" />)}
                                          </svg>
                                        ) : (
                                          <span role="img" aria-label={`${r.chars[cellIndex]} not traced`} className="fh-mono" style={{ display: 'grid', placeItems: 'center', height: 56, fontSize: 10, color: 'var(--flag-ink)' }}>empty</span>
                                        )}
                                        <span className="fh-mono" style={{ fontSize: 10.5, color: 'var(--ink-soft)' }}>{r.chars[cellIndex]}</span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                      {rowErr && (
                        <p role="alert" className="fh-mono" style={{ fontSize: 11, color: 'var(--signal)', margin: '9px 0 0', lineHeight: 1.5 }}>{rowErr}</p>
                      )}
                      <div className="fh-mono" style={{ fontSize: 10, color: 'var(--ink-faint)', marginTop: 8, lineHeight: 1.5 }}>
                        whitespace cuts on the gaps, anchored forces the exact count, components splits touching letters. A forced row means the gap cut missed the count.
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {(['otf', 'ttf', 'woff2'] as const).map((fmt) =>
                  result[fmt] ? (
                    <button
                      key={fmt}
                      className="fh-btn"
                      disabled={rowBusy !== null}
                      onClick={() => {
                        track('download', fmt, buildSourceRef.current);
                        downloadFont(result[fmt] as Uint8Array, family.trim() || 'Handmade', fmt);
                        setDownloads(n => n + 1);
                      }}
                    >
                      download {fmt}
                    </button>
                  ) : null,
                )}
              </div>

              <ReviewPrompt downloads={downloads} />
              {/* publish to the library */}
              <div style={{ marginTop: 22, paddingTop: 20, borderTop: '1px solid var(--line)' }}>
                <span className="fh-eyebrow" style={{ display: 'block', marginBottom: 12 }}>03 · publish to the library</span>
                {!publishedId && (
                  <div className="fh-mono" style={{ fontSize: 12, lineHeight: 1.6, marginBottom: 14 }}>
                    {(mappingChanged || mappingErrors.length > 0) && <p role="alert" style={{ color: 'var(--signal)' }}>Check the charset rows and rebuild before publishing.</p>}
                    {fontChecks && fontChecks.missing.length > 0 && <p role="alert" style={{ color: 'var(--signal)' }}>These characters came out empty: {fontChecks.missing.join(' ')}. They may be too faint on your sheet, or your list may have more characters than that row. Make them darker and upload again, or take them out of the list and build again.</p>}
                    {fontChecks && fontChecks.spacing.length > 0 && <div role="alert" style={{ color: 'var(--signal)' }}>
                      <p>Spacing needs attention for {fontChecks.spacing.join(' ')}. Some letters extend far beyond the space given to them and may overlap.</p>
                      <button className="fh-btn fh-btn--ghost" disabled={editBusy || rowBusy !== null} onClick={() => {
                        const img = lastImgRef.current;
                        if (!img) return;
                        setSpacing(4);
                        setTrimFlourishes(false);
                        run(() => Promise.resolve(img), undefined, { safeSpacing: true });
                      }}>use safe spacing</button>
                    </div>}
                    {knownSample ? <p style={{ color: 'var(--ink-soft)' }}>Built-in sample mapping verified.</p> : <label style={{ display: 'flex', gap: 9, alignItems: 'flex-start', color: 'var(--ink)' }}>
                      <input type="checkbox" checked={mappingConfirmed} disabled={mappingChanged || mappingErrors.length > 0 || !fontChecks || fontChecks.missing.length > 0} onChange={e => setMappingConfirmed(e.target.checked)} style={{ marginTop: 4 }} />
                      <span>I checked that each assigned key matches its letter on the sheet.</span>
                    </label>}
                  </div>
                )}
                {publishedId ? (
                  <div>
                    <p className="fh-mono" style={{ fontSize: 12.5, color: 'var(--ok)', margin: '0 0 12px' }}>
                      published as {visibility}. live on your maker page{visibility === 'public' ? ' and the wall' : ''}.
                    </p>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <a className="fh-btn" href={`/f/${publishedId}`}>view the font page&nbsp;&nbsp;&rarr;</a>
                      {visibility === 'public' && (
                        <a className="fh-btn fh-btn--ghost" href="/">see it on the wall</a>
                      )}
                    </div>
                  </div>
                ) : !signedIn ? (
                  <p className="fh-mono" style={{ fontSize: 12, color: 'var(--ink-faint)', lineHeight: 1.6 }}>
                    <a href="/sign-in" style={{ color: 'var(--ink)' }}>Sign in</a> to publish this font to the library.
                  </p>
                ) : (
                  <div>
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                      <input
                        className="fh-input"
                        style={{ flex: 1, minWidth: 160 }}
                        value={specimenWord}
                        onChange={(e) => setSpecimenWord(e.target.value)}
                        placeholder="preview word (optional)"
                        aria-label="Preview word (optional)"
                      />
                      <div role="group" aria-label="Visibility" style={{ display: 'flex', border: '1px solid var(--line-2)', borderRadius: 2, overflow: 'hidden' }}>
                        {(['public', 'private'] as const).map((v) => (
                          <button
                            key={v}
                            type="button"
                            aria-pressed={visibility === v}
                            onClick={() => setVisibility(v)}
                            className="fh-mono"
                            style={{ fontSize: 12, padding: '9px 16px', border: 'none', cursor: 'pointer', background: visibility === v ? 'var(--ink)' : 'var(--paper)', color: visibility === v ? 'var(--paper)' : 'var(--ink-soft)', transition: 'all var(--dur) var(--ease)' }}
                          >
                            {v}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 }}>
                      <span className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)', letterSpacing: '.04em' }}>license</span>
                      <div role="group" aria-label="License" style={{ display: 'flex', border: '1px solid var(--line-2)', borderRadius: 2, overflow: 'hidden' }}>
                        {([['ofl', 'OFL'], ['cc0', 'CC0'], ['personal', 'personal']] as const).map(([v, label]) => (
                          <button
                            key={v}
                            type="button"
                            aria-pressed={license === v}
                            onClick={() => setLicense(v)}
                            className="fh-mono"
                            style={{ fontSize: 12, padding: '9px 14px', border: 'none', cursor: 'pointer', background: license === v ? 'var(--ink)' : 'var(--paper)', color: license === v ? 'var(--paper)' : 'var(--ink-soft)', transition: 'all var(--dur) var(--ease)' }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <a href="/licenses" target="_blank" rel="noopener" className="fh-mono" style={{ fontSize: 11, color: 'var(--ink-faint)', textDecoration: 'underline', textUnderlineOffset: 3 }}>what these mean</a>
                      <button className="fh-btn" onClick={publish} disabled={publishing || publishBlocked} style={{ marginLeft: 'auto' }}>
                        {publishing ? 'publishing…' : 'publish  →'}
                      </button>
                    </div>
                    <p className="fh-mono" style={{ fontSize: 12, color: 'var(--ink-soft)', lineHeight: 1.6, margin: '12px 0 0' }}>
                      Publishing saves your original sheets privately with this font. PNG, JPEG, or WebP, up to 10 MB each.
                    </p>
                    {publishErr && (
                      <p role="alert" className="fh-mono" style={{ fontSize: 11.5, color: 'var(--signal)', marginTop: 10 }}>{publishErr}</p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
          {phase === 'idle' && (
            <p className="fh-mono" style={{ fontSize: 11.5, color: 'var(--ink-faint)', lineHeight: 1.6 }}>
              Drop a sheet or try the sample. Everything builds in your browser.
              Monochrome gives otf, ttf, and woff2; color gives a COLR/CPAL otf and woff2.
            </p>
          )}
          {phase === 'working' && (
            <p className="fh-mono" style={{ fontSize: 11.5, color: 'var(--ink-soft)' }}>{log || 'working…'}</p>
          )}
        </div>

        <BugReport failed={phase === 'error'} hasSheet={!!sheet} getContext={bugContext} getSheet={bugSheet} />
      </div>
    </div>
  );
}
