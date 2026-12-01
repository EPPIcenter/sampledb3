-- Migration 019: External Location flag (#185).
-- Only a root Location (parent_id IS NULL) may set is_external; every descendant inherits it. The API
-- enforces root-only, and the Data Integrity Report flags a child Location holding the flag.
ALTER TABLE location ADD COLUMN is_external INTEGER NOT NULL DEFAULT 0;
