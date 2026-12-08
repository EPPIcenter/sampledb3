# SampleDB

A specimen inventory and workflow system for research and clinical labs. SampleDB tracks biological samples from study enrollment through physical storage, bulk data entry, quality controls, and selected assay workflows. Primary users are lab staff and biobank operators who need to know what they have, where it is, and which study or protocol it belongs to.

## Language

### People

**Lab staff**:
People who register, store, move, and retrieve biological specimens day to day.
_Avoid_: End user, operator (without context)

**Biobank operator**:
Lab staff responsible for long-term specimen storage, inventory accuracy, and sample retrieval.
_Avoid_: Curator (unless that is your org's term)

### Roles

Every account has one role. The API enforces it on each route, and the web app hides actions the role cannot take.

**Admin**:
Can do everything a **Member** can, plus manage users, settings, and **Reference data**, edit a **Location** (rename it, move it, change whether it can hold **Collections**, or mark a root Location as an **External Location**), and take every **Destructive action**.

**Member**:
Lab staff who create and change **Operational data**: register, store, move, derive, and import. A member can also create a **Location**, delete an empty **Location**, delete an empty **Collection**, and create a **Tag**. A member cannot edit a **Location**, rename or delete a **Tag**, or change any other **Reference data**. A member cannot take a **Destructive action**, except deleting a tutorial **Study** (short code starting with TUT).
_Avoid_: User (every role is a user)

**Viewer**:
Can read data and run exports, but not create or change anything.

**Destructive action**:
An action that removes or rewrites recorded **Operational data** or configuration in bulk, or that the app cannot undo. Admin-only. Today these are:

- Deleting a **Collection** with its contents, and its preflight (removes every **Container** in it, orphaned **Specimens**, and optionally emptied **Subjects**)
- Deleting a **Control batch** (removes its **Specimens** and their **Containers**)
- Deleting one **Specimen** and its **Containers** from a **Control batch**
- Editing or deleting a **Derivation** record
- Deleting a non-tutorial **Study** (removes its **Subjects**, **Specimens**, and **Containers**)
- Deleting **Reference data** or a user account

Members may also take these actions, which cannot be undone but are part of everyday lab work, so they are not destructive actions:

- Merging two **Subjects**
- Deleting a qPCR experiment with its plate layout and results

Deleting a **Location** or an empty **Collection** is not a destructive action either. Only an empty **Location** (with no child **Locations** and no **Collections**) or an empty **Collection** (with no **Containers** in a plate or cryovial box, or no **Sheets** in a box or bag) can be deleted this way, so the delete removes nothing else. Members and admins may do it.

_Avoid_: Calling an ordinary edit (renaming a **Collection**, changing a **Container**'s quantity, removing a **Tag** from a **Container**) a destructive action.

### Provenance hierarchy

**Study → Subject → Specimen** is the primary provenance chain. Most specimens trace back to a study participant or sample source through this path.

**Composition → Control definition → Control batch → Specimen** is the parallel provenance chain for quality control specimens (see **Controls** below).

**Study**:
The top-level organizational unit for a research project, clinical trial, or other coordinated collection of samples.
_Avoid_: Project (unless referring to non-study work), trial (as a synonym for study)

**Subject**:
A participant or sample source within a study, identified by a unique name within that study. Names compare ignoring case (ASCII letters, as SQLite's `NOCASE` does): a study can't have both `ABC-1` and `abc-1`, and creating, renaming or importing a Subject whose name differs from an existing one only by case is refused. The write paths enforce it; there is no database index for it, because a database from before the rule may already hold such names, and an index would stop it from starting. The integrity report lists those pairs for an operator to merge or rename. Decided in issue #124 (decision 6).
_Avoid_: Patient (unless the study is clinical and that is your org's term), donor (unless that is your org's term)

**Specimen**:
The collected unit — a registered biological material from a specific collection event. One collection event, one specimen record.

**Specimen identity**:
A Subject's Specimen is identified by its Subject, Specimen type and collection date: **Specimen registration** adds Containers to the Specimen with that combination instead of creating a second one. Existing duplicates stay as they are (issue #124, decision 7): no migration merges them or adds a unique index to an upgraded database, and the integrity report lists them. On a database without the unique index, migration 008 can create dated duplicates by converting legacy `M/D/YY` dates (with the index, it leaves such a date as it was), and clearing a placeholder collection date can make a Specimen an undated duplicate of another. Known difference: fresh installs have the unique index `idx_specimen_study_subject_type_date` on (`study_subject_id`, `specimen_type_id`, `collection_date`) and upgraded databases do not. That index treats an empty collection date as distinct, so fresh installs also allow undated duplicates.
_Avoid_: Assuming the database refuses a duplicate Specimen; on an upgraded database only registration's lookup prevents one.
_Avoid_: Sample (as the domain term; see **Sample** below)

**Sample**:
Plain-language term for physical biological material in the lab. Once registered in SampleDB, the record is a **Specimen**; "sample" remains fine in marketing and casual prose.
_Avoid_: Using "sample" as the domain term in UI labels, CSV headers, or developer docs

**Aliquot**:
A portion of a specimen's material stored in its own **Container**. Multiple containers may hold the same specimen, each representing a distinct aliquot. Created by registering multiple containers for one specimen or using "Add container" — not via **Derivation**.
_Avoid_: Specimen; Derivation (aliquots do not require a transformation record)

**Source**:
Where a specimen's material originated. The primary source is a **Subject** (via a study). Alternate sources include **Control batch**, **Reagent**, **Cell line**, **Plasmid**, and **Standard**.
_Avoid_: Origin (too vague); parent (reserved for derivations — use **Parent container**)

**Specimen registration**:
Recording a **Specimen** from a known **Source**, together with zero or more **Containers** (aliquots) and their **Container placement**. One collection event from one Source is one Specimen: registering the same Source, specimen type, and collection date again adds containers to the existing Specimen instead of creating a second one. A registration either records everything it was given or nothing.
_Avoid_: Import (the CSV workflow that leads to registration); creating a second Specimen for the same collection event

### Controls (quality control specimens)

SampleDB supports multiple **Control** types for QC, calibration, and validation. Control specimens use the same **Specimen** and storage hierarchies as study specimens, but provenance runs through definitions and batches instead of studies and subjects.

**Control**:
A reference material used for quality control — registered as a **Specimen** whose source is a **Control batch**, not a study **Subject**.
_Avoid_: Standard (use **Standard** only for the reference-data entity); QC sample (plain language is fine)

**Composition**:
The top-level grouping for strain-mixture controls — a parasite strain mix (which strains and their percentages). One composition can have multiple **Control definitions** at different target densities.
_Avoid_: Mix (too vague); strain signature (implementation detail)

**Control definition**:
A specification for producing a control. For strain-mixture controls: a **Composition** plus target density. For other control types: a simpler template without the composition hierarchy.
_Avoid_: Recipe (plain language only); control type (use for the category field, e.g. blood, plasma)

**Control batch**:
A specific production run of a control definition. Contains the actual control **Specimens**. This is the **Source** when registering or referencing a control specimen.
_Avoid_: Lot (unless that is your org's term); batch (unqualified — conflicts with other uses)

**Blood Controls**:
The UI area for managing controls. Strain-mixture (synthetic parasite) controls require the full **Composition → Control definition → Control batch** hierarchy; other control types (plasma, antibody, extraction, etc.) are supported with a simpler definition-and-batch model.
_Avoid_: Controls page (UI label varies); implying all controls require compositions


### Processing

**Derivation**:
A tracked transformation from material in a **Parent container** to material in a **Child container**, usually with a new **Specimen** type (e.g. whole blood → DNA). Creates a new specimen, a new container, and a parent→child derivation record documenting the processing step.
_Avoid_: Aliquot (when splitting the same specimen without transformation)

**Parent container** / **Child container**:
The source and result containers linked by a derivation. The parent holds material before processing; the child holds material after.
_Avoid_: Source container / derived container (acceptable in UI copy, but prefer parent/child in domain docs)

_Note_: The derivation type labeled **Distribution** in the UI (`aliquot` in CSV imports and stored records) means distribution as a *tracked processing step* (parent → child, new specimen) — not the same as adding a second container to the same specimen.

**Scan move**:
A CSV-driven bulk relocation of **Containers** within one collection type (micronix plate or cryovial box). Lab staff upload one or more move CSVs — scanner output for micronix, a fixed three-column format for cryovial — each mapped to one destination **Collection**; SampleDB resolves each container, validates that no tube is silently lost, and executes all moves as one operation. Changes **Container placement** only — no new specimens, no derivation records.
_Avoid_: **Derivation** / Distribution (a scan move transforms nothing); collection move (relocating a whole collection to a new **Location**); "container move CSV" (implementation term)

### Configuration

**Reference data**:
System-wide catalog managed in the **Reference Data** UI: specimen types, units, storage types, strains, and tags. Locations are also configuration (they define the storage hierarchy) but are managed on the **Locations** page, not as a Reference Data tab.
_Avoid_: Treating locations as a Reference Data tab; Master data (unless that is your org's term); metadata (too vague)

**Operational data**:
Day-to-day records created through lab work — studies, subjects, specimens, containers, collections, controls, derivations, and imports.
_Avoid_: Transactional data (acceptable in developer docs, but "operational" matches lab vocabulary)

**Tag**:
A reference-data label assigned to a **Container**. A container may have zero or more tags; tags are not mutually exclusive. Labs use tags for workflow and organization (for example QC, hold, priority) and for filtering exports and statistics.
_Avoid_: State (retired domain term); using **Tag** for quantity-derived in-use/exhausted indicators (see **Container quantity status**)

**Container quantity status**:
Whether material in a **Container** is treated as still available or depleted, derived from remaining quantity (in use vs exhausted). Not a **Tag** and not stored as reference data.
_Avoid_: State, status tag, availability tag (when you mean quantity only)

### Physical storage hierarchy

**Specimen → Container → Collection → Location** describes where material is physically stored. A specimen may exist without a container. When stored, one specimen may have many containers — each container is an aliquot.

**Container**:
A physical storage unit holding all or part of one specimen's material (e.g. a micronix tube, cryovial, dried blood spot paper). Multiple containers may reference the same specimen.
_Avoid_: Vial, tube, well (use as container *types*, not as the domain term); Specimen

**Collection**:
A group of containers handled together as one physical unit — a plate, box, bag, or sheet. Not the act of collecting a sample from a subject.
_Avoid_: Sample collection, plate (when you mean the collection entity), batch (conflicts with control batch)

**Sheet**:
A **Collection** within a box or bag that groups **Paper** containers sharing a **Sheet name**. A paper container's immediate collection is its sheet; the box or bag is the sheet's parent in storage.
_Avoid_: Treating the box or bag as the paper container's direct collection; grid **position** (not applicable to paper)

**Location**:
A place in the storage hierarchy where collections are kept (e.g. freezer, shelf, room).
_Avoid_: Site (unless referring to an external facility), storage (too vague)

**External Location**:
A root **Location** that stands for storage outside the lab, such as a collaborator's site or an outbound shipment destination. Every descendant Location inherits it, so a **Collection** anywhere in its subtree is off-site; only a root Location carries the flag, and moving a root Location under another Location clears it. When a whole **Collection** ships with its **Grid positions** still tracked, move the Collection to an External Location; it keeps its layout and can move back if it returns. When individual **Containers** leave tracked storage and no Collection or Grid position is kept for them, archive them with **Archive reason** shipped instead.
_Avoid_: Shipped location, remote location, off-site flag on a child Location

**Container placement**:
Where a **Container** sits in the physical storage hierarchy — its **grid position** within a **Collection**, the collection it belongs to, and the **Location** path where that collection is stored. For tubes and wells, the immediate **Collection** is a plate or box. For **Paper** containers, the immediate **Collection** is a **Sheet** (within a box or bag). Distinct from specimen provenance (**Source**, study/control context) and from container identity metadata (barcodes, **Tags**). An **Archived container** has no placement, only a last-known one.
_Avoid_: Enrichment (implementation term); conflating placement with specimen or source lookups; placing paper directly on a box or bag without a sheet

**Grid position**:
The well or slot of a tube or well **Container** in its plate or box, stored as a row letter plus a two-digit column (A01). One rule, the Grid position rule, says which positions a **Collection** has (micronix plate A01–H12, cryovial box A01–J10) and how a typed position maps onto one: `a1`, `A1` and `a01` all mean A01, and anything else, including a cell outside the plate or box, is not a Grid position. Every write that sets a position applies the rule and rejects a position it does not accept; every read that lays Containers out on the grid applies the same rule, so a position a write would reject places no Container (see **Unplaced container**). Migration 010 repairs the legacy malformed positions it can and leaves the rest as they were; the integrity report flags any stored position that fails the rule. Optional: a tube or well may belong to a **Collection** with no grid position (legacy rows). At most one Container occupies a given grid position in a Collection; a missing position occupies no cell. Not applicable to **Paper**.
_Avoid_: Well (as the domain term); treating a missing position as occupying a slot; requiring every tube to have a position before it can exist in a Collection

**Unplaced container**:
A tube or well **Container** that belongs to a plate or box but occupies no cell: it has no **Grid position**, or its stored position fails the Grid position rule for that Collection. It still counts as part of the Collection. Plate and box pages list unplaced Containers in their own section, labelled with the stored value, and plate scan validation expects them rather than treating them as extras.
_Avoid_: Empty (an empty cell holds no Container); treating an unplaced Container as missing from its Collection

**Archived container**:
A **Container** whose physical unit is no longer in any tracked **Collection** (consumed, discarded, shipped loose, lost, or damaged), while its record, identifier, **Tags**, and provenance links are kept. It has no Collection, no **Grid position**, and no **Location**; its last-known placement is kept with it. Not the same as an **Unplaced container**, which is still in its Collection.
_Avoid_: Deleted, Exhausted (that is **Container quantity status**), the lab-specific `Archived` **Tag**, removed container

**Archive reason**:
Why a **Container** was archived: one of consumed, discarded, shipped, lost, damaged, or other. Optional. When a whole **Collection** ships with its grid intact, the Collection moves to an **External Location** instead of its Containers being archived as shipped.
_Avoid_: Disposition, archive status

**Return to storage**:
Placing an **Archived container** back into an existing **Collection**, and into a free **Grid position** when the Collection has a grid. Ends the archive.
_Avoid_: Unarchive, move (a **Scan move** never moves an Archived container)

**Custody status**:
Where a **Container** is held, derived from its record rather than stored: on site (in a Collection in the lab), off site (in a Collection under an **External Location**), or archived. Separate from **Container quantity status**: an Archived container can still have remaining quantity.
_Avoid_: Status (alone), state, location status

### Export

**Container selection**:
The set of **Containers**, with their **Specimens**, that a set of filters matches: a **Study**, a subject list, or a micronix barcode list, narrowed by specimen type, collection date, container type, **Tags**, **Location**, and when the Specimen or the Container was created. Selecting several Tags matches Containers carrying every one of them. A barcode list selects exactly those tubes and takes no other filters. **Container export** and the statistics dashboard both count and list what the selection matches.
_Avoid_: Query (implementation term); treating Tag selection as "any of these Tags"; an unqualified "created" date (say Specimen created or Container created)

**Container export**:
Server-side export of operational **Container** records with specimen, source, and placement context, formatted using an **Export configuration**. Entry points include **Multi-Study Export** (page heading **Export Containers (Multi-Study)**), the Study export modal, and **Micronix Barcode Export**.
_Avoid_: Using "bulk export" as the umbrella for all container exports; collection table snapshot export; using "sample" in export column headers

**Bulk export**:
The multi-study **Container export** workflow. Sidebar label is **Multi-Study Export**; the page heading is **Export Containers (Multi-Study)**. Lab staff upload a subject-list CSV spanning one or more studies and download matching containers.
_Avoid_: Using "bulk export" as the umbrella for all container exports, barcode export, or collection table CSV

**Barcode export**:
A **Container export** entry point driven by a CSV of micronix tube barcodes rather than a subject list. Sidebar and page heading are **Micronix Barcode Export**. Command palette label is **Open Barcode Export**.
_Avoid_: Bulk export (different filter input); collection table snapshot export; paste/scanner entry on this page

**Collection table snapshot export**:
Client-side CSV of the current collection table view on a plate, box, bag, or sheet detail page — what is visible in the grid, using **Table view configuration** columns. No server-side container query. Uses the same **CSV download** conventions and download behaviour as other export paths.
_Avoid_: Container export; bulk export; export configuration (those apply to server-side container exports only)

**Export configuration**:
Preset defining which columns appear in **Container export** downloads (Multi-Study Export, Study export modal, Micronix Barcode Export). Managed in Application Settings, not in the Reference Data UI.
_Avoid_: Table view configuration; conflating with collection table snapshot export

**Table view configuration**:
Reference-data preset defining which columns appear in collection table views and **Collection table snapshot export**.
_Avoid_: Export configuration

**Specimen export**:
Server-side flat export of **Specimen** records (command palette or specimens.csv). No **Export configuration**, no subject-list or barcode filter — a lightweight audit snapshot.
_Avoid_: Container export (enriched container rows with placement and source context); bulk export

**Inventory export**:
Server-side flat export of inventory summary data (command palette or inventory.csv). No **Export configuration** — a lightweight audit snapshot.
_Avoid_: Container export; bulk export; collection table snapshot export

**CSV download**:
A comma-separated values file generated or downloaded from SampleDB — container/specimen/inventory exports, collection table snapshots, import templates, and other CSV outputs. All share the same wire conventions (UTF-8 with BOM, CRLF line endings, cell values quoted per RFC 4180) so files behave consistently in Excel and in R/Python. **Container export** workflows additionally let lab staff override delimiter, BOM, and line ending before download.
Server-side data exports (**Container export**, **Specimen export**, **Inventory export**) apply **formula neutralization**: a text cell that a spreadsheet would run as a formula (starting with `=`, `+`, `@`, tab, carriage return, or `-` unless the whole cell is a number) gets a leading `'`, so stored text such as `=HYPERLINK(...)` cannot execute when the file is opened. Numbers, including negative ones like `-131`, are unchanged. Import templates and other files meant to be re-imported are not neutralized, since the `'` would become part of the imported value.
_Avoid_: Excel formula cell wrappers (`="..."`); using CSV as the Excel text-preservation format (use **XLSX download** for that); different wire conventions for templates vs exports; neutralizing import templates

**XLSX download**:
Excel workbook export from **Container export** workflows. Preserves identifier and code columns as text cells (leading zeros, long barcodes) without CSV workarounds.
_Avoid_: Expecting the same text-preservation behaviour from **CSV download**

**Export column**:
A named field available in **Container export** and **Collection table snapshot export** (e.g. barcode, subject name, collection date). Each export column has a defined kind — identifier, numeric, date, timestamp, or text — that governs how values appear in CSV and XLSX without lab staff configuring formatting per download.
_Avoid_: Treating all digit-shaped values as identifiers by heuristic; expecting per-column format toggles in **Export configuration** (configurations choose which columns appear, not how they are typed)

**Identifier column**:
An **Export column** whose values are opaque codes or labels (barcodes, IDs, names, paths) that must not be treated as arithmetic numbers. Plain strings in **CSV download**; text cells in **XLSX download**.
_Avoid_: Numeric column (quantities, densities); Excel formula wrappers in CSV

**Export filter file**:
A CSV uploaded to specify which containers to include in a **Container export**. Does not create or modify operational data. Column requirements depend on the entry point — multi-study subject list (`study_short_code`, `subject_name`), single-study subject list (`subject_name` only), or barcode list (`barcode`). Required columns use **canonical snake_case headers** in documentation and error messages; parsers accept a small fixed alias set per column (e.g. space-separated variants) and case-insensitive matching so Excel-edited files still work.
_Avoid_: Bulk import; import file; treating upload as data entry; open-ended header guessing; requiring exact header casing

**Export summary**:
Feedback returned after a **Container export** submit — match counts, subjects or barcodes not found, subjects with no matching containers, and related warnings. Shown in the UI alongside the downloaded file; returned in the POST response envelope with the export payload.
_Avoid_: Export report (too vague); **Export filter file** (that is the upload input); **CSV download** (that is the output file); statistics page reporting

### Container wire vocabulary

**Sheet name**:
The name of a **Sheet** **Collection** within a box or bag — shared by one or more **Paper** containers on that sheet. Distinct from the per-paper spot identifier (**Paper sublabel**).
_Avoid_: `label` (ambiguous with spot id); treating sheet name as barcode

**Paper sublabel**:
Optional per-paper spot identifier within a **Sheet** (e.g. to distinguish multiple papers on the same sheet). Inbound API uses `sublabel`; persisted as `paper.sublabel`. On the wire and in export, appears as `sublabel`, not `barcode`.
_Avoid_: `barcode` for paper containers; grid **position** on paper (not applicable)

**Container placement vs identity**:
**Placement** is where a container sits in the hierarchy — on the wire, expressed as `collection` (plate, box, or sheet type with id and name; optional grid `position` for tubes/wells only). For **Paper** containers, `collection` is the **Sheet**; a box or bag parent applies only when creating or resolving a sheet by name. **Identity** is the lab identifier at the container variant root: `barcode` (micronix/cryovial), `sublabel` (paper).
_Avoid_: Stuffing paper spot ids into `collection.barcode`; sending JSON `null` for unset optional wire fields; expressing paper placement as a box/bag with a separate sheet-name field

### System

**SampleDB**:
The application — a specimen inventory and workflow system for research and clinical labs.
_Avoid_: LIMS (unless describing the broader category externally), ELN, SRA submission system (not available today)

**Data fix**:
A one-time SQL change that one install's operator runs by hand against that install's database with `bun run data-fix` in `packages/api`, to carry out decisions about that install's own data. Unlike a numbered migration, it ships to no other install, so it may name that install's rows by id. The runner copies the database first, refuses a database below the current schema version, runs the fix in one transaction, and records it in `data_fix_log` so it runs only once. The EPPIcenter lab's fixes live in `ops/data-fixes/`.
_Avoid_: Migration (for a change to one install's data); a migration changes every install's schema.

**Connected app**:
An external application a user has approved to act as them against SampleDB, such as Claude Code. A connection belongs to one user and one registered client, and acts with the user's current role capped at **Member** (never **Admin**).
_Avoid_: API token (users never handle raw credentials), bot, service account

**MCP endpoint**:
The HTTP address under the API path prefix (`/api/mcp`) where the SampleDB instance answers Model Context Protocol requests directly over stateless Streamable HTTP.
_Avoid_: Local MCP server (the tools live on the instance, not on the user's laptop)

**Transfer link**:
A short-lived, single-file HTTP address bound to one user and one **Connected app** for uploading an import CSV, plate-scanner CSV, or **Export filter file**, or downloading an export, reconciliation, or query-result file, without passing bulk file contents through an AI model.
_Avoid_: Signed URL, temp link, presigned link

**Change plan**:
A short-lived, server-validated batch of typed MCP write operations (`archive_containers`, `move_containers`, `update_containers`, `create_control_batch`) created by `propose_changes` and bound to one user and **Connected app**. Reviewing its grouped diff and calling `apply_changes(planId)` executes all operations atomically in one transaction with **Activity events** only if every precondition still matches current database state.
_Avoid_: Draft, transaction token, arbitrary SQL mutation

**Reconciliation**:
Comparing a physical plate or cryovial box scanner CSV against SampleDB's recorded **Container placement** and **Custody status** (`reconcile_collection`) without modifying data, classifying tubes into matched, missing from scan, not in database, placed elsewhere, archived in scan, and previously archived from the Collection.
_Avoid_: Scan move (a reconciliation is read-only; a **Scan move** mutates placement)

**Curated views**:
The nine non-sensitive, read-only SQLite views (`v_locations`, `v_collections`, `v_studies`, `v_subjects`, `v_control_definitions`, `v_control_batches`, `v_specimens`, `v_containers`, `v_activity`) exposed through MCP `query_views`. They omit credentials, tokens, sessions, and admin-only Activity categories while exposing human-readable names for analytical queries.
_Avoid_: Base tables, raw SQL access to `users`/`sessions`/`activity_events`

**Integration API**:
The versioned, read-only server-to-server HTTP API (`/api/integrations/v1`) through which external lab systems — such as EPPIcenter Commander — verify user credentials, check user status, resolve **Containers** from plate-map identifiers, and look up **Provenance hierarchy** records without writing to SampleDB. Authenticated with an admin-minted **Service token** and, on data requests, an acting-user header checked against an active, approved account on every call.
_Avoid_: Treating the Integration API as a write API or adding downstream assay schemas to SampleDB

**Service token**:
An admin-minted random bearer credential stored only as a SHA-256 hash in `api_tokens` and accepted exclusively on `/api/integrations/v1/*`. Distinct from a browser session cookie and from a **Connected app** OAuth token; never accepted on `/api/mcp` or ordinary `/api/*` routes.
_Avoid_: Conflating with **Connected app** tokens or personal API keys for lab staff

**Record authorship**:
The users who created and last updated a record (`created_by` and `updated_by` in the database). Detail pages show `"Created <date> by <name> · Updated <date> by <name>"`. Opt-in **Export columns** (`created_by`, `updated_by`) and MCP lookups (`find_collections`, `list_studies`) return user names when recorded. Raw `createdBy` and `updatedBy` integers stay off the wire; API responses carry optional `{ id, name, deactivated? }` objects (`createdByUser`, `updatedByUser`) loaded in one batched query per response and omitted when unset. Older records created before SampleDB recorded creators have no stored user and show `"Not recorded"` (never `"Unknown user"`). Deactivated accounts show `"<name> (deactivated)"`.
_Avoid_: Labeling blank legacy creators `"Unknown user"` or guessing a creator; exposing raw `createdBy`/`updatedBy` integers on the wire; adding `created_by`/`updated_by` to default export or table views

**Activity event**:
A recorded change in SampleDB. Each event captures who acted, when it happened, which channel was used (the web app, a **Connected app**, a **Transfer link**, or system), the action and outcome, the affected records, and a compact summary. One logical action, such as a bulk import, **Scan move**, edit, or **Destructive action**, writes one event in the same database transaction as the change so the two always agree. Unlike Error Logs (operational failures for debugging, ADR 0004), Activity events answer who did what and when across data, sign-in, user, settings, and Connected app changes. Routine reads, exports, and personal preferences are not recorded. Activity events are for day-to-day tracing and are not a formal, tamper-proof compliance trail.
_Avoid_: Audit log (implies formal compliance that SampleDB does not claim), provenance (reserved for biological origin in **Provenance hierarchy**), error log (separate sink for operational failures)

**Record history**:
The chronological list of **Activity events** that created, changed, moved, or derived one specific record (such as a **Container**, **Specimen**, **Subject**, **Study**, **Collection**, **Location**, or **Control batch**). Shown newest first in the History panel on detail pages alongside **Record authorship**, and queryable through MCP `list_activity`. For records created before tracking began, the History panel notes that earlier history is not recorded.
_Avoid_: Provenance (reserved for biological origin), audit log (implies formal compliance), version history or changelog (events keep compact summaries, not restorable row snapshots)

## Scope

What SampleDB is and is not — for product descriptions and documentation.

**In scope today**:
Specimen inventory and provenance (studies, subjects, specimens), physical storage tracking (containers, collections, locations), bulk CSV import and export, blood controls, container derivations, and assay *preparation* workflows such as qPCR plate layout and template export. Plate scan validation for micronix collections.

**Out of scope today**:
Full LIMS or ELN replacement. Broad instrument integration. qPCR result import. SRA/NCBI submission management. General assay result storage (sequencing, qPCR runs, etc.).

**Roadmap** *(internal only — do not publish in README, user guide, or package metadata)*:
Full qPCR support including result import. SRA/NCBI submission management. **Assay result** tracking — storing and linking experimental outputs (qPCR results, sequencing data) to specimens, containers, or experiments.

### Planned domain terms

**Assay result** *(roadmap)*:
Experimental output from a lab assay (e.g. qPCR amplification data, sequencing read metrics), linked to the specimen, container, or experiment that was tested.
_Avoid_: Result (too vague), run (a run produces results; distinguish **Experiment** / **Run** when those terms are defined)

## Example dialogue

> **New lab staff:** Where do I start when we get a new clinical study?
>
> **Domain expert:** Create a **Study** first — that's the container for everything in that protocol. Then add **Subjects** (your participants). When blood comes in, you register a **Specimen** for each collection event and tie it to the subject.
>
> **New lab staff:** And when we put the tubes in the freezer?
>
> **Domain expert:** That's the storage side. Each tube becomes a **Container** linked to the specimen — if you split the draw into three tubes, that's three containers, three aliquots, still one specimen. Containers go into a **Collection** — say, a micronix plate — and the plate sits at a **Location** in your freezer hierarchy. Provenance first, storage second.
>
> **New lab staff:** What if we extract DNA from one of those tubes?
>
> **Domain expert:** That's a **Derivation** — a transformation we track. The original tube is the parent container; the extracted DNA goes in a child container with its own specimen record. Different from aliquoting, where you're just dividing the same collection across tubes.
