# ADR 0087 — Per-session maker analytics and browser exclusion switch

**Status:** Accepted. Amended by [ADR 0088](0088-session-reasons-and-memory-fallback.md), which adds an in-memory fallback and reports why events have no session.
**Date:** 2026-12-13
**Extends:** [ADR 0025](0025-anonymous-funnel-instrumentation.md), [ADR 0068](0068-admin-usage-and-member-adoption.md), [ADR 0086](0086-member-source-and-review-purpose.md)

## Context

The admin page's "Daily events" table showed roughly three successful builds for every maker download, but daily totals in `funnel(day, event, meta, count)` could not answer two operational questions:

1. Whether the build-to-download ratio reflects every visitor retrying, or a small number of heavy users uploading many sheets.
2. Which landing pages bring visitors who go on to upload a sheet and download a font.

Anonymous maker events carried no visit identifier, and while signed-in admin accounts were excluded from `member_activity`, the owner's signed-out browser testing still incremented analytics counters.

## Decision

1. **Browser session ID in `sessionStorage` (`src/lib/analytics-session.ts`, `src/scripts/app.ts`, `src/components/Maker.tsx`).**
   On the first page view of any site page, `touchAnalyticsSession()` generates a random UUID (`crypto.randomUUID()`) and stores `{ id, firstPage, referrer, lastEventAt }` in `sessionStorage` (`fh-analytics-session-v1`). No cookies and no extra network requests are sent for ordinary page views. If `lastEventAt` is more than 30 minutes old, a new UUID is generated and `firstPage` and `referrer` are reset. Referrers store hostname only: fonthead's own host becomes `"internal"`, and empty/non-HTTP(S) referrers become `"direct"`. Maker events already sent via `actions.trackFunnel` attach optional `sessionId`, `firstPage`, and `referrer`. If `sessionStorage` is unavailable or throws, events are sent with no session ID and the maker continues unaffected.

2. **Per-session D1 counter store (`migrations/0012_analytics_sessions.sql`, `src/actions/index.ts`).**
   Because existing funnel storage holds daily counters only (`funnel`), add a sibling table `analytics_sessions` with one row per `session_id` updated inside `trackFunnel` alongside the unchanged `funnel` and `member_activity` writes. Each row holds strictly: `session_id`, `started_at`, `last_event_at`, `first_page`, `referrer`, `signed_in` (0/1), per-event counts (`make_view_count`, `sheet_drop_count`, `sample_try_count`, `grid_print_count`, `build_ok_count`, `build_fail_count`, `download_count`, `publish_ok_count`), `first_upload_at`, and `first_download_at`. No IP addresses, user-agent strings, fingerprints, or member handles are stored. Events arriving from non-admin browsers without a valid session ID increment a separate daily counter table `analytics_sessionless_events(day, count)`. Admin accounts (`ADMIN_EMAILS`) are excluded from session recording. Existing `funnel` and `member_activity` records and calculations are left untouched.

3. **Owner browser exclusion switch (`src/components/AdminAnalytics.astro`, `src/lib/analytics-session.ts`, `src/components/Maker.tsx`, `src/scripts/app.ts`).**
   Add an accessible switch ("Exclude this browser from analytics") on the admin analytics panel backed by `localStorage` (`fh-analytics-exclude = '1'`), showing its live on/off state next to the control. Any page load with `data-admin="true"` sets this flag automatically so signed-in admin visits do not increment `funnel` daily totals while `analytics_sessions` skips them. While enabled, no maker funnel or library download events are sent from that browser, whether signed in or signed out.

4. **Admin "Sessions, 30 days" section (`src/components/AdminAnalytics.astro`, `src/lib/analytics.ts`).**
   Render a "Sessions, 30 days" panel below "Daily events" with:
   - Summary metrics: total sessions, sessions with >= 1 upload, sessions with >= 1 download, median uploads per uploading session, and share of all uploads from the top 5 sessions by upload count.
   - "By first page" table sorted by sessions descending.
   - "Sessions" table, newest first, capped at 1,000 rows, showing UTC start time, first page, referrer, per-event counts, minutes from first upload to first download (blank when no download or upload), and signed-in yes/no.
   - Tracking start note (`analytics_start` feature `'sessions'`) and count of events in the period that arrived with no session ID.

## Alternatives rejected

- **Converting `funnel` into a per-event log:** Unnecessary storage/query redesign and risks altering existing daily baseline queries.
- **Estimating historical sessions from pre-existing daily `funnel` totals:** Would present guessed counts alongside measured ones.
- **Using cookies or third-party analytics scripts:** Violates the site's zero-cookie, no-third-party requirement for maker analytics.
- **Falling back to an in-memory session ID when `sessionStorage` is blocked:** Would silently fabricate per-page IDs instead of honestly counting storage-blocked events under "no session ID". *(Superseded by ADR 0088: the fallback now exists, and every event it groups is labelled `memory_fallback`.)*

## Consequences

- Apply migration `0012_analytics_sessions.sql` (`npm run db:apply:remote`) before merging/deploying to `master` (per ADR 0028). Admin queries also catch missing-table errors defensively.
- Sessions are grouped strictly from the date migration `0012` ships; earlier activity remains in daily totals only.
- Review `src/pages/privacy.astro` to note the per-session random ID kept in `sessionStorage` and anonymous per-session maker counters.

## Evidence

- `migrations/0012_analytics_sessions.sql`
- `src/lib/analytics-session.ts`, `src/lib/analytics.ts`, `src/actions/index.ts`, `src/scripts/app.ts`, `src/components/Maker.tsx`, `src/components/AdminAnalytics.astro`
- Unit tests in `test/analytics.test.ts` (30-minute expiry rule, referrer normalization, median uploads, top-5 upload share, storage-blocked fallback, exclusion toggle, D1 upsert)
- Local Chromium + local D1 verification against `http://localhost:4321` covering unchanged `2026-11-27` baseline, multi-action single session, separate sessions, signed-out browser exclusion, `sessionStorage`-blocked build/download + sessionless counter, and raw D1 schema field audit.
