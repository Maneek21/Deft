-- When a web session's refresh token was last replaced, so a renewal whose
-- answer was lost can be asked for again for a short time
-- (apps/api/src/lib/web-sessions.ts, rotateWebSession). Add-only: one column
-- without a default, so existing sessions keep working and an older server,
-- which never names it, runs unchanged. It holds a time, never a token.
-- No IF NOT EXISTS: a same-named leftover fails the upgrade instead of being
-- recorded as applied.
ALTER TABLE web_sessions ADD COLUMN refresh_rotated_at timestamptz;
