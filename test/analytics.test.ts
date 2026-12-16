import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  analyticsWindow,
  summarizeFunnel,
  summarizeMembers,
  summarizeSessions,
  medianUploadsPerSession,
  topNUploadShare,
  minutesBetween,
  countChange,
  type SessionRow,
} from '../src/lib/analytics';
import {
  ANALYTICS_EXCLUDE_KEY,
  ANALYTICS_SESSION_KEY,
  SESSION_TIMEOUT_MS,
  analyticsEventFields,
  classifySessionGap,
  createSessionId,
  handleTrackFunnel,
  resetMemorySessionForTests,
  isAnalyticsExcluded,
  normalizeSessionFirstPage,
  normalizeSessionReferrer,
  recordSessionEvent,
  resolveAnalyticsSession,
  sanitizeSessionReferrer,
  setAnalyticsExcluded,
  syncAnalyticsExclusion,
  touchAnalyticsSession,
} from '../src/lib/analytics-session';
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

describe('browser analytics session', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('normalizes referrer to hostname only, internal for own host, and direct when empty', () => {
    expect(normalizeSessionReferrer('', 'fonthead.dev')).toBe('direct');
    expect(normalizeSessionReferrer('   ', 'fonthead.dev')).toBe('direct');
    expect(normalizeSessionReferrer('https://fonthead.dev/ai-font-generator?x=1', 'fonthead.dev')).toBe('internal');
    expect(normalizeSessionReferrer('https://www.fonthead.dev/make', 'fonthead.dev')).toBe('internal');
    expect(normalizeSessionReferrer('http://localhost:4321/ai-font-generator', 'localhost')).toBe('internal');
    expect(normalizeSessionReferrer('https://News.Example.ORG:8443/post?q=secret#top', 'fonthead.dev')).toBe('news.example.org');
    expect(normalizeSessionReferrer('javascript:alert(1)', 'fonthead.dev')).toBe('direct');
    expect(normalizeSessionReferrer('not-a-url', 'fonthead.dev')).toBe('direct');

    expect(sanitizeSessionReferrer('direct', 'fonthead.dev')).toBe('direct');
    expect(sanitizeSessionReferrer('internal', 'fonthead.dev')).toBe('internal');
    expect(sanitizeSessionReferrer('fonthead.dev', 'fonthead.dev')).toBe('internal');
    expect(sanitizeSessionReferrer('Example.COM', 'fonthead.dev')).toBe('example.com');
    expect(sanitizeSessionReferrer('https://evil.com/path', 'fonthead.dev')).toBe('direct');
  });

  it('normalizes first page path without query string or fragment', () => {
    expect(normalizeSessionFirstPage('/ai-font-generator?utm=1#hero')).toBe('/ai-font-generator');
    expect(normalizeSessionFirstPage('https://fonthead.dev/handwriting?a=b')).toBe('/handwriting');
    expect(normalizeSessionFirstPage('')).toBe('/');
    expect(normalizeSessionFirstPage('//evil.com')).toBe('/');
  });

  it('reuses session ID within 30 minutes and rotates ID, firstPage, and referrer after 30 minutes', () => {
    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    const t0 = 1_700_000_000_000;

    const first = resolveAnalyticsSession({
      existingRaw: null,
      pathname: '/ai-font-generator',
      referrer: 'https://google.com/search?q=font',
      hostname: 'fonthead.dev',
      now: t0,
      createId: () => id1,
    });
    expect(first).toEqual({
      id: id1,
      firstPage: '/ai-font-generator',
      referrer: 'google.com',
      lastEventAt: t0,
    });

    // Exactly 30 minutes later: still the same session, keeping original firstPage & referrer.
    const atBoundary = resolveAnalyticsSession({
      existingRaw: JSON.stringify(first),
      pathname: '/make',
      referrer: 'https://fonthead.dev/ai-font-generator',
      hostname: 'fonthead.dev',
      now: t0 + SESSION_TIMEOUT_MS,
      createId: () => id2,
    });
    expect(atBoundary).toEqual({
      id: id1,
      firstPage: '/ai-font-generator',
      referrer: 'google.com',
      lastEventAt: t0 + SESSION_TIMEOUT_MS,
    });

    // 1 ms past 30 minutes: new session ID, reset firstPage and referrer.
    const expired = resolveAnalyticsSession({
      existingRaw: JSON.stringify(atBoundary),
      pathname: '/make',
      referrer: 'https://fonthead.dev/ai-font-generator',
      hostname: 'fonthead.dev',
      now: t0 + SESSION_TIMEOUT_MS + SESSION_TIMEOUT_MS + 1,
      createId: () => id2,
    });
    expect(expired).toEqual({
      id: id2,
      firstPage: '/make',
      referrer: 'internal',
      lastEventAt: t0 + SESSION_TIMEOUT_MS * 2 + 1,
    });
  });

  it('persists in sessionStorage and returns null cleanly if sessionStorage throws', () => {
    window.history.replaceState({}, '', '/ai-font-generator?x=1');
    const ctx1 = touchAnalyticsSession(1000);
    expect(ctx1).toEqual({
      sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      firstPage: '/ai-font-generator',
      referrer: 'direct',
    });
    expect(sessionStorage.getItem(ANALYTICS_SESSION_KEY)).toBeTruthy();

    window.history.replaceState({}, '', '/make');
    const ctx2 = touchAnalyticsSession(2000);
    expect(ctx2).toEqual(ctx1);

    // When sessionStorage throws, returns null without throwing.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    expect(touchAnalyticsSession(3000)).toBeNull();
  });

  it('upserts session counters and counts events without a session ID separately', async () => {
    const calls: { sql: string; args: unknown[] }[] = [];
    const mockDb = (shouldThrow = false) => ({
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (shouldThrow) throw new Error('d1 unavailable');
            calls.push({ sql, args });
            return { meta: { changes: 1 } };
          },
        }),
      }),
    }) as unknown as D1Database;

    const ok = await recordSessionEvent({
      db: mockDb(),
      event: 'sheet_drop',
      sessionId: '11111111-1111-4111-8111-111111111111',
      firstPage: '/ai-font-generator?x=1',
      referrer: 'fonthead.dev',
      siteHostname: 'fonthead.dev',
      signedIn: false,
      nowIso: '2026-12-13T18:00:00.000Z',
      day: '2026-12-13',
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('INSERT INTO analytics_sessions');
    expect(calls[0].args).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '2026-12-13T18:00:00.000Z',
      '2026-12-13T18:00:00.000Z',
      '/ai-font-generator',
      'internal',
      0,
      0, 1, 0, 0, 0, 0, 0, 0,
      '2026-12-13T18:00:00.000Z',
      null,
    ]);

    const noId = await recordSessionEvent({
      db: mockDb(),
      event: 'download',
      sessionId: undefined,
      signedIn: false,
      nowIso: '2026-12-13T18:01:00.000Z',
      day: '2026-12-13',
    });
    expect(noId).toBe(false);
    // A payload with no clientBuild is an old client: filed by reason, then
    // counted in the unchanged sessionless total.
    expect(calls).toHaveLength(3);
    expect(calls[1].sql).toContain('INSERT INTO analytics_session_reasons');
    expect(calls[1].args).toEqual(['2026-12-13', 'old_client']);
    expect(calls[2].sql).toContain('INSERT INTO analytics_sessionless_events');
    expect(calls[2].args).toEqual(['2026-12-13']);

    // Swallows D1 errors so maker events never fail.
    expect(await recordSessionEvent({
      db: mockDb(true),
      event: 'build_ok',
      sessionId: '11111111-1111-4111-8111-111111111111',
      signedIn: true,
      nowIso: '2026-12-13T18:02:00.000Z',
      day: '2026-12-13',
    })).toBe(false);
  });

  it('toggles browser exclusion in localStorage and clears session storage when enabled', () => {
    expect(isAnalyticsExcluded()).toBe(false);
    expect(touchAnalyticsSession(1000)).not.toBeNull();
    expect(sessionStorage.getItem(ANALYTICS_SESSION_KEY)).toBeTruthy();

    expect(setAnalyticsExcluded(true)).toBe(true);
    expect(localStorage.getItem(ANALYTICS_EXCLUDE_KEY)).toBe('1');
    expect(isAnalyticsExcluded()).toBe(true);
    expect(sessionStorage.getItem(ANALYTICS_SESSION_KEY)).toBeNull();
    expect(touchAnalyticsSession(2000)).toBeNull();

    expect(setAnalyticsExcluded(false)).toBe(true);
    expect(localStorage.getItem(ANALYTICS_EXCLUDE_KEY)).toBeNull();
    expect(isAnalyticsExcluded()).toBe(false);
    expect(touchAnalyticsSession(3000)).not.toBeNull();
  });

  it('auto-sets the browser exclusion flag when a page loads with data-admin="true"', () => {
    expect(touchAnalyticsSession(1000)).not.toBeNull();
    expect(sessionStorage.getItem(ANALYTICS_SESSION_KEY)).toBeTruthy();

    // Non-admin page load leaves the exclusion flag unset.
    expect(syncAnalyticsExclusion(false)).toBe(false);
    expect(localStorage.getItem(ANALYTICS_EXCLUDE_KEY)).toBeNull();

    // Admin page load sets localStorage exclusion automatically and clears any session.
    expect(syncAnalyticsExclusion(true)).toBe(true);
    expect(localStorage.getItem(ANALYTICS_EXCLUDE_KEY)).toBe('1');
    expect(sessionStorage.getItem(ANALYTICS_SESSION_KEY)).toBeNull();
    expect(touchAnalyticsSession(2000)).toBeNull();
  });

  it('still increments funnel daily counter and returns ok when recordSessionEvent throws', async () => {
    const funnelCounts = new Map<string, number>();
    const mockDb = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (sql.includes('INSERT INTO funnel')) {
              const key = `${args[0]}|${args[1]}|${args[2]}`;
              funnelCounts.set(key, (funnelCounts.get(key) ?? 0) + 1);
            }
            return { meta: { changes: 1 } };
          },
        }),
      }),
    } as unknown as D1Database;

    const throwingAsync = vi.fn(async () => {
      throw new Error('session store unavailable');
    });
    const throwingSync = vi.fn(() => {
      throw new Error('sync session store crash');
    });

    const fixedNow = new Date('2026-12-13T18:00:00.000Z');
    const res1 = await handleTrackFunnel(
      {
        event: 'build_ok',
        meta: 'mono',
        source: 'upload',
        sessionId: '11111111-1111-4111-8111-111111111111',
        firstPage: '/ai-font-generator?utm_source=test',
        referrer: 'direct',
      },
      {
        db: mockDb,
        rateLimitCheck: async () => true,
        getAuthSession: async () => null,
        isAdminEmail: () => false,
        formatFailureMessage: (m) => m,
        siteHostname: 'fonthead.dev',
        now: fixedNow,
        recordSession: throwingAsync,
      },
    );
    expect(res1).toEqual({ ok: true });
    expect(throwingAsync).toHaveBeenCalledTimes(1);
    expect(funnelCounts.get('2026-12-13|build_ok|mono')).toBe(1);

    const res2 = await handleTrackFunnel(
      {
        event: 'build_ok',
        meta: 'mono',
        source: 'upload',
        sessionId: '11111111-1111-4111-8111-111111111111',
        firstPage: '/ai-font-generator',
        referrer: 'direct',
      },
      {
        db: mockDb,
        rateLimitCheck: async () => true,
        getAuthSession: async () => null,
        isAdminEmail: () => false,
        formatFailureMessage: (m) => m,
        siteHostname: 'fonthead.dev',
        now: fixedNow,
        recordSession: throwingSync,
      },
    );
    expect(res2).toEqual({ ok: true });
    expect(throwingSync).toHaveBeenCalledTimes(1);
    expect(funnelCounts.get('2026-12-13|build_ok|mono')).toBe(2);
  });
});

// ADR 0088: maker events work out their session as they are sent, fall back to
// an in-memory ID when sessionStorage is unusable, and report why they have no
// stored session.
describe('maker event session fields', () => {
  const realStorage = Object.getOwnPropertyDescriptor(window, 'sessionStorage')!;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, 'sessionStorage', realStorage);
    localStorage.clear();
    sessionStorage.clear();
    resetMemorySessionForTests();
    window.history.replaceState({}, '', '/make');
  });

  const blockStorage = (how: 'missing' | 'null' | 'throws-on-access' | 'getItem-throws' | 'setItem-throws') => {
    const blocked = () => { throw new DOMException('blocked', 'SecurityError'); };
    if (how === 'missing') Object.defineProperty(window, 'sessionStorage', { configurable: true, get: () => undefined });
    if (how === 'null') Object.defineProperty(window, 'sessionStorage', { configurable: true, get: () => null });
    if (how === 'throws-on-access') Object.defineProperty(window, 'sessionStorage', { configurable: true, get: blocked });
    if (how === 'getItem-throws') vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    if (how === 'setItem-throws') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
  };

  it('(a) gives every event a session ID when the maker sends before any session exists', () => {
    // Nothing has called touchAnalyticsSession(): app.ts has not run.
    expect(sessionStorage.getItem(ANALYTICS_SESSION_KEY)).toBeNull();
    const events = ['make_view', 'sample_try', 'build_ok', 'download'].map((_, i) => analyticsEventFields(1000 + i));
    for (const f of events) {
      expect(f.sessionId).toMatch(UUID);
      expect(f.sessionReason).toBeUndefined();
      expect(f.clientBuild).toBeTruthy();
    }
    expect(new Set(events.map((f) => f.sessionId)).size).toBe(1);
    expect(JSON.parse(sessionStorage.getItem(ANALYTICS_SESSION_KEY)!).id).toBe(events[0].sessionId);
  });

  it('(a) reads the session at send time, never a value from mount', () => {
    const atMount = analyticsEventFields(1000);
    // The stored session is replaced after mount (a new visit after the idle
    // timeout, or another tab of code clearing it): the next event follows it.
    sessionStorage.removeItem(ANALYTICS_SESSION_KEY);
    const later = analyticsEventFields(2000);
    expect(later.sessionId).toMatch(UUID);
    expect(later.sessionId).not.toBe(atMount.sessionId);
    expect(JSON.parse(sessionStorage.getItem(ANALYTICS_SESSION_KEY)!).id).toBe(later.sessionId);
    const idle = analyticsEventFields(2000 + SESSION_TIMEOUT_MS + 1);
    expect(idle.sessionId).not.toBe(later.sessionId);
  });

  for (const how of ['missing', 'null', 'throws-on-access', 'getItem-throws', 'setItem-throws'] as const) {
    it(`(b) uses one in-memory ID for the page when sessionStorage is ${how}`, () => {
      window.history.replaceState({}, '', '/make?utm_source=x');
      blockStorage(how);
      const events = [0, 1, 2, 3].map((i) => analyticsEventFields(1000 + i));
      for (const f of events) {
        expect(f).toEqual({
          clientBuild: expect.any(String),
          sessionId: expect.stringMatching(UUID),
          firstPage: '/make',
          referrer: 'direct',
          sessionReason: 'memory_fallback',
        });
      }
      expect(new Set(events.map((f) => f.sessionId)).size).toBe(1);
      // touchAnalyticsSession keeps its contract: no stored session, null.
      expect(touchAnalyticsSession(5000)).toBeNull();
    });
  }

  it('(b) reports storage_unavailable when neither storage nor an in-memory ID is possible', () => {
    blockStorage('throws-on-access');
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => { throw new Error('no'); });
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => { throw new Error('no'); });
    expect(analyticsEventFields(1000)).toEqual({ clientBuild: expect.any(String), sessionReason: 'storage_unavailable' });
  });

  it('builds a v4 ID without crypto.randomUUID, and reports id_unavailable without any Web Crypto', () => {
    const randomUUID = globalThis.crypto.randomUUID;
    try {
      Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: undefined });
      expect(createSessionId()).toMatch(UUID);
      const f = analyticsEventFields(1000);
      expect(f.sessionId).toMatch(UUID);
      expect(f.sessionReason).toBeUndefined();
    } finally {
      Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: randomUUID });
    }
    sessionStorage.clear();
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => { throw new Error('no'); });
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => { throw new Error('no'); });
    expect(analyticsEventFields(2000)).toEqual({ clientBuild: expect.any(String), sessionReason: 'id_unavailable' });
  });

  it('sends nothing session-related for an excluded browser', () => {
    localStorage.setItem(ANALYTICS_EXCLUDE_KEY, '1');
    expect(analyticsEventFields(1000)).toEqual({ clientBuild: expect.any(String) });
  });

  it('(c) files a payload with no clientBuild as old_client', async () => {
    expect(classifySessionGap({ hasSessionId: false })).toBe('old_client');
    expect(classifySessionGap({ hasSessionId: false, sessionReason: 'storage_unavailable' })).toBe('old_client');
    expect(classifySessionGap({ hasSessionId: false, clientBuild: 'abc123', sessionReason: 'storage_unavailable' })).toBe('storage_unavailable');
    expect(classifySessionGap({ hasSessionId: false, clientBuild: 'abc123', sessionReason: 'id_unavailable' })).toBe('id_unavailable');
    expect(classifySessionGap({ hasSessionId: false, clientBuild: 'abc123' })).toBe('unknown');
    expect(classifySessionGap({ hasSessionId: true, clientBuild: 'abc123', sessionReason: 'memory_fallback' })).toBe('memory_fallback');
    expect(classifySessionGap({ hasSessionId: true, clientBuild: 'abc123' })).toBeNull();
    expect(classifySessionGap({ hasSessionId: true })).toBeNull();

    // End to end through the action handler, as the old maker bundle sends it.
    const writes: { sql: string; args: unknown[] }[] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => { writes.push({ sql, args }); return { meta: { changes: 1 } }; },
        }),
      }),
    } as unknown as Parameters<typeof recordSessionEvent>[0]['db'];
    const deps = {
      db,
      rateLimitCheck: async () => true,
      getAuthSession: async () => null,
      isAdminEmail: () => false,
      formatFailureMessage: (m: string) => m,
      siteHostname: 'fonthead.dev',
      now: new Date('2026-12-13T18:00:00.000Z'),
    };
    await handleTrackFunnel({ event: 'build_ok', meta: 'mono', source: 'upload' }, deps);
    const reasons = writes.filter((w) => w.sql.includes('analytics_session_reasons'));
    expect(reasons.map((w) => w.args)).toEqual([['2026-12-13', 'old_client']]);
    expect(writes.filter((w) => w.sql.includes('analytics_sessionless_events'))).toHaveLength(1);
    // The daily funnel counter is written exactly as before.
    expect(writes.filter((w) => w.sql.includes('INSERT INTO funnel')).map((w) => w.args)).toEqual([['2026-12-13', 'build_ok', 'mono']]);

    writes.length = 0;
    await handleTrackFunnel({ event: 'download', meta: 'otf', source: 'upload', clientBuild: 'abc123', sessionReason: 'storage_unavailable' }, deps);
    expect(writes.filter((w) => w.sql.includes('analytics_session_reasons')).map((w) => w.args)).toEqual([['2026-12-13', 'storage_unavailable']]);

    writes.length = 0;
    await handleTrackFunnel({
      event: 'download', meta: 'otf', source: 'upload', clientBuild: 'abc123', sessionReason: 'memory_fallback',
      sessionId: '33333333-3333-4333-8333-333333333333', firstPage: '/make', referrer: 'direct',
    }, deps);
    expect(writes.filter((w) => w.sql.includes('analytics_session_reasons')).map((w) => w.args)).toEqual([['2026-12-13', 'memory_fallback']]);
    expect(writes.filter((w) => w.sql.includes('analytics_sessionless_events'))).toHaveLength(0);
    expect(writes.filter((w) => w.sql.includes('INSERT INTO analytics_sessions'))).toHaveLength(1);
  });

  it('keeps counting the session when the reasons table is missing', async () => {
    const writes: string[] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: () => ({
          run: async () => {
            if (sql.includes('analytics_session_reasons')) throw new Error('no such table: analytics_session_reasons');
            writes.push(sql);
            return { meta: { changes: 1 } };
          },
        }),
      }),
    } as unknown as Parameters<typeof recordSessionEvent>[0]['db'];
    const ok = await recordSessionEvent({ db, event: 'download', signedIn: false, nowIso: '2026-12-13T18:00:00.000Z', day: '2026-12-13' });
    expect(ok).toBe(false);
    expect(writes.some((sql) => sql.includes('analytics_sessionless_events'))).toBe(true);
  });
});

describe('session analytics summary', () => {
  it('computes median uploads among sessions with at least 1 upload', () => {
    expect(medianUploadsPerSession([])).toBeNull();
    expect(medianUploadsPerSession([0, 0, 0])).toBeNull();
    expect(medianUploadsPerSession([0, 3])).toBe(3);
    expect(medianUploadsPerSession([0, 1, 9, 2])).toBe(2);
    expect(medianUploadsPerSession([0, 1, 2, 3, 10])).toBe(2.5);
    expect(medianUploadsPerSession([5, 1, 1, 2])).toBe(1.5);
  });

  it('computes the share of all uploads coming from the top 5 uploading sessions', () => {
    expect(topNUploadShare([])).toBeNull();
    expect(topNUploadShare([0, 0])).toBeNull();
    // Fewer than 5 uploading sessions -> 100%
    expect(topNUploadShare([0, 2, 3])).toBe(1);
    // Exactly 5 uploading sessions -> 100%
    expect(topNUploadShare([1, 2, 3, 4, 5])).toBe(1);
    // More than 5 uploading sessions -> top 5 sum / total
    // Top 5 of [10, 8, 6, 4, 2, 1, 1, 1, 1, 1] = 30; total = 35
    expect(topNUploadShare([1, 10, 1, 8, 1, 6, 1, 4, 1, 2])).toBeCloseTo(30 / 35, 10);
  });

  it('computes minutes from first upload to first download and summarizes by first page sorted by sessions', () => {
    expect(minutesBetween(null, '2026-12-13T12:05:00.000Z')).toBeNull();
    expect(minutesBetween('2026-12-13T12:00:00.000Z', null)).toBeNull();
    expect(minutesBetween('2026-12-13T12:05:00.000Z', '2026-12-13T12:00:00.000Z')).toBeNull();
    expect(minutesBetween('2026-12-13T12:00:00.000Z', '2026-12-13T12:02:30.000Z')).toBeCloseTo(2.5, 10);

    const makeSession = (over: Partial<SessionRow>): SessionRow => ({
      session_id: crypto.randomUUID(),
      started_at: '2026-12-13T12:00:00.000Z',
      last_event_at: '2026-12-13T12:01:00.000Z',
      first_page: '/make',
      referrer: 'direct',
      signed_in: 0,
      make_view_count: 1,
      sheet_drop_count: 0,
      sample_try_count: 0,
      grid_print_count: 0,
      build_ok_count: 0,
      build_fail_count: 0,
      download_count: 0,
      publish_ok_count: 0,
      first_upload_at: null,
      first_download_at: null,
      ...over,
    });

    const summary = summarizeSessions([
      makeSession({ first_page: '/make', sheet_drop_count: 0, download_count: 0 }),
      makeSession({ first_page: '/ai-font-generator', sheet_drop_count: 2, download_count: 1 }),
      makeSession({ first_page: '/ai-font-generator', sheet_drop_count: 4, download_count: 0 }),
      makeSession({ first_page: '/handwriting', sheet_drop_count: 1, download_count: 1 }),
      makeSession({ first_page: '/ai-font-generator', sheet_drop_count: 0, download_count: 0 }),
    ]);

    expect(summary.sessions).toBe(5);
    expect(summary.withUpload).toBe(3);
    expect(summary.withDownload).toBe(2);
    expect(summary.medianUploads).toBe(2);
    expect(summary.top5UploadShare).toBe(1);
    expect(summary.byFirstPage).toEqual([
      { firstPage: '/ai-font-generator', sessions: 3, withUpload: 2, withDownload: 1 },
      { firstPage: '/handwriting', sessions: 1, withUpload: 1, withDownload: 1 },
      { firstPage: '/make', sessions: 1, withUpload: 0, withDownload: 0 },
    ]);
  });

  it('tracks reader_run, reader_applied, blank_hold and blank_build in daily funnel, sessions, and session summaries', async () => {
    const writes: { sql: string; args: unknown[] }[] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            writes.push({ sql, args });
            return { meta: { changes: 1 } };
          },
        }),
      }),
    } as unknown as Parameters<typeof recordSessionEvent>[0]['db'];
    const deps = {
      db,
      rateLimitCheck: async () => true,
      getAuthSession: async () => null,
      isAdminEmail: () => false,
      formatFailureMessage: (m: string) => m,
      siteHostname: 'fonthead.dev',
      now: new Date('2026-12-16T12:00:00.000Z'),
    };
    const sid = '44444444-4444-4444-8444-444444444444';

    for (const ev of ['reader_run', 'reader_applied', 'blank_hold', 'blank_build'] as const) {
      await handleTrackFunnel(
        { event: ev, source: 'unknown', sessionId: sid, firstPage: '/make', referrer: 'direct', clientBuild: 'test' },
        deps,
      );
    }

    const funnelWrites = writes.filter((w) => w.sql.includes('INSERT INTO funnel')).map((w) => w.args);
    expect(funnelWrites).toEqual([
      ['2026-12-16', 'reader_run', ''],
      ['2026-12-16', 'reader_applied', ''],
      ['2026-12-16', 'blank_hold', ''],
      ['2026-12-16', 'blank_build', ''],
    ]);

    const sessionWrites = writes.filter((w) => w.sql.includes('INSERT INTO analytics_sessions')).map((w) => w.args);
    expect(sessionWrites).toHaveLength(4);
    // Columns 6..9 in bind order are reader_run, reader_applied, blank_hold, blank_build.
    expect(sessionWrites.map((a) => a.slice(6, 10))).toEqual([
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ]);

    const range = analyticsWindow('7', new Date('2026-12-16T12:00:00Z'));
    const funnelSummary = summarizeFunnel(
      [
        { day: '2026-12-16', event: 'reader_run', meta: '', count: 5 },
        { day: '2026-12-16', event: 'reader_applied', meta: '', count: 4 },
        { day: '2026-12-16', event: 'blank_hold', meta: '', count: 2 },
        { day: '2026-12-16', event: 'blank_build', meta: '', count: 3 },
      ],
      range,
    );
    expect(funnelSummary.current).toEqual({
      reader_run: 5,
      reader_applied: 4,
      blank_hold: 2,
      blank_build: 3,
    });

    const baseRow = (over: Partial<SessionRow>): SessionRow => ({
      session_id: crypto.randomUUID(),
      started_at: '2026-12-16T12:00:00.000Z',
      last_event_at: '2026-12-16T12:01:00.000Z',
      first_page: '/make',
      referrer: 'direct',
      signed_in: 0,
      make_view_count: 1,
      sheet_drop_count: 1,
      sample_try_count: 0,
      grid_print_count: 0,
      build_ok_count: 0,
      build_fail_count: 0,
      reader_run_count: 0,
      reader_applied_count: 0,
      blank_hold_count: 0,
      blank_build_count: 0,
      download_count: 0,
      publish_ok_count: 0,
      first_upload_at: '2026-12-16T12:00:10.000Z',
      first_download_at: null,
      ...over,
    });

    const sSummary = summarizeSessions([
      // Reader ran, applied, and built with blanks
      baseRow({ reader_run_count: 1, reader_applied_count: 1, blank_build_count: 1, build_ok_count: 1 }),
      // Reader ran, held on blanks with no build afterward
      baseRow({ reader_run_count: 1, blank_hold_count: 1, build_ok_count: 0 }),
      // Held on blanks first, then recovered and built -> NOT counted in heldOnBlanksNoBuild
      baseRow({ reader_run_count: 1, blank_hold_count: 1, build_ok_count: 1 }),
      // Plain trusted upload, reader did not run
      baseRow({ build_ok_count: 1 }),
    ]);
    expect(sSummary.withReaderRun).toBe(3);
    expect(sSummary.heldOnBlanksNoBuild).toBe(1);
    expect(sSummary.withBlankBuild).toBe(1);
  });
});
