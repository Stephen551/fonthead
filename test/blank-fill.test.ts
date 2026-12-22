import { describe, expect, it } from 'vitest';
import { BlankFillTracker, blankKind, filledBlanks } from '../src/lib/blank-fill';
import { handleTrackFunnel } from '../src/lib/analytics-session';
import { summarizeSessions, type SessionRow } from '../src/lib/analytics';

const UPLOAD = ['ABC', '□□□', '12□'];
const tracker = (lines: string[] | null) => {
  const t = new BlankFillTracker();
  t.start(lines);
  return t;
};

describe('blank fill events', () => {
  it('names the kind of each character', () => {
    expect(['a', 'Z', '7', 'é', 'Ø', 'ß', '™', '#', 'д'].map(blankKind)).toEqual(['letter', 'letter', 'digit', 'accent', 'accent', 'accent', 'symbol', 'symbol', 'letter']);
  });

  it('sends nothing when no blank was filled', () => {
    const t = tracker(UPLOAD);
    expect(t.built(UPLOAD)).toEqual([]);
    expect(t.built(['XBC', '□□□', '12□'])).toEqual([]); // a correction is not a fill
    expect(tracker(['ABC']).built(['ABD'])).toEqual([]);
    expect(tracker(null).built(['ABC'])).toEqual([]);
  });

  it('sends once per upload, on the first build after a fill, with each kind once', () => {
    const t = tracker(UPLOAD);
    expect(t.built(UPLOAD)).toEqual([]);
    expect(t.built(['ABC', 'éè□', '123'])).toEqual([
      { event: 'blank_fill', meta: 'some' },
      { event: 'blank_fill_kind', meta: 'accent' },
      { event: 'blank_fill_kind', meta: 'digit' },
    ]);
    expect(t.built(['ABC', 'éè!', '123'])).toEqual([]);
    t.start(UPLOAD);
    expect(t.built(['ABC', 'éè!', '123'])[0]).toEqual({ event: 'blank_fill', meta: 'all' });
  });

  it('counts a fill in the text list that also changes the length of a line', () => {
    expect(filledBlanks(UPLOAD, ['ABC', 'é□', '123']).sort()).toEqual(['3', 'é']);
    expect(filledBlanks(UPLOAD, ['ABC', '□□□□', '123'])).toEqual([]);
  });

  it('does not count a layout Fonthead suggested as filled by the visitor', () => {
    const t = tracker(UPLOAD);
    t.replace(['ABC', 'DEF', '123']);
    expect(t.built(['ABC', 'DEF', '123'])).toEqual([]);
  });
});

describe('storing the blank fill events', () => {
  const send = async (event: 'blank_fill' | 'blank_fill_kind', meta: string, sessionId?: string) => {
    const writes: { sql: string; args: unknown[] }[] = [];
    const db = {
      prepare: (sql: string) => ({ bind: (...args: unknown[]) => ({ run: async () => (writes.push({ sql, args }), { meta: { changes: 1 } }) }) }),
    } as unknown as Parameters<typeof handleTrackFunnel>[1]['db'];
    await handleTrackFunnel(
      { event, meta, source: 'unknown', sessionId, firstPage: '/make', referrer: 'direct', clientBuild: 'test' },
      { db, rateLimitCheck: async () => true, getAuthSession: async () => null, isAdminEmail: () => false, formatFailureMessage: (m) => m, now: new Date('2026-12-22T12:00:00Z') },
    );
    return writes;
  };
  const sid = '55555555-5555-4555-8555-555555555555';

  it('blank_fill adds to the daily count and to its own session column only', async () => {
    const [daily, session, ...rest] = await send('blank_fill', 'some', sid);
    expect(rest).toEqual([]);
    expect(daily.args).toEqual(['2026-12-22', 'blank_fill', 'some']);
    expect(session.sql.match(/\w+_count/g)!.every((c) => c === 'blank_fill_count')).toBe(true);
    expect(session.args.at(-1)).toBe(1);
  });

  it('blank_fill_kind adds to the daily count and touches no session table', async () => {
    for (const id of [sid, undefined]) {
      const writes = await send('blank_fill_kind', 'accent', id);
      expect(writes.map((w) => w.args)).toEqual([['2026-12-22', 'blank_fill_kind', 'accent']]);
    }
  });

  it('counts the sessions that filled blanks', () => {
    const row = { sheet_drop_count: 1, download_count: 0, build_ok_count: 1, first_page: '/make' } as SessionRow;
    expect(summarizeSessions([{ ...row, blank_fill_count: 2 }, row]).withBlankFill).toBe(1);
  });
});
