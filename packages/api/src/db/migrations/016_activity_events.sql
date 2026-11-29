-- Migration 016: add activity_events and activity_event_targets for the Activity log (#166, #169),
-- and record activity_tracking_started_at once in settings.
-- connected_app_id intentionally has no foreign key so pruning expired Connected apps keeps working.
CREATE TABLE IF NOT EXISTS activity_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL DEFAULT current_timestamp,
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'succeeded',
  actor_type TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id),
  actor_name TEXT,
  actor_role TEXT,
  channel TEXT NOT NULL,
  connected_app_id TEXT,
  connected_app_name TEXT,
  target_type TEXT,
  target_id TEXT,
  target_label TEXT,
  request_id TEXT,
  summary TEXT,
  redacted_at TEXT,
  redacted_by INTEGER REFERENCES users(id),
  count INTEGER NOT NULL DEFAULT 1
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_activity_events_occurred_at_id ON activity_events(occurred_at, id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_activity_events_actor_occurred ON activity_events(actor_user_id, occurred_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_activity_events_category_occurred ON activity_events(category, occurred_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_activity_events_action_occurred ON activity_events(action, occurred_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_activity_events_connected_app ON activity_events(connected_app_id, id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_activity_events_request_id ON activity_events(request_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS activity_event_targets (
  event_id INTEGER NOT NULL REFERENCES activity_events(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id, event_id, relation)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_activity_event_targets_event_id ON activity_event_targets(event_id);--> statement-breakpoint
INSERT INTO settings (key, user_id, value)
SELECT 'activity_tracking_started_at', NULL, json_quote(current_timestamp)
WHERE NOT EXISTS (
  SELECT 1 FROM settings WHERE key = 'activity_tracking_started_at' AND user_id IS NULL
);
