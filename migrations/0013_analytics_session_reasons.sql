-- Why maker events arrive without a stored session (ADR 0088). One counter
-- per day and reason; no PII. Reasons:
--   old_client          no clientBuild: a bundle built before ADR 0088
--   storage_unavailable sessionStorage unusable and no in-memory ID possible
--   id_unavailable      sessionStorage fine but no random ID could be made
--   unknown             a current client sent no session ID and no reason
--   memory_fallback     grouped by an in-memory ID (has a session ID; counted
--                       here so storage-blocked visits stay visible)
CREATE TABLE analytics_session_reasons (
  day TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('old_client', 'storage_unavailable', 'id_unavailable', 'unknown', 'memory_fallback')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, reason)
);

INSERT OR IGNORE INTO analytics_start(feature) VALUES ('session_reasons');
