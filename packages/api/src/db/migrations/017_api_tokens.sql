-- Migration 017: add api_tokens for admin-minted service tokens on /api/integrations/v1 (ADR 0014).
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'integrations:read',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT current_timestamp,
  last_used_at TEXT,
  expires_at INTEGER,
  revoked_at TEXT
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS api_tokens_token_hash_idx ON api_tokens(token_hash);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS api_tokens_created_by_idx ON api_tokens(created_by);
