import { pictureSpan, type DetectedRow, type PictureRow } from '../lib/row-pairing';

export interface GridSheet {
  url: string;
  w: number;
  h: number;
  rows: DetectedRow[];
}

function Picture({ sheet, x0, x1, y0, y1, label }: { sheet: GridSheet; x0: number; x1: number; y0: number; y1: number; label: string }) {
  return (
    <svg role="img" aria-label={label} viewBox={`${x0 - 2} ${y0 - 2} ${x1 - x0 + 4} ${y1 - y0 + 4}`} style={{ display: 'block', width: 42, height: 48, background: '#fff' }}>
      <image href={sheet.url} width={sheet.w} height={sheet.h} />
    </svg>
  );
}

/** Each drawing on the sheet above the key it is assigned (ADR 0107). `paired`
 * holds one picture row per line of the list, or null when they do not match. */
export default function LetterGrid({ sheet, paired, lines }: { sheet: GridSheet; paired: PictureRow[] | null; lines: string[] }) {
  const rows: PictureRow[] = paired ?? sheet.rows.map((r) => ({ ...r, reach: 0 }));
  return (
    <>
      {rows.map((row, ri) => {
        const chars = paired ? Array.from(lines[ri]) : null;
        const keyed = !!chars && chars.length === row.cells.length;
        return (
          <div key={ri} data-grid-row={ri + 1} style={{ marginTop: 12 }}>
            <div className="fh-mono" style={{ fontSize: 11, marginBottom: 6, color: 'var(--ink-soft)' }}>
              Row {ri + 1}: {row.cells.length} cells{chars ? `, ${chars.length} keys` : ''}
            </div>
            {chars && !keyed && (
              <p className="fh-mono" style={{ fontSize: 12, lineHeight: 1.6, margin: '0 0 6px', color: 'var(--ink)' }}>
                This row has {row.cells.length} drawings and {chars.length} characters in the list. Edit this row in the list above.
              </p>
            )}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
              {row.cells.map((_, ci) => {
                const [x0, x1] = pictureSpan(row, ci);
                const char = chars?.[ci];
                return (
                  <div key={ci} style={{ width: 44, border: '1px solid var(--line-2)', textAlign: 'center' }}>
                    <Picture sheet={sheet} x0={x0} x1={x1} y0={row.y0} y1={row.y1} label={`Original shape in row ${ri + 1}, cell ${ci + 1}`} />
                    {keyed && (
                      <span className="fh-mono" aria-label={`Row ${ri + 1}, cell ${ci + 1} maps to ${char}`} style={{ display: 'block', fontSize: 14, padding: 4, color: char === '□' ? 'var(--signal)' : 'var(--ink)' }}>{char}</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </>
  );
}
