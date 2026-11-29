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
  '- Tools take names (Study short codes, specimen type names, Tag names, Location paths), not numeric ids. Unknown names fail with closest matches.',
  '',
  'Transfer links:',
  '- Large exports and import files move via short-lived, single-file transfer links (no cookie or bearer header needed) so bulk file contents never pass through the model.',
  '- For exports (export_containers, export_specimens, export_inventory), the tool returns a downloadUrl (valid 10 minutes) and fileName. Fetch it directly to the user\'s disk with a plain download command such as `curl -fsSL "<downloadUrl>" -o "<fileName>"`.',
  '- For uploads (Export filter files via upload_filter_file and bulk import CSVs), send the local file directly with `curl -fsSL -X PUT --data-binary "@<path>" "<uploadUrl>"` (valid 30 minutes; uploading again replaces the file) instead of pasting rows into tool calls, then pass filterFileRef to count_containers, preview_containers, or export_containers.',
  '',
  'Import workflow:',
  '- Import files must match the bulk import template CSV. Call describe_import_format and lookup tools first, then start_import -> upload CSV -> validate_import -> import.',
  '',
  'Mandatory rules:',
  "1. Never change the user's data without listing every proposed change (grouped by kind with counts and examples) and getting their explicit agreement first.",
  '2. Never guess a Location for a new Collection; ask the user where each missing Collection should go.',
  '3. Always show the user the full validation summary (including new Subjects, Specimens, Containers, and new Collections) before calling import.',
].join('\n')
