import { memo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { pictureSpan, type DetectedRow, type PictureRow } from '../lib/row-pairing';
import { accentChoices, boxCharacter, findCharacter, isWholeCharacter, typedText, withCell } from '../lib/grid-typing';
import { UNASSIGNED_CHAR } from '../lib/maker-checks';

export interface GridSheet {
  url: string;
  w: number;
  h: number;
  rows: DetectedRow[];
}

interface PictureProps { url: string; w: number; h: number; x0: number; x1: number; y0: number; y1: number; label: string }

// Memoized: each picture draws the whole sheet, and typing re-renders the grid.
const Picture = memo(function Picture({ url, w, h, x0, x1, y0, y1, label }: PictureProps) {
  return (
    <svg role="img" aria-label={label} viewBox={`${x0 - 2} ${y0 - 2} ${x1 - x0 + 4} ${y1 - y0 + 4}`} style={{ display: 'block', width: 44, height: 48, background: '#fff' }}>
      <image href={url} width={w} height={h} />
    </svg>
  );
});

interface KeyBoxProps {
  char: string;
  label: string;
  /** Text the visitor entered: the whole box, or a paste. */
  onEnter: (text: string) => void;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
}

function KeyBox({ char, label, onEnter, onFocus, onKeyDown }: KeyBoxProps) {
  const blank = char === UNASSIGNED_CHAR;
  const shown = blank ? '' : char;
  // The text while an accent is being composed, so nothing is stored half done.
  const [draft, setDraft] = useState<string | null>(null);
  const composing = useRef(false);
  // Set once a letter was taken from an open composition: the rest of that
  // composition, its compositionend included, has nothing more to say.
  const taken = useRef(false);
  return (
    <input
      type="text"
      className="fh-mono"
      data-grid-box=""
      data-blank={blank || undefined}
      aria-label={blank ? `${label} unassigned` : `${label} maps to ${char}`}
      value={draft ?? shown}
      placeholder={UNASSIGNED_CHAR}
      autoCapitalize="none"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      onFocus={(e) => {
        taken.current = false;
        e.currentTarget.select();
        onFocus();
      }}
      onChange={(e) => {
        if (taken.current) return;
        const box = e.currentTarget;
        const text = typedText(shown, box.value);
        if (!composing.current && !(e.nativeEvent as InputEvent).isComposing) onEnter(text);
        else if (box.value !== shown && isWholeCharacter(text)) {
          taken.current = true;
          setDraft(null);
          onEnter(text);
          // Refused, so the focus is still here. Leaving the box ends the
          // composition, or the next letter would be added to this one.
          if (document.activeElement === box) {
            box.blur();
            box.focus();
          }
        } else setDraft(box.value);
      }}
      onCompositionStart={() => {
        composing.current = true;
        taken.current = false;
      }}
      onCompositionEnd={(e) => {
        composing.current = false;
        if (taken.current) {
          taken.current = false;
          return;
        }
        const value = e.currentTarget.value;
        setDraft(null);
        if (value !== shown) onEnter(typedText(shown, value));
      }}
      onPaste={(e) => {
        e.preventDefault();
        const text = e.clipboardData.getData('text');
        if (text) onEnter(text);
      }}
      onKeyDown={onKeyDown}
      style={{
        display: 'block', boxSizing: 'border-box', width: 44, height: 44, padding: 0, textAlign: 'center', fontSize: 18, borderRadius: 0,
        border: blank ? '3px dashed var(--signal)' : '1px solid var(--line-2)', background: 'var(--paper)', color: 'var(--ink)',
      }}
    />
  );
}

interface Props {
  sheet: GridSheet;
  /** One picture row per line of the list, or null when they do not match. */
  paired: PictureRow[] | null;
  lines: string[];
  onLines: (lines: string[]) => void;
  buildButtonRef: RefObject<HTMLButtonElement | null>;
}

/** Each drawing on the sheet above a box holding the key it is assigned
 * (ADR 0107). Typing in a box edits the list. */
export default function LetterGrid({ sheet, paired, lines, onLines, buildButtonRef }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const currentRef = useRef<{ row: number; cell: number } | null>(null);
  const [repeat, setRepeat] = useState<{ row: number; text: string } | null>(null);
  const rows: PictureRow[] = paired ?? sheet.rows.map((r) => ({ ...r, reach: 0 }));
  const boxes = () => Array.from(rootRef.current?.querySelectorAll<HTMLInputElement>('[data-grid-box]') ?? []);
  const boxAt = (row: number, cell: number) =>
    rootRef.current?.querySelector(`[data-grid-row="${row + 1}"]`)?.querySelectorAll<HTMLInputElement>('[data-grid-box]')[cell];

  function enter(row: number, cell: number, text: string) {
    if (text === '') {
      setRepeat(null);
      onLines(withCell(lines, row, cell, ''));
      return;
    }
    const char = boxCharacter(text);
    if (!char) return;
    const at = findCharacter(lines, char);
    if (at) {
      if (at.row !== row || at.cell !== cell) setRepeat({ row, text: `${char} is already in your list, in row ${at.row + 1}.` });
      return;
    }
    // Apply the change now, so the build button is ready to take the focus.
    flushSync(() => {
      setRepeat(null);
      onLines(withCell(lines, row, cell, char));
    });
    const all = boxes();
    const next = all.slice(all.indexOf(boxAt(row, cell)!) + 1).find((b) => b.dataset.blank);
    (next ?? buildButtonRef.current)?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const box = e.currentTarget;
    const all = boxes();
    const i = all.indexOf(box);
    let to: HTMLInputElement | undefined;
    if (e.key === 'ArrowLeft' || (e.key === 'Backspace' && !box.value)) to = all[i - 1];
    else if (e.key === 'ArrowRight') to = all[i + 1];
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      // The rows wrap, so go by position: the nearest line of boxes, then the
      // nearest box on it.
      const from = box.getBoundingClientRect();
      const down = e.key === 'ArrowDown';
      const places = all.map((b) => ({ b, r: b.getBoundingClientRect() })).filter(({ r }) => (down ? r.top > from.top + 1 : r.top < from.top - 1));
      if (places.length) {
        const top = down ? Math.min(...places.map(({ r }) => r.top)) : Math.max(...places.map(({ r }) => r.top));
        to = places.filter(({ r }) => Math.abs(r.top - top) < 1).sort((a, b) => Math.abs(a.r.left - from.left) - Math.abs(b.r.left - from.left))[0].b;
      }
    } else return;
    e.preventDefault();
    to?.focus();
  }

  function enterAccent(char: string) {
    const current = currentRef.current;
    const box = (current && boxAt(current.row, current.cell)) ?? boxes().find((b) => b.dataset.blank);
    const rowEl = box?.closest<HTMLElement>('[data-grid-row]');
    if (!box || !rowEl) return;
    enter(Number(rowEl.dataset.gridRow) - 1, Array.from(rowEl.querySelectorAll('[data-grid-box]')).indexOf(box), char);
  }

  const canType = !!paired?.some((row, ri) => row.cells.length === Array.from(lines[ri]).length);
  const accents = canType && lines.some((l) => l.includes(UNASSIGNED_CHAR)) ? accentChoices(lines) : [];

  return (
    <div ref={rootRef}>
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
                return (
                  <div key={ci} style={{ border: '1px solid var(--line-2)' }}>
                    <Picture url={sheet.url} w={sheet.w} h={sheet.h} x0={x0} x1={x1} y0={row.y0} y1={row.y1} label={`Original shape in row ${ri + 1}, cell ${ci + 1}`} />
                    {keyed && (
                      <KeyBox
                        char={chars[ci]}
                        label={`Row ${ri + 1}, cell ${ci + 1}`}
                        onEnter={(text) => enter(ri, ci, text)}
                        onFocus={() => {
                          currentRef.current = { row: ri, cell: ci };
                        }}
                        onKeyDown={onKeyDown}
                      />
                    )}
                  </div>
                );
              })}
            </div>
            {keyed && (
              <p aria-live="polite" className="fh-mono" style={{ fontSize: 12, lineHeight: 1.6, margin: repeat?.row === ri ? '6px 0 0' : 0, color: 'var(--signal)' }}>
                {repeat?.row === ri ? repeat.text : ''}
              </p>
            )}
          </div>
        );
      })}
      {accents.length > 0 && (
        <div role="group" aria-label="Accented letters" style={{ marginTop: 16 }}>
          <div className="fh-mono" aria-hidden="true" style={{ fontSize: 11, marginBottom: 6, color: 'var(--ink-soft)' }}>Accented letters</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, maxHeight: 196, overflowY: 'auto' }}>
            {accents.map((char) => (
              <button
                key={char}
                type="button"
                className="fh-mono"
                // keep the focus, and a phone's keyboard, on the current box
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => enterAccent(char)}
                style={{ boxSizing: 'border-box', width: 44, height: 44, padding: 0, fontSize: 18, border: '1px solid var(--line-2)', borderRadius: 2, background: 'var(--paper)', color: 'var(--ink)', cursor: 'pointer' }}
              >
                {char}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
