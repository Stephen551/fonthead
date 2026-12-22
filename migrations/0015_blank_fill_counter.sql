-- Per-session counter for visitors who named blanks and built (ADR 0107). No
-- characters, no sheet details. Add-only with DEFAULT 0 so older code keeps running.
ALTER TABLE analytics_sessions ADD COLUMN blank_fill_count INTEGER NOT NULL DEFAULT 0;
