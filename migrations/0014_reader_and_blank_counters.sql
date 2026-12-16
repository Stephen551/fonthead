-- Per-session counters for the sheet reader and blank-build paths (no PII, no
-- sheet details). Add-only with DEFAULT 0 so older code keeps running cleanly.
ALTER TABLE analytics_sessions ADD COLUMN reader_run_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE analytics_sessions ADD COLUMN reader_applied_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE analytics_sessions ADD COLUMN blank_hold_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE analytics_sessions ADD COLUMN blank_build_count INTEGER NOT NULL DEFAULT 0;
