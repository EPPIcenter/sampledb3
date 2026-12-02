/**
 * Server instructions delivered during MCP initialize.
 * Kept well under 4,096 characters because Claude Code truncates longer instructions.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  'Use SampleDB domain vocabulary (prefer Specimen, Container, Collection, Location, Sheet, Tag over "sample", "vial", or "well"):',
  '- Provenance: Study -> Subject -> Specimen (one collection event per Subject is one Specimen; QC Specimens trace through Control batch).',
  '- Physical storage: Specimen -> Container -> Collection -> Location.',
  '- Aliquot: multiple Containers for one Specimen (distinct from a Derivation, a tracked processing step creating a new child Specimen and Container).',
  '- Container types: micronix_tube (micronix plate, Grid position A01-H12), cryovial_tube (cryovial box, Grid position A01-J10), paper (Sheet inside a box or bag; no Grid position), static_well.',
  '- Collection: a group of Containers (plate, cryovial box, box, bag, or Sheet). Boxes and bags sit at a Location and cannot hold each other.',
  '- Location: storage hierarchy ("Root → Child"); only Locations with canContainCollections=true hold Collections.',
  '- Reference data: specimen types, units, Tags, storage types. Multiple Tags match Containers carrying all of them.',
  '- Custody status: Archived containers left storage (no Collection); off_site ones sit in a Collection under an External Location. Selections default to on_site; filters.custody can add off_site or archived. Barcode lists include all (summary.archivedCount).',
  '- Record authorship & Activity log: to answer who created, imported, moved, or changed records (or what happened to a plate or barcode), call list_activity filtered by person, studyShortCode, collectionName, containerBarcode, action, or date. For older records from before trackingStartedAt, use find_collections, list_studies, or opt-in Container export columns (created_by, updated_by); when a creator or updater is omitted, report it as "not recorded" and never guess.',
  '- Tools take names (Study short codes, specimen types, Tags, Location paths, Collection names, person names), not numeric ids. Unknown names fail with closest matches.',
  '',
  'Transfer links:',
  '- Large exports and imports move via short-lived, single-file transfer links (no cookie or bearer header) so bulk contents stay out of model context.',
  '- Exports (export_containers, export_specimens, export_inventory) return downloadUrl (valid 10 minutes) and fileName. Download with `curl -fsSL "<downloadUrl>" -o "<fileName>"`.',
  '- Uploads (Export filter files via upload_filter_file; bulk import CSVs via start_import) use `curl -fsSL -X PUT --data-binary "@<path>" "<uploadUrl>"` (valid 30 minutes; re-uploading replaces the file and clears prior validation). Pass filterFileRef to count_containers, preview_containers, or export_containers, or importId to validate_import and import.',
  '',
  'Import workflow (follow this order):',
  '1. Call describe_import_format and lookups (list_studies, list_reference_data, list_locations, find_collections). Import files must match the bulk import template; after agreeing changes, save a reshaped copy next to the original file named after it (e.g. `freezer-run-nov.template.csv`) without overwriting the original, and tell the user where it was saved.',
  '2. Call start_import (containerType or "none", atomicMode, optional defaultStudyShortCode) to get importId and uploadUrl.',
  '3. Upload the CSV to uploadUrl with HTTP PUT.',
  '4. Call validate_import with importId (and collectionLocations for missing Collections; create missing Locations with create_location if approved). Page large problem groups with problemKind and offset; re-upload after fixes and re-run validate_import.',
  '5. Then call import with the same importId and collectionLocations (it refuses any file that did not pass validate_import unchanged).',
  '',
  'Mandatory rules:',
  "1. Never change the user's data without listing every proposed change (grouped by kind with counts and examples) and getting explicit agreement first.",
  '2. Never guess a Location for a new Collection; ask the user where each missing Collection should go.',
  '3. Always show the user the full validation summary (new Subjects by name, Specimens, Containers, new Collections, and any skippedSubjects with reasons in per_subject mode) before calling import.',
].join('\n')
