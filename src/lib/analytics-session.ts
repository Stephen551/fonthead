export const ANALYTICS_SESSION_KEY = 'fh-analytics-session-v1';
export const ANALYTICS_EXCLUDE_KEY = 'fh-analytics-exclude';
export const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

// The commit the client bundle was built from (astro.config.mjs defines it).
// Every maker event sends it, so the server can tell a client that predates
// it (no clientBuild at all) from a current one that could not keep a session.
declare const __CLIENT_BUILD__: string;
export const ANALYTICS_CLIENT_BUILD = typeof __CLIENT_BUILD__ === 'string' && __CLIENT_BUILD__ ? __CLIENT_BUILD__ : 'dev';

/**
 * Why a current client's event has no stored session (sent as sessionReason):
 * - memory_fallback: sessionStorage is unusable, so the event carries an ID
 *   kept in memory for the life of the page (still grouped into one session).
 * - storage_unavailable: sessionStorage is unusable and no in-memory ID could
 *   be created either, so the event has no session ID.
 * - id_unavailable: sessionStorage works but no random ID could be created.
 */
export const SESSION_REASONS = ['storage_unavailable', 'memory_fallback', 'id_unavailable'] as const;
export type SessionReason = (typeof SESSION_REASONS)[number];

/** How the server files an event in analytics_session_reasons. */
export type SessionGapReason = 'old_client' | 'storage_unavailable' | 'id_unavailable' | 'unknown' | 'memory_fallback';

const MAX_HOST_LEN = 120;
const MAX_PATH_LEN = 120;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Hostname only: lowercase ASCII labels separated by dots, no scheme/port/path/query.
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
// Clean URL path starting with a single '/', no query, hash, whitespace, control chars, or backslash.
const PATH_RE = /^\/(?!\/)[^\s?#\\]*$/;

export interface AnalyticsSessionRecord {
  id: string;
  firstPage: string;
  referrer: string;
  lastEventAt: number;
}

export interface AnalyticsSessionContext {
  sessionId: string;
  firstPage: string;
  referrer: string;
}

function normalizeHost(host: string | null | undefined): string {
  return (host || '').trim().toLowerCase().replace(/\.$/, '');
}

function isOwnHostname(refHost: string, ownHost: string): boolean {
  if (ownHost && refHost === ownHost) return true;
  const stripWww = (h: string) => h.replace(/^www\./, '');
  if (ownHost && stripWww(ownHost) === 'fonthead.dev' && stripWww(refHost) === 'fonthead.dev') {
    return true;
  }
  if (!ownHost && (refHost === 'fonthead.dev' || refHost === 'www.fonthead.dev')) {
    return true;
  }
  return false;
}

/**
 * Normalize a document referrer URL to hostname only.
 * Empty/unparseable/non-http(s) -> "direct".
 * Fonthead's own hostname -> "internal".
 */
export function normalizeSessionReferrer(
  referrer: string | null | undefined,
  siteHostname?: string | null,
): string {
  if (!referrer || !referrer.trim()) return 'direct';
  try {
    const parsed = new URL(referrer);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'direct';
    const refHost = normalizeHost(parsed.hostname);
    if (!refHost || refHost.length > MAX_HOST_LEN || !HOST_RE.test(refHost)) return 'direct';
    const ownHost = normalizeHost(siteHostname);
    if (isOwnHostname(refHost, ownHost)) return 'internal';
    return refHost;
  } catch {
    return 'direct';
  }
}

/** Sanitize an already-normalized referrer value arriving on the server. */
export function sanitizeSessionReferrer(
  raw: string | null | undefined,
  siteHostname?: string | null,
): string {
  if (!raw || !raw.trim()) return 'direct';
  const normalized = normalizeHost(raw);
  if (normalized === 'direct' || normalized === 'internal') return normalized;
  if (normalized.length <= MAX_HOST_LEN && HOST_RE.test(normalized)) {
    const ownHost = normalizeHost(siteHostname);
    return isOwnHostname(normalized, ownHost) ? 'internal' : normalized;
  }
  return 'direct';
}

/** Normalize a path or URL to a clean pathname with no query string or fragment. */
export function normalizeSessionFirstPage(pathOrHref: string | null | undefined): string {
  if (!pathOrHref || !pathOrHref.trim()) return '/';
  let path = pathOrHref.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return '/';
    }
  }
  path = path.split(/[?#]/)[0];
  if (!path.startsWith('/')) path = '/' + path;
  path = path.slice(0, MAX_PATH_LEN);
  return PATH_RE.test(path) ? path : '/';
}

/**
 * A random v4 UUID. Prefers crypto.randomUUID(); browsers without it (older
 * Safari, Chrome and Firefox) build one from crypto.getRandomValues(). Throws
 * only if the browser has no Web Crypto at all.
 */
export function createSessionId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') {
    try {
      return c.randomUUID();
    } catch {
      /* fall through to getRandomValues */
    }
  }
  if (!c || typeof c.getRandomValues !== 'function') throw new Error('no web crypto');
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function isValidSessionId(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function parseStoredSession(raw: string | null): AnalyticsSessionRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { id, firstPage, referrer, lastEventAt } = parsed;
    if (
      typeof id !== 'string' ||
      !UUID_RE.test(id) ||
      typeof firstPage !== 'string' ||
      firstPage.length > MAX_PATH_LEN ||
      !PATH_RE.test(firstPage) ||
      typeof referrer !== 'string' ||
      !referrer ||
      referrer.length > MAX_HOST_LEN ||
      typeof lastEventAt !== 'number' ||
      !Number.isFinite(lastEventAt)
    ) {
      return null;
    }
    return { id, firstPage, referrer, lastEventAt };
  } catch {
    return null;
  }
}

/**
 * Pure session state resolver: reuses an active session within the 30-minute
 * idle timeout (bumping lastEventAt), or creates a fresh session with a new
 * random UUID and reset firstPage/referrer when absent, malformed, or expired.
 */
export function resolveAnalyticsSession(input: {
  existingRaw: string | null;
  pathname: string;
  referrer: string;
  hostname: string;
  now?: number;
  createId?: () => string;
}): AnalyticsSessionRecord | null {
  const now = input.now ?? Date.now();
  const existing = parseStoredSession(input.existingRaw);
  if (existing && now - existing.lastEventAt <= SESSION_TIMEOUT_MS) {
    return {
      ...existing,
      lastEventAt: now,
    };
  }

  let id = '';
  try {
    id = input.createId ? input.createId() : createSessionId();
  } catch {
    return null;
  }
  if (!isValidSessionId(id)) return null;

  return {
    id,
    firstPage: normalizeSessionFirstPage(input.pathname),
    referrer: normalizeSessionReferrer(input.referrer, input.hostname),
    lastEventAt: now,
  };
}

export type MakerFunnelEvent =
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
  | 'publish_ok';

/**
 * File an event in analytics_session_reasons, or return null when it needs no
 * filing (it has a stored session). An event with no clientBuild at all comes
 * from a client built before clientBuild existed: old_client. A current
 * client's sessionless event is filed under the reason it sent, or 'unknown'
 * if it sent none. An event grouped by an in-memory ID is filed as
 * memory_fallback, so storage-blocked visits stay visible.
 */
export function classifySessionGap(opts: {
  hasSessionId: boolean;
  clientBuild?: string | null;
  sessionReason?: string | null;
}): SessionGapReason | null {
  if (opts.hasSessionId) return opts.clientBuild && opts.sessionReason === 'memory_fallback' ? 'memory_fallback' : null;
  if (!opts.clientBuild) return 'old_client';
  if (opts.sessionReason === 'storage_unavailable' || opts.sessionReason === 'id_unavailable') return opts.sessionReason;
  return 'unknown';
}

/**
 * Update the per-session counter row in D1 alongside the daily funnel counter.
 * Events arriving without a valid session ID increment analytics_sessionless_events
 * and, by reason, analytics_session_reasons; events grouped by an in-memory ID
 * are also counted there as memory_fallback.
 * Never throws so analytics storage issues can never break the maker.
 */
export async function recordSessionEvent(opts: {
  db: D1Database;
  event: MakerFunnelEvent;
  sessionId?: string | null;
  firstPage?: string | null;
  referrer?: string | null;
  siteHostname?: string | null;
  clientBuild?: string | null;
  sessionReason?: string | null;
  signedIn: boolean;
  nowIso: string;
  day: string;
}): Promise<boolean> {
  // Detail of the blank_fill sent with it: a daily count only (ADR 0107).
  if (opts.event === 'blank_fill_kind') return false;
  try {
    const hasSessionId = isValidSessionId(opts.sessionId);
    const gap = classifySessionGap({ hasSessionId, clientBuild: opts.clientBuild, sessionReason: opts.sessionReason });
    if (gap) {
      // Separate from the session row so a missing reasons table (migration
      // not applied yet) never costs the session or sessionless counts.
      await opts.db
        .prepare(
          `INSERT INTO analytics_session_reasons (day, reason, count) VALUES (?, ?, 1)
           ON CONFLICT(day, reason) DO UPDATE SET count = count + 1`,
        )
        .bind(opts.day, gap)
        .run()
        .catch(() => {});
    }
    if (!hasSessionId) {
      await opts.db
        .prepare(
          `INSERT INTO analytics_sessionless_events (day, count) VALUES (?, 1)
           ON CONFLICT(day) DO UPDATE SET count = count + 1`,
        )
        .bind(opts.day)
        .run();
      return false;
    }

    const firstPage = normalizeSessionFirstPage(opts.firstPage);
    const referrer = sanitizeSessionReferrer(opts.referrer, opts.siteHostname);
    const signedIn = opts.signedIn ? 1 : 0;
    const count = (target: MakerFunnelEvent) => (opts.event === target ? 1 : 0);

    // Keep the four reader/blank counters in their own upsert so existing events
    // keep the original 16-column statement and never fail if migration 0014 is
    // not yet applied.
    if (
      opts.event === 'reader_run' ||
      opts.event === 'reader_applied' ||
      opts.event === 'blank_hold' ||
      opts.event === 'blank_build'
    ) {
      await opts.db
        .prepare(
          `INSERT INTO analytics_sessions (
             session_id, started_at, last_event_at, first_page, referrer, signed_in,
             reader_run_count, reader_applied_count, blank_hold_count, blank_build_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             started_at = CASE WHEN excluded.started_at < analytics_sessions.started_at THEN excluded.started_at ELSE analytics_sessions.started_at END,
             last_event_at = CASE WHEN excluded.last_event_at > analytics_sessions.last_event_at THEN excluded.last_event_at ELSE analytics_sessions.last_event_at END,
             signed_in = CASE WHEN analytics_sessions.signed_in = 1 OR excluded.signed_in = 1 THEN 1 ELSE 0 END,
             reader_run_count = analytics_sessions.reader_run_count + excluded.reader_run_count,
             reader_applied_count = analytics_sessions.reader_applied_count + excluded.reader_applied_count,
             blank_hold_count = analytics_sessions.blank_hold_count + excluded.blank_hold_count,
             blank_build_count = analytics_sessions.blank_build_count + excluded.blank_build_count`,
        )
        .bind(
          opts.sessionId,
          opts.nowIso,
          opts.nowIso,
          firstPage,
          referrer,
          signedIn,
          count('reader_run'),
          count('reader_applied'),
          count('blank_hold'),
          count('blank_build'),
        )
        .run();
      return true;
    }

    // Its own statement, so the events above keep working before migration 0015.
    if (opts.event === 'blank_fill') {
      await opts.db
        .prepare(
          `INSERT INTO analytics_sessions (
             session_id, started_at, last_event_at, first_page, referrer, signed_in, blank_fill_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             started_at = CASE WHEN excluded.started_at < analytics_sessions.started_at THEN excluded.started_at ELSE analytics_sessions.started_at END,
             last_event_at = CASE WHEN excluded.last_event_at > analytics_sessions.last_event_at THEN excluded.last_event_at ELSE analytics_sessions.last_event_at END,
             signed_in = CASE WHEN analytics_sessions.signed_in = 1 OR excluded.signed_in = 1 THEN 1 ELSE 0 END,
             blank_fill_count = analytics_sessions.blank_fill_count + excluded.blank_fill_count`,
        )
        .bind(opts.sessionId, opts.nowIso, opts.nowIso, firstPage, referrer, signedIn, 1)
        .run();
      return true;
    }

    const firstUploadAt = opts.event === 'sheet_drop' ? opts.nowIso : null;
    const firstDownloadAt = opts.event === 'download' ? opts.nowIso : null;

    await opts.db
      .prepare(
        `INSERT INTO analytics_sessions (
           session_id, started_at, last_event_at, first_page, referrer, signed_in,
           make_view_count, sheet_drop_count, sample_try_count, grid_print_count,
           build_ok_count, build_fail_count, download_count, publish_ok_count,
           first_upload_at, first_download_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           started_at = CASE WHEN excluded.started_at < analytics_sessions.started_at THEN excluded.started_at ELSE analytics_sessions.started_at END,
           last_event_at = CASE WHEN excluded.last_event_at > analytics_sessions.last_event_at THEN excluded.last_event_at ELSE analytics_sessions.last_event_at END,
           signed_in = CASE WHEN analytics_sessions.signed_in = 1 OR excluded.signed_in = 1 THEN 1 ELSE 0 END,
           make_view_count = analytics_sessions.make_view_count + excluded.make_view_count,
           sheet_drop_count = analytics_sessions.sheet_drop_count + excluded.sheet_drop_count,
           sample_try_count = analytics_sessions.sample_try_count + excluded.sample_try_count,
           grid_print_count = analytics_sessions.grid_print_count + excluded.grid_print_count,
           build_ok_count = analytics_sessions.build_ok_count + excluded.build_ok_count,
           build_fail_count = analytics_sessions.build_fail_count + excluded.build_fail_count,
           download_count = analytics_sessions.download_count + excluded.download_count,
           publish_ok_count = analytics_sessions.publish_ok_count + excluded.publish_ok_count,
           first_upload_at = CASE
             WHEN analytics_sessions.first_upload_at IS NULL THEN excluded.first_upload_at
             WHEN excluded.first_upload_at IS NULL THEN analytics_sessions.first_upload_at
             WHEN excluded.first_upload_at < analytics_sessions.first_upload_at THEN excluded.first_upload_at
             ELSE analytics_sessions.first_upload_at
           END,
           first_download_at = CASE
             WHEN analytics_sessions.first_download_at IS NULL THEN excluded.first_download_at
             WHEN excluded.first_download_at IS NULL THEN analytics_sessions.first_download_at
             WHEN excluded.first_download_at < analytics_sessions.first_download_at THEN excluded.first_download_at
             ELSE analytics_sessions.first_download_at
           END`,
      )
      .bind(
        opts.sessionId,
        opts.nowIso,
        opts.nowIso,
        firstPage,
        referrer,
        signedIn,
        count('make_view'),
        count('sheet_drop'),
        count('sample_try'),
        count('grid_print'),
        count('build_ok'),
        count('build_fail'),
        count('download'),
        count('publish_ok'),
        firstUploadAt,
        firstDownloadAt,
      )
      .run();
    return true;
  } catch {
    return false;
  }
}

/**
 * Core handler for the trackFunnel action. Writes the daily funnel counter
 * (and optional build failure detail / signed-in member_activity) before
 * updating the per-session store, and swallows errors so analytics can never
 * fail a maker request.
 */
export async function handleTrackFunnel(
  input: {
    event: MakerFunnelEvent;
    meta?: string;
    source: 'upload' | 'sample' | 'unknown';
    failure?: { kind: 'mono' | 'flat' | 'gradient'; message: string };
    sessionId?: string;
    firstPage?: string;
    referrer?: string;
    clientBuild?: string;
    sessionReason?: SessionReason;
  },
  deps: {
    db: D1Database;
    rateLimitCheck: () => Promise<boolean>;
    getAuthSession: () => Promise<{ user: { id: string; email: string } } | null>;
    isAdminEmail: (email: string | null | undefined) => boolean;
    formatFailureMessage: (message: string) => string;
    siteHostname?: string;
    now?: Date;
    recordSession?: typeof recordSessionEvent;
  },
): Promise<{ ok: true }> {
  try {
    const fresh = await deps.rateLimitCheck();
    if (!fresh) return { ok: true };
    const nowIso = (deps.now ?? new Date()).toISOString();
    const day = nowIso.slice(0, 10);
    const counter = deps.db
      .prepare(
        'INSERT INTO funnel (day, event, meta, count) VALUES (?,?,?,1) ON CONFLICT(day, event, meta) DO UPDATE SET count = count + 1',
      )
      .bind(day, input.event, input.meta || '');
    if (input.event === 'build_fail' && input.failure) {
      await deps.db.batch([
        counter,
        deps.db
          .prepare('INSERT INTO build_failures (kind, source, message) VALUES (?, ?, ?)')
          .bind(input.failure.kind, input.source, deps.formatFailureMessage(input.failure.message)),
      ]);
    } else {
      await counter.run();
    }
    const session = await deps.getAuthSession().catch(() => null);
    // Keep the owner's testing out of member adoption, retention, and session counts.
    const isAdminAccount = !!(session && deps.isAdminEmail(session.user.email));
    if (session && !isAdminAccount && ['make_view', 'build_ok', 'build_fail', 'download'].includes(input.event)) {
      await deps.db
        .prepare(
          `INSERT INTO member_activity (user_id, day, event, source, count) VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(user_id, day, event, source) DO UPDATE SET count = count + 1`,
        )
        .bind(session.user.id, day, input.event, input.source)
        .run();
    }
    if (!isAdminAccount) {
      const saveSession = deps.recordSession ?? recordSessionEvent;
      await saveSession({
        db: deps.db,
        event: input.event,
        sessionId: input.sessionId,
        firstPage: input.firstPage,
        referrer: input.referrer,
        clientBuild: input.clientBuild,
        sessionReason: input.sessionReason,
        siteHostname: deps.siteHostname,
        signedIn: !!session,
        nowIso,
        day,
      });
    }
  } catch {
    /* a lost count must never cost a user anything */
  }
  return { ok: true };
}

/**
 * Check whether this browser has opted out of analytics via the admin switch.
 * Fails open (false) if localStorage is unavailable or throws.
 */
export function isAnalyticsExcluded(): boolean {
  try {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return false;
    return localStorage.getItem(ANALYTICS_EXCLUDE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Automatically set the browser exclusion flag whenever a page loads with
 * data-admin="true", so signed-in admin visits do not increment daily funnel
 * totals while analytics_sessions skips them.
 */
export function syncAnalyticsExclusion(isAdmin: boolean): boolean {
  if (isAdmin) {
    setAnalyticsExcluded(true);
    return true;
  }
  return isAnalyticsExcluded();
}

/**
 * Persist the owner browser exclusion flag in localStorage.
 * Clears any stored analytics session when turning exclusion on.
 */
export function setAnalyticsExcluded(excluded: boolean): boolean {
  try {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return false;
    if (excluded) {
      localStorage.setItem(ANALYTICS_EXCLUDE_KEY, '1');
      try {
        sessionStorage.removeItem(ANALYTICS_SESSION_KEY);
      } catch {
        /* ignore sessionStorage errors */
      }
    } else {
      localStorage.removeItem(ANALYTICS_EXCLUDE_KEY);
    }
    return true;
  } catch {
    return false;
  }
}

type StoredTouch =
  | { kind: 'ok'; ctx: AnalyticsSessionContext }
  | { kind: 'excluded' }
  | { kind: 'storage_failed' }
  | { kind: 'id_failed' };

/** Read/create/refresh the stored session, saying why when there is none. */
function touchStoredSession(now?: number): StoredTouch {
  if (isAnalyticsExcluded()) return { kind: 'excluded' };
  let existingRaw: string | null;
  try {
    if (typeof window === 'undefined' || typeof sessionStorage === 'undefined' || !sessionStorage) {
      return { kind: 'storage_failed' };
    }
    existingRaw = sessionStorage.getItem(ANALYTICS_SESSION_KEY);
  } catch {
    return { kind: 'storage_failed' };
  }
  let next: AnalyticsSessionRecord | null;
  try {
    next = resolveAnalyticsSession({
      existingRaw,
      pathname: location.pathname,
      referrer: document.referrer,
      hostname: location.hostname,
      now,
    });
  } catch {
    next = null;
  }
  if (!next) return { kind: 'id_failed' };
  try {
    sessionStorage.setItem(ANALYTICS_SESSION_KEY, JSON.stringify(next));
  } catch {
    return { kind: 'storage_failed' };
  }
  return { kind: 'ok', ctx: { sessionId: next.id, firstPage: next.firstPage, referrer: next.referrer } };
}

/**
 * Read/create/refresh the visit session in sessionStorage.
 * Returns null if excluded, or if sessionStorage is unavailable or throws.
 * Page loads call this to start the session; maker events use
 * analyticsEventFields(), which also covers the storage-blocked case.
 */
export function touchAnalyticsSession(now?: number): AnalyticsSessionContext | null {
  const t = touchStoredSession(now);
  return t.kind === 'ok' ? t.ctx : null;
}

// The in-memory session for a page whose sessionStorage is unusable. It lives
// as long as the page does; the maker is one page, so the visit still groups.
let memorySession: AnalyticsSessionContext | null = null;

/** Test hook: forget the in-memory session, as a page reload would. */
export function resetMemorySessionForTests(): void {
  memorySession = null;
}

export interface AnalyticsEventFields {
  clientBuild: string;
  sessionId?: string;
  firstPage?: string;
  referrer?: string;
  sessionReason?: SessionReason;
}

/**
 * The session fields for one maker event, worked out at the moment the event
 * is sent. Never relies on another script having started the session and
 * never reuses a value captured earlier: it reads, creates or refreshes the
 * stored session itself, falls back to an in-memory ID when sessionStorage is
 * missing, null or throws, and says why when it has no stored session.
 */
export function analyticsEventFields(now?: number): AnalyticsEventFields {
  const clientBuild = ANALYTICS_CLIENT_BUILD;
  const t = touchStoredSession(now);
  if (t.kind === 'ok') return { clientBuild, ...t.ctx };
  if (t.kind === 'excluded') return { clientBuild };
  if (t.kind === 'id_failed') return { clientBuild, sessionReason: 'id_unavailable' };
  if (!memorySession) {
    try {
      memorySession = {
        sessionId: createSessionId(),
        firstPage: normalizeSessionFirstPage(location.pathname),
        referrer: normalizeSessionReferrer(document.referrer, location.hostname),
      };
    } catch {
      return { clientBuild, sessionReason: 'storage_unavailable' };
    }
  }
  return { clientBuild, ...memorySession, sessionReason: 'memory_fallback' };
}
