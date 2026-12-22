export const ANALYTICS_EVENTS = [
  'make_view',
  'sheet_drop',
  'sample_try',
  'grid_print',
  'build_ok',
  'build_fail',
  'reader_run',
  'reader_applied',
  'blank_hold',
  'blank_build',
  'blank_fill',
  'blank_fill_kind',
  'download',
  'publish_ok',
  'library_download',
] as const;
export const ANALYTICS_LABELS: Record<string, string> = {
  make_view: 'Maker visits', sheet_drop: 'Sheet uploads', sample_try: 'Sample tries',
  grid_print: 'Template clicks', build_ok: 'Successful builds', build_fail: 'Failed builds',
  reader_run: 'Reader ran', reader_applied: 'Reader used', blank_hold: 'Held on blanks', blank_build: 'Built with blanks',
  blank_fill: 'Blanks filled', blank_fill_kind: 'Kinds filled',
  download: 'Maker downloads', publish_ok: 'Publishes', library_download: 'Library downloads',
};
export type FunnelRow = { day: string; event: string; meta: string; count: number };

/** UTC calendar windows include today; comparisons use the preceding equal window. */
export function analyticsWindow(value: string | null, now = new Date()) {
  const days = value === '7' ? 7 : value === '90' ? 90 : 30;
  const date = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset)).toISOString().slice(0, 10);
  return { days, start: date(1 - days), previousStart: date(1 - days * 2), end: date(0), dates: Array.from({ length: days }, (_, i) => date(1 - days + i)) };
}

export function summarizeFunnel(rows: FunnelRow[], range: ReturnType<typeof analyticsWindow>) {
  const current: Record<string, number> = {};
  const previous: Record<string, number> = {};
  const daily = range.dates.map(day => ({ day, counts: {} as Record<string, number> }));
  const byDay = new Map(daily.map(d => [d.day, d.counts]));
  const breakdowns = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.day < range.previousStart || r.day > range.end) continue;
    const totals = r.day >= range.start ? current : previous;
    totals[r.event] = (totals[r.event] ?? 0) + r.count;
    const counts = byDay.get(r.day);
    if (!counts) continue;
    counts[r.event] = (counts[r.event] ?? 0) + r.count;
    if (r.meta || ['build_ok', 'build_fail', 'download'].includes(r.event)) {
      if (!breakdowns.has(r.event)) breakdowns.set(r.event, new Map());
      const detail = breakdowns.get(r.event)!;
      const label = r.meta || 'Unspecified';
      detail.set(label, (detail.get(label) ?? 0) + r.count);
    }
  }
  const completed = (current.build_ok ?? 0) + (current.build_fail ?? 0);
  return { current, previous, daily, breakdowns, successRate: completed ? Math.round(100 * (current.build_ok ?? 0) / completed) : null };
}

export function countChange(current: number, previous: number) {
  if (!previous) return current ? 'No events in previous period' : 'No change';
  const change = Math.round((current - previous) / previous * 100);
  return `${change > 0 ? '+' : ''}${change}% vs previous period`;
}

export function summarizeMembers(members: { builds: number; downloads: number; first_build: string | null; last_build: string | null }[]) {
  return {
    builders: members.filter(m => m.builds > 0).length,
    downloaders: members.filter(m => m.downloads > 0).length,
    returning: members.filter(m => m.first_build && m.last_build && m.first_build < m.last_build).length,
  };
}

export type SessionRow = {
  session_id: string;
  started_at: string;
  last_event_at: string;
  first_page: string;
  referrer: string;
  signed_in: number;
  make_view_count: number;
  sheet_drop_count: number;
  sample_try_count: number;
  grid_print_count: number;
  build_ok_count: number;
  build_fail_count: number;
  reader_run_count?: number;
  reader_applied_count?: number;
  blank_hold_count?: number;
  blank_build_count?: number;
  blank_fill_count?: number;
  download_count: number;
  publish_ok_count: number;
  first_upload_at: string | null;
  first_download_at: string | null;
};

/** Median upload count among sessions with at least 1 upload; null when none uploaded. */
export function medianUploadsPerSession(uploadCounts: number[]): number | null {
  const positive = uploadCounts.filter(n => n >= 1).sort((a, b) => a - b);
  if (!positive.length) return null;
  const mid = Math.floor(positive.length / 2);
  return positive.length % 2 === 1 ? positive[mid] : (positive[mid - 1] + positive[mid]) / 2;
}

/** Fraction of all uploads coming from the top N sessions by upload count; null when total uploads is 0. */
export function topNUploadShare(uploadCounts: number[], topN = 5): number | null {
  const positive = uploadCounts.filter(n => n >= 1).sort((a, b) => b - a);
  const total = positive.reduce((sum, n) => sum + n, 0);
  if (!total) return null;
  const topSum = positive.slice(0, topN).reduce((sum, n) => sum + n, 0);
  return topSum / total;
}

export function minutesBetween(firstUploadAt: string | null, firstDownloadAt: string | null): number | null {
  if (!firstUploadAt || !firstDownloadAt) return null;
  const start = Date.parse(firstUploadAt);
  const end = Date.parse(firstDownloadAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return (end - start) / 60_000;
}

export function formatUtcTimestamp(iso: string): string {
  return iso.length >= 19 ? `${iso.slice(0, 10)} ${iso.slice(11, 19)}` : iso;
}

export function summarizeSessions(sessions: SessionRow[]) {
  const uploadCounts = sessions.map(s => s.sheet_drop_count);
  const byPage = new Map<string, { firstPage: string; sessions: number; withUpload: number; withDownload: number }>();
  for (const s of sessions) {
    const entry = byPage.get(s.first_page) ?? { firstPage: s.first_page, sessions: 0, withUpload: 0, withDownload: 0 };
    entry.sessions += 1;
    if (s.sheet_drop_count >= 1) entry.withUpload += 1;
    if (s.download_count >= 1) entry.withDownload += 1;
    byPage.set(s.first_page, entry);
  }
  const byFirstPage = [...byPage.values()].sort(
    (a, b) => b.sessions - a.sessions || a.firstPage.localeCompare(b.firstPage),
  );
  return {
    sessions: sessions.length,
    withUpload: sessions.filter(s => s.sheet_drop_count >= 1).length,
    withDownload: sessions.filter(s => s.download_count >= 1).length,
    medianUploads: medianUploadsPerSession(uploadCounts),
    top5UploadShare: topNUploadShare(uploadCounts, 5),
    withReaderRun: sessions.filter(s => (s.reader_run_count ?? 0) >= 1).length,
    heldOnBlanksNoBuild: sessions.filter(s => (s.blank_hold_count ?? 0) >= 1 && s.build_ok_count === 0 && (s.blank_build_count ?? 0) === 0).length,
    withBlankBuild: sessions.filter(s => (s.blank_build_count ?? 0) >= 1).length,
    withBlankFill: sessions.filter(s => (s.blank_fill_count ?? 0) >= 1).length,
    byFirstPage,
  };
}
