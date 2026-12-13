export const ANALYTICS_SESSION_KEY = 'fh-analytics-session-v1';
export const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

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
    id = input.createId ? input.createId() : crypto.randomUUID();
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

/**
 * Read/create/refresh the visit session in sessionStorage.
 * Returns null if sessionStorage is unavailable or throws so events are sent
 * with no session ID and the maker never breaks.
 */
export function touchAnalyticsSession(now?: number): AnalyticsSessionContext | null {
  try {
    if (typeof window === 'undefined' || typeof sessionStorage === 'undefined') return null;
    const existingRaw = sessionStorage.getItem(ANALYTICS_SESSION_KEY);
    const next = resolveAnalyticsSession({
      existingRaw,
      pathname: location.pathname,
      referrer: document.referrer,
      hostname: location.hostname,
      now,
    });
    if (!next) return null;
    sessionStorage.setItem(ANALYTICS_SESSION_KEY, JSON.stringify(next));
    return {
      sessionId: next.id,
      firstPage: next.firstPage,
      referrer: next.referrer,
    };
  } catch {
    return null;
  }
}
