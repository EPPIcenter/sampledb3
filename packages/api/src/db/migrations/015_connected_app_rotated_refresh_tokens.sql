-- Migration 015: record every rotated refresh token hash for a Connected app so refresh token
-- reuse detection catches replay across any number of rotations, not only one rotation back.
CREATE TABLE IF NOT EXISTS connected_app_rotated_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  connected_app_id TEXT NOT NULL REFERENCES connected_apps(id) ON DELETE CASCADE,
  rotated_at TEXT NOT NULL DEFAULT current_timestamp
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS connected_app_rotated_refresh_tokens_app_id_idx ON connected_app_rotated_refresh_tokens(connected_app_id);--> statement-breakpoint
INSERT OR IGNORE INTO connected_app_rotated_refresh_tokens (token_hash, connected_app_id)
SELECT previous_refresh_token_hash, id
FROM connected_apps
WHERE previous_refresh_token_hash IS NOT NULL;
