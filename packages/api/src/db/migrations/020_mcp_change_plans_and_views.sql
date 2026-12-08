-- Migration 020: add mcp_change_plans table for staged MCP write proposals and
-- curated read-only SQL views (v_*) for the MCP read-only query tool.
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
WHERE ae.category IN ('data', 'import', 'move', 'delete', 'reference');
