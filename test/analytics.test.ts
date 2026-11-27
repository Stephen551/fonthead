import { beforeEach, describe, expect, it, vi } from 'vitest';
import { analyticsWindow, summarizeFunnel, summarizeMembers, countChange } from '../src/lib/analytics';
import {
  FIRST_TOUCH_COOKIE_NAME,
  FIRST_TOUCH_STORAGE_KEY,
  buildFirstTouch,
  extractReferrerHost,
  formatMemberSource,
  parseFirstTouch,
  readFirstTouchCookie,
  recordMemberFirstTouch,
  syncFirstTouch,
} from '../src/lib/first-touch';

describe('admin analytics', () => {
  it('uses UTC dates across month and year boundaries and bounds URL input', () => {
    const now = new Date('2026-01-01T23:30:00-05:00');
    expect(analyticsWindow('7', now)).toMatchObject({ days: 7, start: '2025-12-27', end: '2026-01-02', previousStart: '2025-12-20' });
    expect(analyticsWindow('999999', now).days).toBe(30);
    expect(analyticsWindow('90', now).dates).toHaveLength(90);
  });

  it('splits equal periods, combines metadata, fills quiet days and ignores out-of-range rows', () => {
    const range = analyticsWindow('7', new Date('2026-10-25T12:00:00Z'));
    const row = (day: string, event: string, count: number, meta = '') => ({ day, event, count, meta });
    const result = summarizeFunnel([
      row('2026-10-18', 'build_ok', 10), row('2026-10-19', 'build_ok', 3, 'mono'),
      row('2026-10-25', 'build_ok', 3, 'mono+script'), row('2026-10-25', 'build_fail', 2, 'trace'),
      row('2026-10-26', 'build_ok', 100), row('2026-10-11', 'build_ok', 100),
      row('2026-10-25', 'download', 4, 'woff2'), row('2026-10-25', 'library_download', 1),
    ], range);
    expect(result.current).toEqual({ build_ok: 6, build_fail: 2, download: 4, library_download: 1 });
    expect(result.previous).toEqual({ build_ok: 10 });
    expect(result.successRate).toBe(75);
    expect(result.daily).toHaveLength(7);
    expect(result.daily[1].counts).toEqual({});
    expect([...result.breakdowns.get('build_ok')!]).toEqual([['mono', 3], ['mono+script', 3]]);
  });

  it('does not invent percentages when no denominator exists', () => {
    expect(summarizeFunnel([], analyticsWindow(null)).successRate).toBeNull();
    expect(countChange(4, 0)).toBe('No events in previous period');
    expect(countChange(0, 0)).toBe('No change');
    expect(countChange(0, 4)).toBe('-100% vs previous period');
    expect(countChange(6, 4)).toBe('+50% vs previous period');
  });

  it('counts people rather than repeated builds, and requires a different build day for return', () => {
    expect(summarizeMembers([
      { builds: 10, downloads: 3, first_build: '2026-10-25', last_build: '2026-10-25' },
      { builds: 1, downloads: 0, first_build: '2026-10-01', last_build: '2026-10-25' },
      { builds: 0, downloads: 1, first_build: '2026-10-01', last_build: null },
      { builds: 0, downloads: 0, first_build: null, last_build: null },
    ])).toEqual({ builders: 2, downloaders: 2, returning: 1 });
  });

  it('keeps failures with missing metadata visible in the breakdown', () => {
    const range = analyticsWindow('7', new Date('2026-10-25T12:00:00Z'));
    const result = summarizeFunnel([{ day: range.end, event: 'build_fail', meta: '', count: 2 }], range);
    expect(result.breakdowns.get('build_fail')?.get('Unspecified')).toBe(2);
  });
});

describe('member first-touch source tracking', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=; Path=/; Max-Age=0`;
  });

  it('extracts external referrer hostname only and strips query strings from landing_path', () => {
    expect(extractReferrerHost('https://News.Example.org/post?q=secret#top', 'fonthead.dev')).toBe('news.example.org');
    expect(extractReferrerHost('https://fonthead.dev/make?x=1', 'fonthead.dev')).toBe('');
    expect(extractReferrerHost('javascript:alert(1)', 'fonthead.dev')).toBe('');
    expect(extractReferrerHost('', 'fonthead.dev')).toBe('');

    const ft = buildFirstTouch({
      href: 'https://fonthead.dev/ai-font-generator?utm_source=test&utm_medium=social&utm_campaign=launch&x=1#sec',
      referrer: 'https://external.example/thread?q=private',
      hostname: 'fonthead.dev',
    });
    expect(ft).toEqual({
      referrer_host: 'external.example',
      landing_path: '/ai-font-generator',
      utm_source: 'test',
      utm_medium: 'social',
      utm_campaign: 'launch',
    });
  });

  it('rejects malformed, oversized, query-bearing, or unexpected-key payloads on server validation', () => {
    expect(parseFirstTouch('not-json')).toBeNull();
    expect(parseFirstTouch('[]')).toBeNull();
    expect(parseFirstTouch(JSON.stringify({ landing_path: '/make?x=1', referrer_host: '', utm_source: '', utm_medium: '', utm_campaign: '' }))).toBeNull();
    expect(parseFirstTouch(JSON.stringify({ landing_path: '//evil.com', referrer_host: '', utm_source: '', utm_medium: '', utm_campaign: '' }))).toBeNull();
    expect(parseFirstTouch(JSON.stringify({ landing_path: '', referrer_host: '', utm_source: '', utm_medium: '', utm_campaign: '' }))).toBeNull();
    expect(parseFirstTouch(JSON.stringify({ landing_path: '/', referrer_host: 'https://evil.com/path', utm_source: '', utm_medium: '', utm_campaign: '' }))).toBeNull();
    expect(parseFirstTouch(JSON.stringify({ landing_path: '/', referrer_host: '', utm_source: 'a'.repeat(81), utm_medium: '', utm_campaign: '' }))).toBeNull();
    expect(parseFirstTouch(JSON.stringify({ landing_path: '/', referrer_host: '', utm_source: '', utm_medium: '', utm_campaign: '', extra: '1' }))).toBeNull();

    const validRaw = JSON.stringify({
      landing_path: '/make',
      referrer_host: 'fonthead.dev',
      utm_source: 'newsletter',
      utm_medium: 'email',
      utm_campaign: 'oct',
    });
    // Same-host referrer_host is stripped even if spoofed in the cookie.
    expect(parseFirstTouch(validRaw, 'fonthead.dev')).toEqual({
      landing_path: '/make',
      referrer_host: '',
      utm_source: 'newsletter',
      utm_medium: 'email',
      utm_campaign: 'oct',
    });

    const cookie = `other=1; ${FIRST_TOUCH_COOKIE_NAME}=${encodeURIComponent(validRaw)}`;
    expect(readFirstTouchCookie(cookie, 'other.dev')?.referrer_host).toBe('fonthead.dev');
    expect(readFirstTouchCookie(`${FIRST_TOUCH_COOKIE_NAME}=%E0%A4%A`)).toBeNull();
  });

  it('distinguishes direct visits from unknown/pre-existing members', () => {
    expect(formatMemberSource({ landing_path: null, referrer_host: null, utm_source: null })).toEqual({ cameFrom: '—', firstPage: '—' });
    expect(formatMemberSource({ landing_path: '', referrer_host: '', utm_source: '' })).toEqual({ cameFrom: '—', firstPage: '—' });
    expect(formatMemberSource({ landing_path: '/', referrer_host: '', utm_source: '' })).toEqual({ cameFrom: 'direct', firstPage: '/' });
    expect(formatMemberSource({ landing_path: '/make', referrer_host: 'reddit.com', utm_source: '' })).toEqual({ cameFrom: 'reddit.com', firstPage: '/make' });
    expect(formatMemberSource({ landing_path: '/ai-font-generator', referrer_host: 'reddit.com', utm_source: 'test' })).toEqual({ cameFrom: 'test', firstPage: '/ai-font-generator' });
  });

  it('captures once in the browser, never overwrites, and skips/clears for admin', () => {
    window.history.replaceState({}, '', '/ai-font-generator?utm_source=first&x=1');
    const first = syncFirstTouch(false);
    expect(first).toEqual({
      referrer_host: '',
      landing_path: '/ai-font-generator',
      utm_source: 'first',
      utm_medium: '',
      utm_campaign: '',
    });
    expect(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY)).toBeTruthy();

    // Navigating to a later page must not overwrite the recorded first-touch value.
    window.history.replaceState({}, '', '/make?utm_source=second');
    const second = syncFirstTouch(false);
    expect(second).toEqual(first);

    // Admin session skips capture and clears browser storage.
    expect(syncFirstTouch(true)).toBeNull();
    expect(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY)).toBeNull();
  });

  it('persists source once on new account creation, excludes admins, and never throws on bad input or D1 failure', async () => {
    const calls: { sql: string; args: unknown[] }[] = [];
    const mockDb = (changes = 1, shouldThrow = false) => ({
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (shouldThrow) throw new Error('d1 down');
            calls.push({ sql, args });
            return { meta: { changes } };
          },
        }),
      }),
    }) as unknown as D1Database;

    const validCookie = `${FIRST_TOUCH_COOKIE_NAME}=${encodeURIComponent(JSON.stringify({
      referrer_host: 'external.example',
      landing_path: '/ai-font-generator',
      utm_source: 'test',
      utm_medium: '',
      utm_campaign: '',
    }))}`;

    // Admin email is excluded.
    expect(await recordMemberFirstTouch({
      db: mockDb(),
      adminEmails: 'admin@fonthead.dev',
      userId: 'u-admin',
      email: 'admin@fonthead.dev',
      cookieHeader: validCookie,
      siteHostname: 'fonthead.dev',
    })).toBe(false);
    expect(calls).toHaveLength(0);

    // Malformed cookie returns false and leaves DB untouched.
    expect(await recordMemberFirstTouch({
      db: mockDb(),
      adminEmails: 'admin@fonthead.dev',
      userId: 'u-bad',
      email: 'bad@example.test',
      cookieHeader: `${FIRST_TOUCH_COOKIE_NAME}=not-valid-json`,
      siteHostname: 'fonthead.dev',
    })).toBe(false);
    expect(calls).toHaveLength(0);

    // Non-admin new account (same hook used by email sign-up and first-time Google OAuth) persists once.
    const fixedNow = new Date('2026-11-27T12:00:00.000Z');
    expect(await recordMemberFirstTouch({
      db: mockDb(1),
      adminEmails: 'admin@fonthead.dev',
      userId: 'u-new',
      email: 'maker@example.test',
      cookieHeader: validCookie,
      siteHostname: 'fonthead.dev',
      now: fixedNow,
    })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('WHERE id = ? AND source_recorded_at IS NULL');
    expect(calls[0].args).toEqual(['external.example', '/ai-font-generator', 'test', '', '', '2026-11-27T12:00:00.000Z', 'u-new']);

    // Already-recorded user (0 rows changed) returns false.
    expect(await recordMemberFirstTouch({
      db: mockDb(0),
      adminEmails: 'admin@fonthead.dev',
      userId: 'u-new',
      email: 'maker@example.test',
      cookieHeader: validCookie,
      siteHostname: 'fonthead.dev',
      now: fixedNow,
    })).toBe(false);

    // D1 error is swallowed so sign-up is never blocked.
    expect(await recordMemberFirstTouch({
      db: mockDb(1, true),
      adminEmails: 'admin@fonthead.dev',
      userId: 'u-err',
      email: 'err@example.test',
      cookieHeader: validCookie,
      siteHostname: 'fonthead.dev',
    })).toBe(false);
  });
});
