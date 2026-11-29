/**
 * Server instructions delivered during MCP initialize.
 * Kept well under 4,096 characters because Claude Code truncates longer instructions.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  'Use SampleDB domain vocabulary in replies (prefer Specimen, Container, Collection, Location, Sheet, Tag over "sample", "vial", or "well"):',
  '- Provenance: Study -> Subject -> Specimen (one collection event from one Subject is one Specimen; quality-control Specimens trace through Control batch).',
  '- Physical storage: Specimen -> Container -> Collection -> Location.',
  '- Aliquot: multiple Containers for the same Specimen (distinct from a Derivation, which is a tracked processing step that creates a new child Specimen and Container).',
  '- Container types: micronix_tube (in a micronix plate, Grid position A01-H12), cryovial_tube (in a cryovial box, Grid position A01-J10), paper (on a Sheet inside a box or bag; no Grid position), static_well.',
  '- Collection: a physical group of Containers (plate, cryovial box, box, bag, or Sheet). Boxes and bags sit at a Location and cannot hold each other.',
  '- Location: a place in the storage hierarchy (freezer, shelf, rack) written as "Root → Child". Only Locations with canContainCollections=true can hold Collections.',
  '- Reference data: specimen types, units, Tags, and storage types. Selecting multiple Tags matches Containers carrying all of them.',
  '- Record authorship: find_collections, list_studies, and opt-in Container export columns (created_by, updated_by) return user names when recorded. Older records have no recorded creator; when a creator or updater field is omitted, report it as "not recorded" and never guess.',
  '- Tools take names (Study short codes, specimen type names, Tag names, Location paths), not numeric ids. Unknown names fail with closest matches.',
  '',
  'Transfer links:',
  '- Large exports and import files move via short-lived, single-file transfer links (no cookie or bearer header needed) so bulk file contents never pass through the model.',
  '- For exports (export_containers, export_specimens, export_inventory), the tool returns a downloadUrl (valid 10 minutes) and fileName. Fetch it directly to the user\'s disk with a plain download command such as `curl -fsSL "<downloadUrl>" -o "<fileName>"`.',
  '- For uploads (Export filter files via upload_filter_file and bulk import CSVs via start_import), send the local file directly with `curl -fsSL -X PUT --data-binary "@<path>" "<uploadUrl>"` (valid 30 minutes; uploading again replaces the file and clears prior validation) instead of pasting rows into tool calls. Pass filterFileRef to count_containers, preview_containers, or export_containers, or pass importId to validate_import and import.',
  '',
  'Import workflow (follow this order):',
  '1. Call describe_import_format and lookup tools (list_studies, list_reference_data, list_locations, find_collections). Import files must be CSVs matching the bulk import template; after agreeing changes with the user, save a reshaped copy next to the original file named after it (for example `freezer-run-nov.template.csv`) rather than overwriting the original, and tell the user where it was saved.',
  '2. Call start_import (containerType or "none", atomicMode, optional defaultStudyShortCode) to get importId and uploadUrl.',
  '3. Upload the CSV to uploadUrl with HTTP PUT.',
  '4. Call validate_import with importId (and collectionLocations for any missing Collections; create missing Locations with create_location if approved). Page large problem groups with problemKind and offset. Re-upload to the same uploadUrl after fixes and re-run validate_import.',
  '5. Show the user the full validation summary, then call import with the same importId and collectionLocations (import refuses any file that did not pass validate_import unchanged).',
  '',
  'Mandatory rules:',
  "1. Never change the user's data without listing every proposed change (grouped by kind with counts and examples) and getting their explicit agreement first.",
  '2. Never guess a Location for a new Collection; ask the user where each missing Collection should go.',
  '3. Always show the user the full validation summary (including new Subjects by name, Specimens, Containers, new Collections, and any skippedSubjects with reasons in per_subject mode) before calling import.',
].join('\n')
