PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  username TEXT UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_login TEXT,
  deleted_at TEXT,
  approved_at TEXT
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS sessions_token_hash_idx ON sessions(token_hash);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS tag (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS unit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS study (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL UNIQUE,
  description TEXT,
  short_code TEXT NOT NULL UNIQUE,
  is_longitudinal INTEGER NOT NULL,
  lead_person TEXT NOT NULL,
  created TEXT NOT NULL,
  last_updated TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS study_title_idx ON study(title);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS study_short_code_idx ON study(short_code);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS study_subject (
  id INTEGER PRIMARY KEY,
  study_id INTEGER NOT NULL REFERENCES study(id),
  name TEXT NOT NULL,
  created TEXT NOT NULL,
  last_updated TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS study_subject_study_id_idx ON study_subject(study_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS study_subject_name_idx ON study_subject(name);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS study_subject_study_name_idx ON study_subject(study_id, name);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS control_definition (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  control_type TEXT NOT NULL CHECK (control_type IN ('blood', 'plasma_positive', 'plasma_negative', 'antibody', 'extraction', 'negative')),
  properties TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS control_batch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  control_definition_id INTEGER NOT NULL REFERENCES control_definition(id),
  name TEXT NOT NULL UNIQUE,
  production_date TEXT,
  properties TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS control_batch_control_definition_id_idx ON control_batch(control_definition_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS reagent (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  reagent_type TEXT NOT NULL,
  vendor TEXT,
  catalog_number TEXT,
  lot_number TEXT,
  received_date TEXT,
  expiration_date TEXT,
  storage_temp TEXT,
  properties TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cell_line (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  species TEXT NOT NULL,
  strain TEXT,
  source TEXT,
  properties TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS plasmid (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  backbone TEXT,
  insert_name TEXT,
  insert_size_bp INTEGER,
  resistance TEXT,
  source TEXT,
  properties TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS standard (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  standard_type TEXT NOT NULL,
  manufacturer TEXT,
  catalog_number TEXT,
  lot_number TEXT,
  properties TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS specimen_type (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL,
  last_updated TEXT NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS specimen (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  study_subject_id INTEGER REFERENCES study_subject(id),
  control_batch_id INTEGER REFERENCES control_batch(id),
  specimen_type_id INTEGER NOT NULL REFERENCES specimen_type(id),
  collection_date TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id),
  CHECK ((study_subject_id IS NOT NULL AND control_batch_id IS NULL) OR
         (study_subject_id IS NULL AND control_batch_id IS NOT NULL))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS specimen_study_subject_id_idx ON specimen(study_subject_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS specimen_control_batch_id_idx ON specimen(control_batch_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS specimen_collection_date_idx ON specimen(collection_date);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS specimen_specimen_type_id_idx ON specimen(specimen_type_id);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_specimen_study_subject_type_date ON specimen(study_subject_id, specimen_type_id, collection_date) WHERE study_subject_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_specimen_control_batch_type_date ON specimen(control_batch_id, specimen_type_id, collection_date) WHERE control_batch_id IS NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS storage_container (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  specimen_id INTEGER NOT NULL REFERENCES specimen(id),
  comment TEXT,
  total_quantity REAL DEFAULT 1.0,
  remaining_quantity REAL DEFAULT 1.0,
  unit_id INTEGER NOT NULL REFERENCES unit(id),
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id),
  archived_at TEXT,
  archived_by INTEGER REFERENCES users(id),
  archive_reason TEXT,
  archived_from_collection_type TEXT,
  archived_from_collection_id INTEGER,
  archived_from_collection_name TEXT,
  archived_from_position TEXT,
  archived_from_location_path TEXT
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS storage_container_specimen_id_idx ON storage_container(specimen_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS storage_container_archived_at_idx ON storage_container(archived_at) WHERE archived_at IS NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS storage_container_tag (
  storage_container_id INTEGER NOT NULL REFERENCES storage_container(id),
  tag_id INTEGER NOT NULL REFERENCES tag(id),
  PRIMARY KEY (storage_container_id, tag_id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS storage_container_tag_tag_id_idx ON storage_container_tag(tag_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS location (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES location(id),
  name TEXT NOT NULL,
  storage_type_id TEXT,
  description TEXT,
  can_contain_collections INTEGER NOT NULL DEFAULT 0,
  path TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id),
  is_external INTEGER NOT NULL DEFAULT 0,
  UNIQUE (parent_id, name),
  CHECK ((parent_id IS NULL AND storage_type_id IS NOT NULL) OR
         (parent_id IS NOT NULL AND storage_type_id IS NULL))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_location_parent_id ON location(parent_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_location_path ON location(path);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS micronix_plate (
  id INTEGER PRIMARY KEY,
  location_id INTEGER NOT NULL REFERENCES location(id),
  name TEXT NOT NULL UNIQUE,
  barcode TEXT UNIQUE,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS micronix_plate_location_id_idx ON micronix_plate(location_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS micronix_tube (
  id INTEGER PRIMARY KEY REFERENCES storage_container(id),
  collection_id INTEGER REFERENCES micronix_plate(id),
  barcode TEXT NOT NULL UNIQUE,
  position TEXT,
  CHECK (collection_id IS NOT NULL OR position IS NULL)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS micronix_tube_collection_position_idx ON micronix_tube(collection_id, position) WHERE position IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS micronix_tube_collection_id_idx ON micronix_tube(collection_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS micronix_tube_barcode_folded_idx ON micronix_tube(lower(trim(barcode)));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cryovial_box (
  id INTEGER PRIMARY KEY,
  location_id INTEGER NOT NULL REFERENCES location(id),
  name TEXT NOT NULL UNIQUE,
  barcode TEXT UNIQUE,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cryovial_box_location_id_idx ON cryovial_box(location_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS cryovial_tube (
  id INTEGER PRIMARY KEY REFERENCES storage_container(id),
  collection_id INTEGER REFERENCES cryovial_box(id),
  barcode TEXT,
  position TEXT,
  CHECK (collection_id IS NOT NULL OR position IS NULL)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS cryovial_tube_collection_position_idx ON cryovial_tube(collection_id, position) WHERE position IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cryovial_tube_collection_id_idx ON cryovial_tube(collection_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cryovial_tube_barcode_idx ON cryovial_tube(barcode);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cryovial_tube_barcode_folded_idx ON cryovial_tube(lower(trim(barcode)));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS box (
  id INTEGER PRIMARY KEY,
  location_id INTEGER NOT NULL REFERENCES location(id),
  name TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL,
  last_updated TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS bag (
  id INTEGER PRIMARY KEY,
  location_id INTEGER NOT NULL REFERENCES location(id),
  name TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL,
  last_updated TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS bag_location_id_idx ON bag(location_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sheet (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  box_id INTEGER REFERENCES box(id),
  bag_id INTEGER REFERENCES bag(id),
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id),
  UNIQUE (name, box_id, bag_id),
  CHECK ((box_id IS NOT NULL AND bag_id IS NULL) OR
         (box_id IS NULL AND bag_id IS NOT NULL) OR
         (box_id IS NULL AND bag_id IS NULL))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS sheet_box_name_idx ON sheet(box_id, name) WHERE box_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sheet_bag_id_idx ON sheet(bag_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS paper (
  id INTEGER PRIMARY KEY REFERENCES storage_container(id),
  sheet_id INTEGER REFERENCES sheet(id),
  sublabel TEXT
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS paper_sheet_id_sublabel_idx ON paper(sheet_id, sublabel);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS paper_sublabel_idx ON paper(sublabel);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS static_well (
  id INTEGER PRIMARY KEY REFERENCES storage_container(id),
  collection_id INTEGER REFERENCES micronix_plate(id),
  position TEXT,
  CHECK (collection_id IS NOT NULL OR position IS NULL)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS static_well_collection_position_idx ON static_well(collection_id, position) WHERE position IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS static_well_collection_id_idx ON static_well(collection_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS strain (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS storage_type (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER NOT NULL
);--> statement-breakpoint
INSERT INTO schema_version (version) VALUES (20);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS settings (
  key TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  value TEXT NOT NULL,
  PRIMARY KEY (key, user_id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS settings_user_id_idx ON settings(user_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS specimen_type_container_type (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  specimen_type_id INTEGER NOT NULL REFERENCES specimen_type(id) ON DELETE CASCADE,
  container_type TEXT NOT NULL CHECK (container_type IN ('paper', 'cryovial_tube', 'micronix_tube', 'static_well')),
  created TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (specimen_type_id, container_type)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS container_type_unit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_type TEXT NOT NULL CHECK (container_type IN ('paper', 'cryovial_tube', 'micronix_tube', 'static_well')),
  unit_id INTEGER NOT NULL REFERENCES unit(id) ON DELETE CASCADE,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (container_type, unit_id)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS container_derivation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_container_id INTEGER NOT NULL REFERENCES storage_container(id),
  child_container_id INTEGER NOT NULL REFERENCES storage_container(id),
  derivation_type TEXT NOT NULL,
  derivation_date TEXT,
  operator_id INTEGER REFERENCES users(id),
  protocol TEXT,
  notes TEXT,
  properties TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (parent_container_id != child_container_id),
  UNIQUE (child_container_id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_container_derivation_parent ON container_derivation(parent_container_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_container_derivation_child ON container_derivation(child_container_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_container_derivation_type ON container_derivation(derivation_type);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_container_derivation_date ON container_derivation(derivation_date);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  source TEXT NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  error_code TEXT,
  stack TEXT,
  context TEXT,
  user_id INTEGER,
  url TEXT,
  user_agent TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT,
  resolved_by INTEGER
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS error_logs_timestamp_idx ON error_logs(timestamp);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS error_logs_source_idx ON error_logs(source);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS error_logs_level_idx ON error_logs(level);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS error_logs_resolved_idx ON error_logs(resolved);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS qpcr_experiment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  template_format TEXT NOT NULL,
  status TEXT NOT NULL,
  standard_layout TEXT,
  plate_barcode TEXT,
  instrument_type TEXT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  last_updated TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS qpcr_experiment_status_idx ON qpcr_experiment(status);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS qpcr_experiment_target (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qpcr_experiment_id INTEGER NOT NULL REFERENCES qpcr_experiment(id) ON DELETE CASCADE,
  target_name TEXT NOT NULL,
  fluorophore TEXT,
  reporter TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE (qpcr_experiment_id, target_name)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS qpcr_experiment_target_experiment_idx ON qpcr_experiment_target(qpcr_experiment_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS qpcr_experiment_well (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qpcr_experiment_id INTEGER NOT NULL REFERENCES qpcr_experiment(id) ON DELETE CASCADE,
  well_position TEXT NOT NULL,
  barcode TEXT,
  storage_container_id INTEGER REFERENCES storage_container(id),
  specimen_id INTEGER REFERENCES specimen(id),
  content_type TEXT,
  standard_density REAL,
  cq REAL,
  starting_quantity REAL,
  cq_mean REAL,
  raw_sample_name TEXT,
  UNIQUE (qpcr_experiment_id, well_position)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS qpcr_experiment_well_experiment_idx ON qpcr_experiment_well(qpcr_experiment_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS qpcr_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qpcr_experiment_id INTEGER NOT NULL REFERENCES qpcr_experiment(id) ON DELETE CASCADE,
  instrument_type TEXT NOT NULL,
  run_started_at TEXT,
  run_ended_at TEXT,
  experiment_name TEXT,
  file_name TEXT,
  created TEXT NOT NULL DEFAULT current_timestamp,
  slope REAL,
  y_intercept REAL,
  r_squared REAL,
  efficiency REAL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS qpcr_run_experiment_idx ON qpcr_run(qpcr_experiment_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS qpcr_well_result (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qpcr_run_id INTEGER NOT NULL REFERENCES qpcr_run(id) ON DELETE CASCADE,
  well_position TEXT NOT NULL,
  target_name TEXT,
  sample_barcode TEXT,
  task TEXT,
  cq REAL,
  quantity REAL,
  standard_quantity REAL,
  amp_status TEXT,
  CONSTRAINT qpcr_well_result_run_well_target_unique UNIQUE (qpcr_run_id, well_position, target_name)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS qpcr_well_result_run_idx ON qpcr_well_result(qpcr_run_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS qpcr_amplification_data (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qpcr_well_result_id INTEGER NOT NULL REFERENCES qpcr_well_result(id) ON DELETE CASCADE,
  cycle INTEGER NOT NULL,
  rn REAL,
  delta_rn REAL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS qpcr_amplification_data_well_result_idx ON qpcr_amplification_data(qpcr_well_result_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS qpcr_experiment_well_specimen_idx ON qpcr_experiment_well(specimen_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT current_timestamp
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS oauth_clients_created_at_idx ON oauth_clients(created_at);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL,
  resource TEXT,
  scope TEXT,
  expires_at INTEGER NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT current_timestamp
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS oauth_authorization_codes_code_hash_idx ON oauth_authorization_codes(code_hash);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS oauth_authorization_codes_expires_at_idx ON oauth_authorization_codes(expires_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS oauth_authorization_codes_user_id_idx ON oauth_authorization_codes(user_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS connected_apps (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  access_token_hash TEXT NOT NULL,
  access_token_expires_at INTEGER NOT NULL,
  refresh_token_hash TEXT,
  previous_refresh_token_hash TEXT,
  refresh_token_expires_at INTEGER,
  scope TEXT,
  created_at TEXT NOT NULL DEFAULT current_timestamp,
  last_used_at TEXT,
  revoked_at TEXT
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS connected_apps_access_token_hash_idx ON connected_apps(access_token_hash);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS connected_apps_refresh_token_hash_idx ON connected_apps(refresh_token_hash);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS connected_apps_previous_refresh_token_hash_idx ON connected_apps(previous_refresh_token_hash);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS connected_apps_user_id_idx ON connected_apps(user_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS connected_apps_client_id_idx ON connected_apps(client_id);--> statement-breakpoint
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
CREATE INDEX IF NOT EXISTS transfers_connected_app_id_idx ON transfers(connected_app_id);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS connected_app_rotated_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  connected_app_id TEXT NOT NULL REFERENCES connected_apps(id) ON DELETE CASCADE,
  rotated_at TEXT NOT NULL DEFAULT current_timestamp
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS connected_app_rotated_refresh_tokens_app_id_idx ON connected_app_rotated_refresh_tokens(connected_app_id);--> statement-breakpoint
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
);--> statement-breakpoint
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
CREATE INDEX IF NOT EXISTS api_tokens_created_by_idx ON api_tokens(created_by);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_change_plans (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  connected_app_id TEXT NOT NULL REFERENCES connected_apps(id),
  status TEXT NOT NULL DEFAULT 'pending',
  operations_json TEXT NOT NULL,
  diff_json TEXT NOT NULL,
  preconditions_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT current_timestamp,
  approved_at TEXT,
  approved_by INTEGER REFERENCES users(id),
  rejected_at TEXT,
  rejected_by INTEGER REFERENCES users(id),
  applied_at TEXT
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mcp_change_plans_user_id_idx ON mcp_change_plans(user_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mcp_change_plans_connected_app_id_idx ON mcp_change_plans(connected_app_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mcp_change_plans_expires_at_idx ON mcp_change_plans(expires_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mcp_change_plans_status_idx ON mcp_change_plans(status);--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_locations AS
SELECT
  l.id,
  l.parent_id,
  l.name,
  COALESCE(l.path, l.name) AS path,
  l.description,
  l.can_contain_collections,
  l.is_external,
  st.name AS storage_type_name,
  l.created,
  l.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM location l
LEFT JOIN storage_type st ON CAST(st.id AS TEXT) = l.storage_type_id
LEFT JOIN users u_cr ON u_cr.id = l.created_by
LEFT JOIN users u_up ON u_up.id = l.updated_by;--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_collections AS
SELECT
  'micronix_plate' AS collection_type,
  mp.id,
  mp.name,
  mp.barcode,
  mp.location_id,
  COALESCE(l.path, l.name) AS location_path,
  NULL AS parent_collection_type,
  NULL AS parent_collection_id,
  mp.created,
  mp.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM micronix_plate mp
LEFT JOIN location l ON l.id = mp.location_id
LEFT JOIN users u_cr ON u_cr.id = mp.created_by
LEFT JOIN users u_up ON u_up.id = mp.updated_by
UNION ALL
SELECT
  'cryovial_box' AS collection_type,
  cb.id,
  cb.name,
  cb.barcode,
  cb.location_id,
  COALESCE(l.path, l.name) AS location_path,
  NULL AS parent_collection_type,
  NULL AS parent_collection_id,
  cb.created,
  cb.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM cryovial_box cb
LEFT JOIN location l ON l.id = cb.location_id
LEFT JOIN users u_cr ON u_cr.id = cb.created_by
LEFT JOIN users u_up ON u_up.id = cb.updated_by
UNION ALL
SELECT
  'box' AS collection_type,
  bx.id,
  bx.name,
  NULL AS barcode,
  bx.location_id,
  COALESCE(l.path, l.name) AS location_path,
  NULL AS parent_collection_type,
  NULL AS parent_collection_id,
  bx.created,
  bx.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM box bx
LEFT JOIN location l ON l.id = bx.location_id
LEFT JOIN users u_cr ON u_cr.id = bx.created_by
LEFT JOIN users u_up ON u_up.id = bx.updated_by
UNION ALL
SELECT
  'bag' AS collection_type,
  bg.id,
  bg.name,
  NULL AS barcode,
  bg.location_id,
  COALESCE(l.path, l.name) AS location_path,
  NULL AS parent_collection_type,
  NULL AS parent_collection_id,
  bg.created,
  bg.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM bag bg
LEFT JOIN location l ON l.id = bg.location_id
LEFT JOIN users u_cr ON u_cr.id = bg.created_by
LEFT JOIN users u_up ON u_up.id = bg.updated_by
UNION ALL
SELECT
  'sheet' AS collection_type,
  sh.id,
  sh.name,
  NULL AS barcode,
  COALESCE(bx.location_id, bg.location_id) AS location_id,
  COALESCE(l.path, l.name) AS location_path,
  CASE
    WHEN sh.box_id IS NOT NULL THEN 'box'
    WHEN sh.bag_id IS NOT NULL THEN 'bag'
    ELSE NULL
  END AS parent_collection_type,
  COALESCE(sh.box_id, sh.bag_id) AS parent_collection_id,
  sh.created,
  sh.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM sheet sh
LEFT JOIN box bx ON bx.id = sh.box_id
LEFT JOIN bag bg ON bg.id = sh.bag_id
LEFT JOIN location l ON l.id = COALESCE(bx.location_id, bg.location_id)
LEFT JOIN users u_cr ON u_cr.id = sh.created_by
LEFT JOIN users u_up ON u_up.id = sh.updated_by;--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_studies AS
SELECT
  s.id,
  s.short_code,
  s.title,
  s.description,
  s.lead_person,
  s.is_longitudinal,
  s.created,
  s.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM study s
LEFT JOIN users u_cr ON u_cr.id = s.created_by
LEFT JOIN users u_up ON u_up.id = s.updated_by;--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_subjects AS
SELECT
  ss.id,
  ss.study_id,
  s.short_code AS study_short_code,
  ss.name,
  ss.created,
  ss.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM study_subject ss
JOIN study s ON s.id = ss.study_id
LEFT JOIN users u_cr ON u_cr.id = ss.created_by
LEFT JOIN users u_up ON u_up.id = ss.updated_by;--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_control_definitions AS
SELECT
  cd.id,
  cd.name,
  cd.control_type,
  cd.properties,
  cd.created,
  cd.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM control_definition cd
LEFT JOIN users u_cr ON u_cr.id = cd.created_by
LEFT JOIN users u_up ON u_up.id = cd.updated_by;--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_control_batches AS
SELECT
  cb.id,
  cb.control_definition_id,
  cd.name AS control_definition_name,
  cd.control_type,
  cb.name,
  cb.production_date,
  cb.properties,
  cb.created,
  cb.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM control_batch cb
JOIN control_definition cd ON cd.id = cb.control_definition_id
LEFT JOIN users u_cr ON u_cr.id = cb.created_by
LEFT JOIN users u_up ON u_up.id = cb.updated_by;--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_specimens AS
SELECT
  sp.id,
  sp.specimen_type_id,
  st.name AS specimen_type_name,
  sp.collection_date,
  CASE
    WHEN sp.study_subject_id IS NOT NULL THEN 'subject'
    WHEN sp.control_batch_id IS NOT NULL THEN 'control'
    ELSE 'unknown'
  END AS source_type,
  ss.study_id,
  s.short_code AS study_short_code,
  sp.study_subject_id,
  ss.name AS subject_name,
  sp.control_batch_id,
  cb.name AS control_batch_name,
  cd.name AS control_definition_name,
  sp.created,
  sp.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM specimen sp
JOIN specimen_type st ON st.id = sp.specimen_type_id
LEFT JOIN study_subject ss ON ss.id = sp.study_subject_id
LEFT JOIN study s ON s.id = ss.study_id
LEFT JOIN control_batch cb ON cb.id = sp.control_batch_id
LEFT JOIN control_definition cd ON cd.id = cb.control_definition_id
LEFT JOIN users u_cr ON u_cr.id = sp.created_by
LEFT JOIN users u_up ON u_up.id = sp.updated_by;--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_containers AS
WITH RECURSIVE external_locations(id) AS (
  SELECT id FROM location WHERE parent_id IS NULL AND is_external = 1
  UNION
  SELECT child.id FROM location AS child JOIN external_locations ON child.parent_id = external_locations.id
)
SELECT
  sc.id,
  sc.specimen_id,
  CASE
    WHEN mt.id IS NOT NULL THEN 'micronix_tube'
    WHEN ct.id IS NOT NULL THEN 'cryovial_tube'
    WHEN p.id IS NOT NULL THEN 'paper'
    WHEN sw.id IS NOT NULL THEN 'static_well'
    ELSE 'unknown'
  END AS container_type,
  COALESCE(mt.barcode, ct.barcode) AS barcode,
  p.sublabel AS sublabel,
  CASE
    WHEN mt.id IS NOT NULL AND mt.collection_id IS NOT NULL THEN 'micronix_plate'
    WHEN ct.id IS NOT NULL AND ct.collection_id IS NOT NULL THEN 'cryovial_box'
    WHEN p.id IS NOT NULL AND p.sheet_id IS NOT NULL THEN 'sheet'
    WHEN sw.id IS NOT NULL AND sw.collection_id IS NOT NULL THEN 'micronix_plate'
    ELSE NULL
  END AS collection_type,
  COALESCE(mt.collection_id, ct.collection_id, p.sheet_id, sw.collection_id) AS collection_id,
  COALESCE(mp.name, cb.name, sh.name, swp.name) AS collection_name,
  sh.name AS sheet_name,
  COALESCE(mt.position, ct.position, sw.position) AS position,
  COALESCE(mp.location_id, cb.location_id, bx.location_id, bg.location_id, swp.location_id) AS location_id,
  COALESCE(loc.path, loc.name) AS location_path,
  CASE
    WHEN sc.archived_at IS NOT NULL THEN 'archived'
    WHEN COALESCE(mp.location_id, cb.location_id, bx.location_id, bg.location_id, swp.location_id) IN (SELECT id FROM external_locations) THEN 'off_site'
    ELSE 'on_site'
  END AS custody_status,
  sc.total_quantity,
  sc.remaining_quantity,
  u.symbol AS unit_symbol,
  sc.comment,
  (
    SELECT GROUP_CONCAT(t.name, ', ')
    FROM storage_container_tag sct
    JOIN tag t ON t.id = sct.tag_id
    WHERE sct.storage_container_id = sc.id
  ) AS tags,
  sc.archived_at,
  sc.archive_reason,
  u_arch.name AS archived_by_name,
  sc.archived_from_collection_type,
  sc.archived_from_collection_id,
  sc.archived_from_collection_name,
  sc.archived_from_position,
  sc.archived_from_location_path,
  sc.created,
  sc.last_updated,
  u_cr.name AS created_by_name,
  u_up.name AS updated_by_name
FROM storage_container sc
LEFT JOIN micronix_tube mt ON mt.id = sc.id
LEFT JOIN micronix_plate mp ON mp.id = mt.collection_id
LEFT JOIN cryovial_tube ct ON ct.id = sc.id
LEFT JOIN cryovial_box cb ON cb.id = ct.collection_id
LEFT JOIN paper p ON p.id = sc.id
LEFT JOIN sheet sh ON sh.id = p.sheet_id
LEFT JOIN box bx ON bx.id = sh.box_id
LEFT JOIN bag bg ON bg.id = sh.bag_id
LEFT JOIN static_well sw ON sw.id = sc.id
LEFT JOIN micronix_plate swp ON swp.id = sw.collection_id
LEFT JOIN location loc ON loc.id = COALESCE(mp.location_id, cb.location_id, bx.location_id, bg.location_id, swp.location_id)
LEFT JOIN unit u ON u.id = sc.unit_id
LEFT JOIN users u_arch ON u_arch.id = sc.archived_by
LEFT JOIN users u_cr ON u_cr.id = sc.created_by
LEFT JOIN users u_up ON u_up.id = sc.updated_by;--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_activity AS
SELECT
  ae.id,
  ae.occurred_at,
  ae.category,
  ae.action,
  ae.outcome,
  ae.actor_type,
  ae.actor_name,
  ae.channel,
  ae.connected_app_name,
  ae.target_type,
  ae.target_id,
  ae.target_label,
  ae.summary,
  ae.count
FROM activity_events ae
WHERE ae.category IN ('data', 'import', 'move', 'delete', 'reference');--> statement-breakpoint
PRAGMA foreign_keys=ON;
