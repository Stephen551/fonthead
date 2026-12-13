-- Per-session maker analytics counters (no PII: no IP, user-agent, fingerprint,
-- or member handle). Holds only session ID, timestamps, first page, referrer
-- host, signed-in flag, and per-event counts.
CREATE TABLE analytics_sessions (
  session_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  last_event_at TEXT NOT NULL,
  first_page TEXT NOT NULL,
  referrer TEXT NOT NULL,
  signed_in INTEGER NOT NULL DEFAULT 0 CHECK (signed_in IN (0, 1)),
  make_view_count INTEGER NOT NULL DEFAULT 0,
  sheet_drop_count INTEGER NOT NULL DEFAULT 0,
  sample_try_count INTEGER NOT NULL DEFAULT 0,
  grid_print_count INTEGER NOT NULL DEFAULT 0,
  build_ok_count INTEGER NOT NULL DEFAULT 0,
  build_fail_count INTEGER NOT NULL DEFAULT 0,
  download_count INTEGER NOT NULL DEFAULT 0,
  publish_ok_count INTEGER NOT NULL DEFAULT 0,
  first_upload_at TEXT,
  first_download_at TEXT
);
CREATE INDEX analytics_sessions_started ON analytics_sessions(started_at DESC);

-- Daily count of maker events that arrived with no session ID (e.g. sessionStorage blocked).
CREATE TABLE analytics_sessionless_events (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO analytics_start(feature) VALUES ('sessions');
