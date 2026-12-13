# ADR 0088 — Maker events report why they have no session, and fall back to an in-memory ID

**Status:** Accepted
**Date:** 2026-12-13
**Amends:** [ADR 0087](0087-per-session-admin-analytics.md) (supersedes its rejection of an in-memory fallback)

## Context

Hours after ADR 0087 shipped, maker events were still arriving with no session ID while other visitors got session rows. ADR 0087 counted those events, but couldn't say why they had no session ID.

Reading the code showed that the suspected race does not exist. `track()` in `Maker.tsx` already called `touchAnalyticsSession()` as each event was sent, not once at mount. That function creates the session itself, so the maker never depended on `app.ts` running first. A current client could still send no ID in two cases:

1. `sessionStorage` was missing or threw (blocked site data, some privacy modes), so `touchAnalyticsSession()` returned null.
2. `crypto.randomUUID()` was missing or threw. Chrome before 92, Safari before 15.4 and Firefox before 95 don't have it. Session creation then failed even though storage worked.

There was also a third case, outside today's code: a page loaded before the ADR 0087 deploy keeps running the old maker bundle, which never sends a session ID. `/_astro/*` bundles are cached for a year and marked `immutable` (`public/_headers`). Their names are content-hashed, so a fresh `/make` load (`Cache-Control: no-cache`) gets the new bundle. An already-open tab, or one restored from the back-forward cache, does not.

The fix should report the cause rather than guess it.

## Decision

1. **The session is worked out as each event is sent (`analyticsEventFields()` in `src/lib/analytics-session.ts`, used by `track()` in `Maker.tsx`).** It reads, creates or refreshes the stored session itself. It doesn't depend on another script having run, and it doesn't reuse a value captured at mount.

2. **ID creation no longer depends on `crypto.randomUUID()` (`createSessionId()`).** Browsers without it get a v4 UUID built from `crypto.getRandomValues()`. Creation fails only when the browser has no Web Crypto at all.

3. **In-memory fallback.** If `sessionStorage` is missing, null or throws on access, `getItem` or `setItem`, the page keeps one random ID in memory for as long as it's open and sends it with every event. The maker is a single page, so the visit still groups into one session row. ADR 0087 rejected this because it would "fabricate per-page IDs". But a per-page ID is exactly one maker visit, and each event filed this way is labelled (point 4), so the count stays honest.

4. **Every event reports how it got its session.** Every `trackFunnel` call from the new client sends `clientBuild`: the 12-character git commit of the build, defined as `__CLIENT_BUILD__` in `astro.config.mjs`. When the client has no stored session, it also sends a `sessionReason`:
   - `memory_fallback`: storage is unusable, so the event carries the in-memory ID.
   - `storage_unavailable`: storage is unusable and no in-memory ID could be created either, so the event has no ID.
   - `id_unavailable`: storage works but no random ID could be created. This reason wasn't in the original request. It was added so that a Web Crypto failure isn't misreported as a storage failure.

   The server files each event in a new table, `analytics_session_reasons(day, reason, count)` (migration `0013`):
   - An event with no session ID and no `clientBuild` at all is filed as `old_client`.
   - An event with a `clientBuild` but no session ID is filed under the reason it sent. If it sent none, it's filed as `unknown`.
   - Events grouped by an in-memory ID are also filed as `memory_fallback`, so storage-blocked visits stay visible.

   `analytics_sessionless_events` keeps counting every event with no ID, exactly as before. The reasons table is written separately, and a failed write there is ignored. So if the migration is missing, the session and no-session counts are unaffected.

5. **Admin page.** The existing "no session ID" count is now followed by its breakdown by reason. No-ID events from before migration `0013` have no reason, so they are shown as "from before reasons were recorded" and the parts always add up to the total. A second line shows how many events were grouped by an in-memory session.

Unchanged: the `funnel` daily counters ("Daily events") and `member_activity` ("Member adoption") are written exactly as before. Nothing new identifies a person. No IP address, user agent or fingerprint is stored, and `clientBuild` is used for classification but not stored.

## Consequences

- Apply migration `0013_analytics_session_reasons.sql` to the remote D1 (`npm run db:apply:remote`) before deploying (per ADR 0028). If the deploy goes out first, the breakdown simply stays empty and nothing breaks.
- `old_client` should fall to near zero once tabs opened before ADR 0087 have closed. If it stays high, something else is posting events without `clientBuild` (for example a non-browser client), and that's worth looking into separately.
- A storage-blocked visitor who reloads the page gets a new in-memory ID, so one visit can appear as several sessions. The `memory_fallback` count shows how much this happens.
- There's no new client-side storage, so the privacy page needs no change: the in-memory ID never leaves the page except as the session ID already described there.

## Evidence

- `src/lib/analytics-session.ts`, `src/components/Maker.tsx`, `src/actions/index.ts`, `src/components/AdminAnalytics.astro`, `astro.config.mjs`, `migrations/0013_analytics_session_reasons.sql`
- Unit tests in `test/analytics.test.ts`, under "maker event session fields":
  - Events sent before any session exists all carry one ID.
  - The session is read at send time.
  - Storage that is missing, null or throwing (on access, on `getItem` or on `setItem`) leads to one in-memory ID per page.
  - `storage_unavailable` and `id_unavailable` are reported correctly.
  - IDs are created without `randomUUID`.
  - A payload with no `clientBuild` is filed as `old_client` and the funnel write is unchanged.
  - A missing reasons table is tolerated.
- `e2e/funnel.spec.ts`:
  - With the stored session wiped after the maker mounts, every event still carries a session ID.
  - With `sessionStorage` throwing on access, every event carries the same ID and local D1 holds one `analytics_sessions` row with all of the visit's events.
- `e2e/admin-analytics.spec.ts`: the reasons breakdown renders and adds up to the "no session ID" count.
