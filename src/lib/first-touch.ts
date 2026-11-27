import { isAdminEmail } from './util';

export const FIRST_TOUCH_STORAGE_KEY = 'fh-first-touch-v1';
export const FIRST_TOUCH_COOKIE_NAME = 'fh_ft';
export const FIRST_TOUCH_MAX_AGE_SEC = 60 * 60 * 24 * 90;

const MAX_COOKIE_RAW_LEN = 1024;
const MAX_HOST_LEN = 120;
const MAX_PATH_LEN = 120;
const MAX_UTM_LEN = 80;

// Hostname only: lowercase ASCII labels separated by dots, no scheme/port/path/query.
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
// Clean URL path starting with a single '/', no query, hash, whitespace, control chars, or backslash.
const PATH_RE = /^\/(?!\/)[^\s?#\\]*$/;
// Printable ASCII for UTM tags without HTML/query/fragment delimiters.
const UTM_RE = /^[\x20-\x7E]*$/;
const UTM_FORBIDDEN_RE = /[<>?&#]/;

export interface FirstTouch {
  referrer_host: string;
  landing_path: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
}

const ALLOWED_KEYS = new Set<keyof FirstTouch>([
  'referrer_host',
  'landing_path',
  'utm_source',
  'utm_medium',
  'utm_campaign',
]);

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

function cleanClientUtm(value: string | null): string {
  if (!value) return '';
  const trimmed = value.trim().replace(/[\x00-\x1F\x7F<>?&#]/g, '');
  return trimmed.slice(0, MAX_UTM_LEN);
}

/** Extract external referrer hostname only; same-host, non-http(s), or invalid referrers return ''. */
export function extractReferrerHost(referrer: string, siteHostname: string): string {
  if (!referrer) return '';
  try {
    const parsed = new URL(referrer);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const refHost = normalizeHost(parsed.hostname);
    const ownHost = normalizeHost(siteHostname);
    if (!refHost || !HOST_RE.test(refHost) || refHost.length > MAX_HOST_LEN) return '';
    if (ownHost && refHost === ownHost) return '';
    return refHost;
  } catch {
    return '';
  }
}

/** Build a sanitized first-touch payload from a browser page load. Query strings are never kept in landing_path or referrer_host. */
export function buildFirstTouch(input: {
  href: string;
  referrer: string;
  hostname?: string;
}): FirstTouch | null {
  try {
    const url = new URL(input.href);
    const ownHost = input.hostname ?? url.hostname;
    let path = url.pathname || '/';
    if (!path.startsWith('/')) path = '/' + path;
    // Strip any accidental query/hash/whitespace and bound length.
    path = path.split(/[?#]/)[0].slice(0, MAX_PATH_LEN);
    if (!PATH_RE.test(path)) return null;

    return {
      referrer_host: extractReferrerHost(input.referrer, ownHost),
      landing_path: path,
      utm_source: cleanClientUtm(url.searchParams.get('utm_source')),
      utm_medium: cleanClientUtm(url.searchParams.get('utm_medium')),
      utm_campaign: cleanClientUtm(url.searchParams.get('utm_campaign')),
    };
  } catch {
    return null;
  }
}

/** Strictly validate an untrusted serialized first-touch JSON payload (e.g. from browser cookie).
 *  Returns null for missing, malformed, or oversized input so bad data can never block sign-up or pollute D1. */
export function parseFirstTouch(raw: string | null | undefined, siteHostname?: string): FirstTouch | null {
  if (!raw || typeof raw !== 'string' || raw.length > MAX_COOKIE_RAW_LEN) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key as keyof FirstTouch)) return null;
  }

  const landingPath = obj.landing_path;
  const referrerHostRaw = obj.referrer_host;
  const utmSource = obj.utm_source;
  const utmMedium = obj.utm_medium;
  const utmCampaign = obj.utm_campaign;

  if (
    typeof landingPath !== 'string' ||
    typeof referrerHostRaw !== 'string' ||
    typeof utmSource !== 'string' ||
    typeof utmMedium !== 'string' ||
    typeof utmCampaign !== 'string'
  ) {
    return null;
  }

  if (!landingPath || landingPath.length > MAX_PATH_LEN || !PATH_RE.test(landingPath)) return null;

  let referrerHost = '';
  if (referrerHostRaw !== '') {
    const normalized = normalizeHost(referrerHostRaw);
    if (normalized.length > MAX_HOST_LEN || !HOST_RE.test(normalized)) return null;
    const ownHost = siteHostname ? normalizeHost(siteHostname) : '';
    referrerHost = ownHost && normalized === ownHost ? '' : normalized;
  }

  for (const utm of [utmSource, utmMedium, utmCampaign]) {
    if (utm.length > MAX_UTM_LEN || !UTM_RE.test(utm) || UTM_FORBIDDEN_RE.test(utm)) return null;
  }

  return {
    referrer_host: referrerHost,
    landing_path: landingPath,
    utm_source: utmSource.trim(),
    utm_medium: utmMedium.trim(),
    utm_campaign: utmCampaign.trim(),
  };
}

/** Read and validate the first-touch cookie from a Cookie header string. */
export function readFirstTouchCookie(cookieHeader: string | null | undefined, siteHostname?: string): FirstTouch | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name !== FIRST_TOUCH_COOKIE_NAME) continue;
    const rawValue = part.slice(idx + 1).trim();
    if (!rawValue || rawValue.length > MAX_COOKIE_RAW_LEN) return null;
    try {
      return parseFirstTouch(decodeURIComponent(rawValue), siteHostname);
    } catch {
      return null;
    }
  }
  return null;
}

/** Format the Member adoption table's "Came from" and "First page" cells.
 *  Shows 'direct' ONLY when landing_path was recorded and both utm_source and referrer_host are empty.
 *  A null/empty landing_path means capture did not run (or predates tracking) and renders '—'. */
export function formatMemberSource(row: {
  landing_path: string | null;
  referrer_host: string | null;
  utm_source: string | null;
}): { cameFrom: string; firstPage: string } {
  if (!row.landing_path) {
    return { cameFrom: '—', firstPage: '—' };
  }
  const cameFrom = row.utm_source || row.referrer_host || 'direct';
  return { cameFrom, firstPage: row.landing_path };
}

function writeFirstTouchCookie(ft: FirstTouch): void {
  try {
    const encoded = encodeURIComponent(JSON.stringify(ft));
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=${encoded}; Path=/; SameSite=Lax; Max-Age=${FIRST_TOUCH_MAX_AGE_SEC}${secure}`;
  } catch {
    /* ignore cookie write failures */
  }
}

export function clearFirstTouchBrowser(): void {
  try {
    localStorage.removeItem(FIRST_TOUCH_STORAGE_KEY);
  } catch {
    /* private mode */
  }
  try {
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=; Path=/; SameSite=Lax; Max-Age=0${secure}`;
  } catch {
    /* ignore */
  }
}

function hasFirstTouchCookie(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(';').some((part) => {
    const idx = part.indexOf('=');
    return idx !== -1 && part.slice(0, idx).trim() === FIRST_TOUCH_COOKIE_NAME;
  });
}

/** Capture first-touch once per browser. Never overwrites an existing value.
 *  Admin sessions skip capture and clear any stored value so admin visits are never recorded. */
export function syncFirstTouch(isAdmin: boolean): FirstTouch | null {
  if (isAdmin) {
    clearFirstTouchBrowser();
    return null;
  }

  const ownHost = location.hostname;
  let rawStorage: string | null = null;
  try {
    rawStorage = localStorage.getItem(FIRST_TOUCH_STORAGE_KEY);
  } catch {
    /* private mode */
  }
  const hasCookie = hasFirstTouchCookie(document.cookie);
  const existing = parseFirstTouch(rawStorage, ownHost);
  const fromCookie = readFirstTouchCookie(document.cookie, ownHost);

  if (rawStorage !== null) {
    if (existing && !hasCookie) writeFirstTouchCookie(existing);
    return existing;
  }
  if (hasCookie) {
    if (fromCookie) {
      try {
        localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, JSON.stringify(fromCookie));
      } catch {
        /* private mode */
      }
    }
    return fromCookie;
  }

  const captured = buildFirstTouch({
    href: location.href,
    referrer: document.referrer,
    hostname: ownHost,
  });
  if (!captured) return null;

  try {
    localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, JSON.stringify(captured));
  } catch {
    /* private mode */
  }
  writeFirstTouchCookie(captured);
  return captured;
}

/** Persist validated first-touch fields once when a non-admin account is created.
 *  Never throws: missing/malformed/oversized input or a D1 failure leaves source fields null
 *  and never blocks sign-up. */
export async function recordMemberFirstTouch(opts: {
  db: D1Database;
  adminEmails: string | undefined | null;
  userId: string;
  email: string;
  cookieHeader: string | null | undefined;
  siteHostname?: string;
  now?: Date;
}): Promise<boolean> {
  try {
    if (!opts.userId || isAdminEmail(opts.adminEmails, opts.email)) return false;
    const ft = readFirstTouchCookie(opts.cookieHeader, opts.siteHostname);
    if (!ft) return false;
    const recordedAt = (opts.now ?? new Date()).toISOString();
    const res = await opts.db
      .prepare(
        `UPDATE "user"
            SET referrer_host = ?,
                landing_path = ?,
                utm_source = ?,
                utm_medium = ?,
                utm_campaign = ?,
                source_recorded_at = ?
          WHERE id = ? AND source_recorded_at IS NULL`,
      )
      .bind(ft.referrer_host, ft.landing_path, ft.utm_source, ft.utm_medium, ft.utm_campaign, recordedAt, opts.userId)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  } catch {
    return false;
  }
}
