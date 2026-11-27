# ADR 0086 — Member first-touch source tracking and optional post-rating review purpose

**Status:** Accepted
**Date:** 2026-11-27
**Extends:** [ADR 0067](0067-first-download-maker-reviews.md), [ADR 0068](0068-admin-usage-and-member-adoption.md)

## Context

The admin dashboard (`Analytics & moderation`) showed member adoption counts and maker reviews, but could not answer two basic product questions: where new members came from, and what makers are using their generated fonts for.

Both additions had to preserve the existing privacy and UX guarantees:
- No full referrer URLs or query strings stored (they can carry search queries or personal data).
- No third-party sharing (nothing sent to GA4 or external services).
- Zero added fields or friction on sign-up, and no blocking of sign-up if capture data is missing, malformed, or fails to write.
- Pre-existing members (and accounts created without capture) must never be mislabeled as `direct`.
- Reviews must continue to save the star rating first, identically to ADR 0067, with the purpose question strictly optional, one-tap, set-once, and free of free-text moderation load.

## Decision

1. **First-touch browser capture (`src/lib/first-touch.ts`, `src/scripts/app.ts`, `src/layouts/Base.astro`).**
   On a visitor's first page load, `syncFirstTouch` records a bounded JSON payload containing only `referrer_host` (external hostname only; empty for same-host, missing, or non-HTTP referrers), `landing_path` (pathname only; query string and fragment stripped), and `utm_source`, `utm_medium`, `utm_campaign` (if present). It persists in `localStorage` (`fh-first-touch-v1`) and a first-party `SameSite=Lax` cookie (`fh_ft`) so the value reaches server-side auth routes, including top-level OAuth redirects. Subsequent page loads never overwrite an existing value. Admin sessions (`data-admin="true"` from `Base.astro`) skip capture and clear stored values. Consistent with GA4 (ADR 0058), no visitor consent banner gates this storage; consent remains a product/legal decision for the owner.

2. **Server-side account-creation persistence (`src/lib/auth.ts`, `src/pages/api/auth/[...all].ts`, `migrations/0011_member_source_and_review_purpose.sql`).**
   Add nullable columns `referrer_host`, `landing_path`, `utm_source`, `utm_medium`, `utm_campaign`, and `source_recorded_at` to `"user"`, and record the tracking start date in `analytics_start` (`feature = 'member_source'`). Inside Better Auth's `databaseHooks.user.create.after`, read and strictly validate `fh_ft` (shape, allowed keys, hostname/path regexes, length limits), exclude admin emails via `isAdminEmail(env.ADMIN_EMAILS, user.email)`, and execute a write-once `UPDATE "user" ... WHERE id = ? AND source_recorded_at IS NULL`. Because the hook only runs on `"user"` creation, both email/password sign-up and first-time Google sign-in are covered, while returning sign-ins (including from fresh browsers or Google) never modify source fields. All errors are caught so source tracking can never block sign-up. Deleting an account deletes the `"user"` row and its source columns automatically.

3. **Member adoption table columns (`src/components/AdminAnalytics.astro`).**
   Add "Came from" and "First page" columns to the Member adoption table. "Came from" displays `utm_source`, else `referrer_host`, else `direct` **only** when `landing_path` was recorded; when `landing_path` is null, both columns display `—` so unknown history is never conflated with `direct`. Display a caveat line below the table using `analytics_start` (`Source recorded since <date>. Earlier members show —.`).

4. **Set-once review purpose follow-up (`src/components/ReviewPrompt.tsx`, `src/actions/reviews.ts`, `src/lib/reviews.ts`, `src/pages/admin.astro`).**
   Add nullable constrained column `purpose` (`personal | brand | gift | school | other`) to `maker_reviews`. Leave `submitMakerReview` and its `ON CONFLICT(id) DO NOTHING` insert untouched. After `submitMakerReview` succeeds, show "What's this font for?" with five one-tap buttons (`Personal project`, `Logo or brand`, `Gift`, `School`, `Something else`) and a visible `Skip` button. Skipping leaves `purpose` as `NULL`. Choosing an option calls a separate action `setMakerReviewPurpose` which validates against the 5-value enum, checks rate limit and soft-ban, and executes `UPDATE maker_reviews SET purpose = ? WHERE id = ? AND purpose IS NULL` — making it set-once and incapable of altering rating, message, or display permission. Admin displays the chosen label next to each review and all-time counts per option.

## Alternatives rejected

- **Writing source fields from the client on `/sign-up` or `/account`:** Could not reliably distinguish first-time Google OAuth sign-ups from returning Google sign-ins in the browser without heuristics.
- **Showing `direct` when `referrer_host` and `utm_source` are null/empty:** Would misclassify pre-existing members and non-captured sign-ups as `direct`.
- **Adding purpose to `submitMakerReview` or combining into one form:** Adds friction before rating submission and risks losing star ratings; updating via `submitMakerReview` would also violate ADR 0067's immutable-on-conflict insert.
- **Free-text purpose field:** Creates moderation and PII surface for little analytical gain.

## Consequences

- Apply migration `0011_member_source_and_review_purpose.sql` (`npm run db:apply:remote`) before merging/deploying code that selects the new columns (per ADR 0028).
- Existing members created before the migration show `—` in both new columns.
- The `privacy.astro` page should be reviewed by Stephen to describe the first-touch localStorage/cookie storage, account-creation source fields, and optional review purpose choice.

## Evidence

- `migrations/0011_member_source_and_review_purpose.sql`
- `src/lib/first-touch.ts`, `src/lib/auth.ts`, `src/pages/api/auth/[...all].ts`, `src/layouts/Base.astro`, `src/scripts/app.ts`, `src/components/AdminAnalytics.astro`
- `src/lib/reviews.ts`, `src/actions/reviews.ts`, `src/actions/index.ts`, `src/components/ReviewPrompt.tsx`, `src/pages/admin.astro`
- Unit tests in `test/analytics.test.ts` and `test/reviews.test.ts`; browser e2e tests in `e2e/admin-analytics.spec.ts` and `e2e/reviews.spec.ts`.
