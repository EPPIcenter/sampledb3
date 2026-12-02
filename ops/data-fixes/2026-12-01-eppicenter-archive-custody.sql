-- One-time data fix for the EPPIcenter lab's SampleDB database ONLY.
--
-- DO NOT RUN THIS ON ANY OTHER DATABASE. It names rows by the ids they have in the EPPIcenter
-- production database (live arwen snapshot, 2026-12-01) and carries out that lab's decisions
-- for migrating its legacy `Archived` Tag and `Archived freezer` root Location to Container
-- custody (ADR 0015, #184) and External Locations (#185).
--
-- Run with `bun run data-fix` (packages/api/src/db/README.md, "One-time data fixes") after
-- starting the v19 release once so migrations 018 and 019 have run, then stopping it. Every
-- step is guarded, and a guard that fails aborts the fix, changing nothing:
--   - The first guard refuses any database other than the EPPIcenter one (checking Subject 66537
--     `3D7_0.05` in Study `CTRL`, micronix plate 1761 `EXVIVO-27`, root Location 1 `Archived
--     freezer`, and Tags 1..4 `Bad`, `Missing`, `Shipped`, `Archived`).
--   - The remaining guards refuse unreviewed rows (more tagged Containers than reviewed, any
--     `Shipped` or `Missing` Tag without `Archived`, conflicting secondary Tags, any `Archived`-
--     tagged Container that is already archived, has remaining quantity > 0, or has no subtype).
--
--   1. Convert the 6,483 Containers carrying the `Archived` Tag (id 4) into Archived containers:
--      copy each Container's last-known Collection, Grid position, and Location path into the
--      `archived_from_*` snapshot columns (matching `formatLocationPath` in container-placement.ts),
--      set `archived_at` from each Container's `last_updated` (or `created`), detach its subtype
--      row from its Collection and Grid position, and map `archive_reason`:
--        - `Archived` + `Shipped` (88) -> 'shipped'
--        - `Archived` + `Missing` (4)  -> 'lost'
--        - `Archived` + `Bad` (202)    -> 'other'
--        - `Archived` only (6,189)     -> NULL
--   2. Remove the legacy `Archived` (4), `Shipped` (3), and `Missing` (2) Tag links and delete
--      those three Tag definitions. Keep the `Bad` Tag (1) and its links.
--   3. Mark root Location 1 (`Archived freezer`, holding bag 442 `E8Zm 2nd DBS Amy courier` with
--      1,312 returned DBS papers) as an External Location (`is_external = 1`) so its inventory
--      reports as Off-site.

-- Guard: table the database identity trigger fires on
CREATE TEMP TABLE __fix_identity_guard (id INTEGER PRIMARY KEY);--> statement-breakpoint
-- Guard: this is the EPPIcenter database
CREATE TRIGGER __fix_identity_tr BEFORE INSERT ON __fix_identity_guard
BEGIN
  SELECT RAISE(ABORT, 'This is not the EPPIcenter database, so nothing was changed: Subject 66537 (3D7_0.05 in CTRL), plate 1761 (EXVIVO-27), root Location 1 (Archived freezer), or Tags 1..4 (Bad, Missing, Shipped, Archived) do not match. Do not run this fix on another database.')
  WHERE NOT EXISTS (
    SELECT 1 FROM study_subject s JOIN study st ON st.id = s.study_id
    WHERE s.id = 66537 AND s.name = '3D7_0.05' AND st.short_code = 'CTRL'
  ) OR NOT EXISTS (
    SELECT 1 FROM micronix_plate WHERE id = 1761 AND name = 'EXVIVO-27'
  ) OR NOT EXISTS (
    SELECT 1 FROM location WHERE id = 1 AND parent_id IS NULL AND name = 'Archived freezer'
  ) OR NOT EXISTS (
    SELECT 1 FROM tag WHERE id = 1 AND name = 'Bad'
  ) OR NOT EXISTS (
    SELECT 1 FROM tag WHERE id = 2 AND name = 'Missing'
  ) OR NOT EXISTS (
    SELECT 1 FROM tag WHERE id = 3 AND name = 'Shipped'
  ) OR NOT EXISTS (
    SELECT 1 FROM tag WHERE id = 4 AND name = 'Archived'
  );
END;--> statement-breakpoint
-- Guard: refuse any database other than EPPIcenter
INSERT INTO __fix_identity_guard DEFAULT VALUES;--> statement-breakpoint
DROP TRIGGER __fix_identity_tr;--> statement-breakpoint
DROP TABLE __fix_identity_guard;--> statement-breakpoint
-- Guard: table the review guards fire on
CREATE TEMP TABLE __fix_guard (id INTEGER PRIMARY KEY);--> statement-breakpoint
-- Guard: tag counts do not exceed the reviewed snapshot (6483 Archived, 88 Shipped, 4 Missing, 202 Bad)
CREATE TRIGGER __fix_tag_counts_tr BEFORE INSERT ON __fix_guard
BEGIN
  SELECT RAISE(ABORT, 'Cannot convert Archived tags: one or more legacy tags have more Containers than the lab reviewed (Archived <= 6483, Shipped <= 88, Missing <= 4, Bad <= 202). Review the newer rows first.')
  WHERE (SELECT COUNT(*) FROM storage_container_tag WHERE tag_id = 4) > 6483
     OR (SELECT COUNT(*) FROM storage_container_tag WHERE tag_id = 3) > 88
     OR (SELECT COUNT(*) FROM storage_container_tag WHERE tag_id = 2) > 4
     OR (SELECT COUNT(*) FROM storage_container_tag WHERE tag_id = 1) > 202;
END;--> statement-breakpoint
-- Guard: every Shipped or Missing Container also carries the Archived Tag
CREATE TRIGGER __fix_secondary_subset_tr BEFORE INSERT ON __fix_guard
BEGIN
  SELECT RAISE(ABORT, 'Cannot remove Shipped/Missing tags: a Container has the Shipped (3) or Missing (2) tag without the Archived (4) tag. Review it first: SELECT sct.storage_container_id, sct.tag_id FROM storage_container_tag sct WHERE sct.tag_id IN (2, 3) AND NOT EXISTS (SELECT 1 FROM storage_container_tag a WHERE a.storage_container_id = sct.storage_container_id AND a.tag_id = 4).')
  WHERE EXISTS (
    SELECT 1 FROM storage_container_tag sct
    WHERE sct.tag_id IN (2, 3)
      AND NOT EXISTS (
        SELECT 1 FROM storage_container_tag a
        WHERE a.storage_container_id = sct.storage_container_id AND a.tag_id = 4
      )
  );
END;--> statement-breakpoint
-- Guard: no Archived-tagged Container has conflicting secondary tags (Shipped/Missing/Bad)
CREATE TRIGGER __fix_conflicting_tags_tr BEFORE INSERT ON __fix_guard
BEGIN
  SELECT RAISE(ABORT, 'Cannot map archive_reason unambiguously: an Archived-tagged Container carries more than one of Shipped (3), Missing (2), or Bad (1). Review it first.')
  WHERE EXISTS (
    SELECT storage_container_id
    FROM storage_container_tag
    WHERE tag_id IN (1, 2, 3)
      AND storage_container_id IN (SELECT storage_container_id FROM storage_container_tag WHERE tag_id = 4)
    GROUP BY storage_container_id
    HAVING COUNT(*) > 1
  );
END;--> statement-breakpoint
-- Guard: every Archived-tagged Container is unarchived, has remaining_quantity = 0, and has a typed Collection row
CREATE TRIGGER __fix_target_state_tr BEFORE INSERT ON __fix_guard
BEGIN
  SELECT RAISE(ABORT, 'Cannot archive Archived-tagged Containers: at least one is already archived, has remaining_quantity > 0, or has no typed subtype/Collection row. Review them first.')
  WHERE EXISTS (
    SELECT 1
    FROM storage_container_tag sct
    JOIN storage_container sc ON sc.id = sct.storage_container_id
    LEFT JOIN micronix_tube mt ON mt.id = sc.id
    LEFT JOIN cryovial_tube ct ON ct.id = sc.id
    LEFT JOIN static_well sw ON sw.id = sc.id
    LEFT JOIN paper p ON p.id = sc.id
    WHERE sct.tag_id = 4
      AND (
        sc.archived_at IS NOT NULL
        OR sc.remaining_quantity IS NULL
        OR sc.remaining_quantity <> 0
        OR (
          (mt.id IS NULL OR mt.collection_id IS NULL)
          AND (ct.id IS NULL OR ct.collection_id IS NULL)
          AND (sw.id IS NULL OR sw.collection_id IS NULL)
          AND (p.id IS NULL OR p.sheet_id IS NULL)
        )
      )
  );
END;--> statement-breakpoint
-- Guard: run every check; aborts the fix on unreviewed rows
INSERT INTO __fix_guard DEFAULT VALUES;--> statement-breakpoint
DROP TRIGGER __fix_tag_counts_tr;--> statement-breakpoint
DROP TRIGGER __fix_secondary_subset_tr;--> statement-breakpoint
DROP TRIGGER __fix_conflicting_tags_tr;--> statement-breakpoint
DROP TRIGGER __fix_target_state_tr;--> statement-breakpoint
DROP TABLE __fix_guard;--> statement-breakpoint
-- Setup: snapshot each Archived-tagged Container's current placement and mapped archive_reason
CREATE TEMP TABLE __fix_archive_target AS
SELECT
  sc.id AS container_id,
  CASE
    WHEN mt.id IS NOT NULL THEN 'micronix_tube'
    WHEN ct.id IS NOT NULL THEN 'cryovial_tube'
    WHEN sw.id IS NOT NULL THEN 'static_well'
    WHEN p.id IS NOT NULL THEN 'paper'
  END AS container_type,
  COALESCE(sc.last_updated, sc.created, datetime('now')) AS archived_at,
  CASE
    WHEN EXISTS (SELECT 1 FROM storage_container_tag s WHERE s.storage_container_id = sc.id AND s.tag_id = 3) THEN 'shipped'
    WHEN EXISTS (SELECT 1 FROM storage_container_tag s WHERE s.storage_container_id = sc.id AND s.tag_id = 2) THEN 'lost'
    WHEN EXISTS (SELECT 1 FROM storage_container_tag s WHERE s.storage_container_id = sc.id AND s.tag_id = 1) THEN 'other'
    ELSE NULL
  END AS archive_reason,
  CASE
    WHEN mt.id IS NOT NULL THEN 'micronix_plate'
    WHEN ct.id IS NOT NULL THEN 'cryovial_box'
    WHEN sw.id IS NOT NULL THEN 'micronix_plate'
    WHEN p.id IS NOT NULL THEN 'sheet'
  END AS collection_type,
  CASE
    WHEN mt.id IS NOT NULL THEN mt.collection_id
    WHEN ct.id IS NOT NULL THEN ct.collection_id
    WHEN sw.id IS NOT NULL THEN sw.collection_id
    WHEN p.id IS NOT NULL THEN p.sheet_id
  END AS collection_id,
  CASE
    WHEN mt.id IS NOT NULL THEN mp1.name
    WHEN ct.id IS NOT NULL THEN cb.name
    WHEN sw.id IS NOT NULL THEN mp2.name
    WHEN p.id IS NOT NULL THEN sh.name
  END AS collection_name,
  CASE
    WHEN mt.id IS NOT NULL THEN mt.position
    WHEN ct.id IS NOT NULL THEN ct.position
    WHEN sw.id IS NOT NULL THEN sw.position
    ELSE NULL
  END AS position,
  CASE
    WHEN mt.id IS NOT NULL THEN COALESCE(l1.path, l1.name)
    WHEN ct.id IS NOT NULL THEN COALESCE(l2.path, l2.name)
    WHEN sw.id IS NOT NULL THEN COALESCE(l3.path, l3.name)
    WHEN p.id IS NOT NULL THEN
      CASE
        WHEN sh.box_id IS NOT NULL THEN
          CASE
            WHEN COALESCE(lbx.path, lbx.name) IS NOT NULL THEN COALESCE(lbx.path, lbx.name) || ' → ' || bx.name
            ELSE bx.name
          END
        WHEN sh.bag_id IS NOT NULL THEN
          CASE
            WHEN COALESCE(lbg.path, lbg.name) IS NOT NULL THEN COALESCE(lbg.path, lbg.name) || ' → ' || bg.name
            ELSE bg.name
          END
        ELSE NULL
      END
  END AS location_path
FROM storage_container_tag sct
JOIN storage_container sc ON sc.id = sct.storage_container_id
LEFT JOIN micronix_tube mt ON mt.id = sc.id
LEFT JOIN micronix_plate mp1 ON mp1.id = mt.collection_id
LEFT JOIN location l1 ON l1.id = mp1.location_id
LEFT JOIN cryovial_tube ct ON ct.id = sc.id
LEFT JOIN cryovial_box cb ON cb.id = ct.collection_id
LEFT JOIN location l2 ON l2.id = cb.location_id
LEFT JOIN static_well sw ON sw.id = sc.id
LEFT JOIN micronix_plate mp2 ON mp2.id = sw.collection_id
LEFT JOIN location l3 ON l3.id = mp2.location_id
LEFT JOIN paper p ON p.id = sc.id
LEFT JOIN sheet sh ON sh.id = p.sheet_id
LEFT JOIN box bx ON bx.id = sh.box_id
LEFT JOIN location lbx ON lbx.id = bx.location_id
LEFT JOIN bag bg ON bg.id = sh.bag_id
LEFT JOIN location lbg ON lbg.id = bg.location_id
WHERE sct.tag_id = 4;--> statement-breakpoint
-- Decision 1: set archive metadata and last-known placement snapshots on storage_container
UPDATE storage_container
SET
  archived_at = (SELECT t.archived_at FROM __fix_archive_target t WHERE t.container_id = storage_container.id),
  archived_by = NULL,
  archive_reason = (SELECT t.archive_reason FROM __fix_archive_target t WHERE t.container_id = storage_container.id),
  archived_from_collection_type = (SELECT t.collection_type FROM __fix_archive_target t WHERE t.container_id = storage_container.id),
  archived_from_collection_id = (SELECT t.collection_id FROM __fix_archive_target t WHERE t.container_id = storage_container.id),
  archived_from_collection_name = (SELECT t.collection_name FROM __fix_archive_target t WHERE t.container_id = storage_container.id),
  archived_from_position = (SELECT t.position FROM __fix_archive_target t WHERE t.container_id = storage_container.id),
  archived_from_location_path = (SELECT t.location_path FROM __fix_archive_target t WHERE t.container_id = storage_container.id),
  last_updated = datetime('now')
WHERE id IN (SELECT container_id FROM __fix_archive_target);--> statement-breakpoint
-- Decision 1: detach archived micronix tubes from their plates and grid positions
UPDATE micronix_tube
SET collection_id = NULL, position = NULL
WHERE id IN (SELECT container_id FROM __fix_archive_target WHERE container_type = 'micronix_tube');--> statement-breakpoint
-- Decision 1: detach archived cryovial tubes from their boxes and grid positions
UPDATE cryovial_tube
SET collection_id = NULL, position = NULL
WHERE id IN (SELECT container_id FROM __fix_archive_target WHERE container_type = 'cryovial_tube');--> statement-breakpoint
-- Decision 1: detach archived static wells from their plates and grid positions
UPDATE static_well
SET collection_id = NULL, position = NULL
WHERE id IN (SELECT container_id FROM __fix_archive_target WHERE container_type = 'static_well');--> statement-breakpoint
-- Decision 1: detach archived paper containers from their sheets
UPDATE paper
SET sheet_id = NULL
WHERE id IN (SELECT container_id FROM __fix_archive_target WHERE container_type = 'paper');--> statement-breakpoint
-- Decision 2: remove legacy Archived, Shipped, and Missing tag links (keep Bad)
DELETE FROM storage_container_tag
WHERE tag_id IN (2, 3, 4);--> statement-breakpoint
-- Decision 2: delete the retired Archived, Shipped, and Missing tag definitions
DELETE FROM tag
WHERE id IN (2, 3, 4);--> statement-breakpoint
-- Decision 3: mark root Location 1 (Archived freezer) as an External Location (Off-site)
UPDATE location
SET is_external = 1
WHERE id = 1 AND parent_id IS NULL AND name = 'Archived freezer';--> statement-breakpoint
DROP TABLE __fix_archive_target;
