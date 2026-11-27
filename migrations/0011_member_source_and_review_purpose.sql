-- First-touch acquisition source on member accounts (recorded once at account
-- creation for non-admin accounts; null for pre-existing members and admins)
-- and optional post-rating purpose on maker reviews (set-once; null when skipped).
ALTER TABLE "user" ADD COLUMN "referrer_host" text;
ALTER TABLE "user" ADD COLUMN "landing_path" text;
ALTER TABLE "user" ADD COLUMN "utm_source" text;
ALTER TABLE "user" ADD COLUMN "utm_medium" text;
ALTER TABLE "user" ADD COLUMN "utm_campaign" text;
ALTER TABLE "user" ADD COLUMN "source_recorded_at" text;

INSERT OR IGNORE INTO analytics_start(feature) VALUES ('member_source');

ALTER TABLE maker_reviews ADD COLUMN purpose text CHECK (purpose IS NULL OR purpose IN ('personal', 'brand', 'gift', 'school', 'other'));
