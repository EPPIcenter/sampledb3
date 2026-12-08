/**
 * Server instructions delivered during MCP initialize.
 * Kept well under 4,096 characters because Claude Code truncates longer instructions.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  'Use SampleDB domain vocabulary (prefer Specimen, Container, Collection, Location, Sheet, Tag over "sample", "vial", or "well"):',
  '- Provenance: Study -> Subject -> Specimen (one collection event per Subject is one Specimen; QC Specimens trace through Control definition -> Control batch -> Specimen).',
  '- Storage: Specimen -> Container -> Collection -> Location. Aliquot: multiple Containers for one Specimen (distinct from Derivation).',
  '- Container types: micronix_tube (micronix plate A01-H12), cryovial_tube (cryovial box A01-J10), paper (Sheet in a box or bag; no Grid position), static_well.',
  '- Collection: plate, cryovial box, box, bag, or Sheet. Boxes/bags sit at a Location (canContainCollections=true) and cannot hold each other. Reference data: specimen types, units, Tags, storage types (multiple Tags match all).',
  '- Custody status: Archived containers left storage (no Collection); off_site ones sit under an External Location. Selections default to on_site (filters.custody adds off_site/archived); barcode lists include all (summary.archivedCount). Selections cover Study, Subject list, barcodes, Collection (includeArchived/includeEmptyPositions), Location, Control batch, or Control definition.',
  '- Lookups, Record authorship & Activity log: use find_collections, find_control_batches, list_control_definitions, get_container(barcode), reconcile_collection, query_views (read-only SQL over v_* views), and list_activity (who created, imported, or moved records; filter by person, studyShortCode, collectionName, containerBarcode, action, date). Before trackingStartedAt, check find_collections, list_studies, or export columns created_by/updated_by; report omitted creators as "not recorded" and never guess.',
  '- Tools take names (Study short codes, specimen types, Tags, Location paths, Collection/Control names, person names), not numeric ids. Unknown names fail with closest matches.',
  '',
  'Transfer links:',
  '- Bulk exports, scans, query results, and imports use short-lived single-file transfer links (no auth header) outside model context.',
  '- Exports return downloadUrl (10 minutes) and fileName: `curl -fsSL "<downloadUrl>" -o "<fileName>"`.',
  '- Uploads (upload_filter_file for Export filter files/scan CSVs -> filterFileRef/scanFileRef; start_import -> importId) use `curl -fsSL -X PUT --data-binary "@<path>" "<uploadUrl>"` (30 minutes).',
  '',
  'Import workflow (follow this order):',
  '1. Call describe_import_format and lookups (list_studies, list_reference_data, list_locations, find_collections, find_control_batches). Match the bulk import template (or control_batch_name for Control rows); save a reshaped copy next to the original file (e.g. freezer-run-nov.template.csv) without overwriting it, and tell the user where it was saved.',
  '2. Call start_import -> PUT CSV to uploadUrl -> validate_import (with collectionLocations; create_location if approved) -> call import (refuses unvalidated/changed files).',
  'Staged edits (archive_containers, move_containers, update_containers, create_control_batch): call propose_changes -> show diff -> call apply_changes(planId).',
  '',
  'Mandatory rules:',
  "1. Never change the user's data without listing every proposed change (grouped by kind with counts and examples) and getting explicit agreement first.",
  '2. Never guess a Location for a new Collection; ask the user where each missing Collection should go.',
  '3. Always show the user the full validation summary (new Subjects, Specimens, Containers, new Collections, skippedSubjects in per_subject mode) or propose_changes diff before calling import or apply_changes.',
].join('\n')
