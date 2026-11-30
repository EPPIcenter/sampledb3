-- Migration 018: nullable Container placement and archive columns (ADR 0015).
-- An Archived container keeps its subtype row but has no Collection and no Grid position, so the
-- four subtype tables are rebuilt with a nullable collection_id / sheet_id, and the grid tables
-- refuse a position without a Collection. storage_container gains the archive columns in place:
-- it is referenced by too many tables to rebuild.
--
-- Defer foreign keys to COMMIT: a legacy install can hold a tube whose Collection row is gone, and
-- copying that row into the rebuilt table would otherwise fail at once. The copy adds the violation
-- and dropping the old table removes it, so the row survives as it was.
PRAGMA defer_foreign_keys = ON;--> statement-breakpoint
CREATE TABLE micronix_tube__018 (
  id INTEGER PRIMARY KEY REFERENCES storage_container(id),
  collection_id INTEGER REFERENCES micronix_plate(id),
  barcode TEXT NOT NULL UNIQUE,
  position TEXT,
  CHECK (collection_id IS NOT NULL OR position IS NULL)
);--> statement-breakpoint
INSERT INTO micronix_tube__018 (id, collection_id, barcode, position)
  SELECT id, collection_id, barcode, position FROM micronix_tube;--> statement-breakpoint
DROP TABLE micronix_tube;--> statement-breakpoint
ALTER TABLE micronix_tube__018 RENAME TO micronix_tube;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS micronix_tube_collection_position_idx ON micronix_tube(collection_id, position) WHERE position IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS micronix_tube_collection_id_idx ON micronix_tube(collection_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS micronix_tube_barcode_folded_idx ON micronix_tube(lower(trim(barcode)));--> statement-breakpoint
CREATE TABLE cryovial_tube__018 (
  id INTEGER PRIMARY KEY REFERENCES storage_container(id),
  collection_id INTEGER REFERENCES cryovial_box(id),
  barcode TEXT,
  position TEXT,
  CHECK (collection_id IS NOT NULL OR position IS NULL)
);--> statement-breakpoint
INSERT INTO cryovial_tube__018 (id, collection_id, barcode, position)
  SELECT id, collection_id, barcode, position FROM cryovial_tube;--> statement-breakpoint
DROP TABLE cryovial_tube;--> statement-breakpoint
ALTER TABLE cryovial_tube__018 RENAME TO cryovial_tube;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS cryovial_tube_collection_position_idx ON cryovial_tube(collection_id, position) WHERE position IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cryovial_tube_collection_id_idx ON cryovial_tube(collection_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cryovial_tube_barcode_idx ON cryovial_tube(barcode);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cryovial_tube_barcode_folded_idx ON cryovial_tube(lower(trim(barcode)));--> statement-breakpoint
CREATE TABLE static_well__018 (
  id INTEGER PRIMARY KEY REFERENCES storage_container(id),
  collection_id INTEGER REFERENCES micronix_plate(id),
  position TEXT,
  CHECK (collection_id IS NOT NULL OR position IS NULL)
);--> statement-breakpoint
INSERT INTO static_well__018 (id, collection_id, position)
  SELECT id, collection_id, position FROM static_well;--> statement-breakpoint
DROP TABLE static_well;--> statement-breakpoint
ALTER TABLE static_well__018 RENAME TO static_well;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS static_well_collection_position_idx ON static_well(collection_id, position) WHERE position IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS static_well_collection_id_idx ON static_well(collection_id);--> statement-breakpoint
CREATE TABLE paper__018 (
  id INTEGER PRIMARY KEY REFERENCES storage_container(id),
  sheet_id INTEGER REFERENCES sheet(id),
  sublabel TEXT
);--> statement-breakpoint
INSERT INTO paper__018 (id, sheet_id, sublabel)
  SELECT id, sheet_id, sublabel FROM paper;--> statement-breakpoint
DROP TABLE paper;--> statement-breakpoint
ALTER TABLE paper__018 RENAME TO paper;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS paper_sheet_id_sublabel_idx ON paper(sheet_id, sublabel);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS paper_sublabel_idx ON paper(sublabel);--> statement-breakpoint
ALTER TABLE storage_container ADD COLUMN archived_at TEXT;--> statement-breakpoint
ALTER TABLE storage_container ADD COLUMN archived_by INTEGER REFERENCES users(id);--> statement-breakpoint
ALTER TABLE storage_container ADD COLUMN archive_reason TEXT;--> statement-breakpoint
-- Last-known placement, copied when a Container is archived. No foreign keys: the Collection may be
-- deleted once it is empty, and the snapshot must outlive it.
ALTER TABLE storage_container ADD COLUMN archived_from_collection_type TEXT;--> statement-breakpoint
ALTER TABLE storage_container ADD COLUMN archived_from_collection_id INTEGER;--> statement-breakpoint
ALTER TABLE storage_container ADD COLUMN archived_from_collection_name TEXT;--> statement-breakpoint
ALTER TABLE storage_container ADD COLUMN archived_from_position TEXT;--> statement-breakpoint
ALTER TABLE storage_container ADD COLUMN archived_from_location_path TEXT;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS storage_container_archived_at_idx ON storage_container(archived_at) WHERE archived_at IS NOT NULL;
