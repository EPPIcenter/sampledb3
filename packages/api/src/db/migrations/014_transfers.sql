-- Migration 014: add empty transfers table for short-lived single-file MCP transfer links
-- (downloads in #153, uploads in #154 and #156).
-- Tokens are stored only as SHA-256 hex hashes; file bytes live in the staging directory beside the database.
CREATE TABLE IF NOT EXISTS transfers (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  direction TEXT NOT NULL,
  purpose TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  connected_app_id TEXT NOT NULL REFERENCES connected_apps(id),
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  size_bytes INTEGER,
  content_sha256 TEXT,
  validated_content_sha256 TEXT,
  metadata TEXT,
  expires_at INTEGER NOT NULL,
  uploaded_at TEXT,
  consumed_at TEXT,
  created_at TEXT NOT NULL DEFAULT current_timestamp
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS transfers_token_hash_idx ON transfers(token_hash);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_expires_at_idx ON transfers(expires_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_user_id_idx ON transfers(user_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_connected_app_id_idx ON transfers(connected_app_id);
