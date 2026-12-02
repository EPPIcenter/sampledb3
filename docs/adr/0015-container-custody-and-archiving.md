# Container custody: archived Containers leave their Collection and keep a placement snapshot

---
status: accepted
---

Every **Container** had to belong to a **Collection**: the subtype tables declared `collection_id` (micronix tubes, cryovial tubes, static wells) and `sheet_id` (paper) `NOT NULL`. A tube that was consumed, discarded, shipped loose, lost or damaged therefore stayed on its last plate or box, usually as an **Unplaced container**. Plate scan validation expected it, Location queries and in-stock counts reported it as stored, and its Collection could never be deleted as empty. Labs marked such tubes with an `Archived` **Tag** or zeroed their quantity, which conflated three separate things.

We make **Custody status** a lifecycle of its own, separate from **Container quantity status** and from **Tags** (see [CONTEXT.md](../../CONTEXT.md)). An **Archived container** keeps its subtype row (and so its type and identifier) but has no Collection, no **Grid position** and no **Location**. Archiving detaches it and records where it was; **Return to storage** places it back into an existing Collection.

## Model

- Custody is derived, never stored as an enum. A Container is **archived** when `storage_container.archived_at` is set, and **on site** when it is not and its subtype row has a Collection. The status set is open: **off site** (#185) covers a Container that is not archived and whose Collection sits under an **External Location**; Control in-stock counts exclude it alongside archived Containers.
- Invariant for an Archived container: `archived_at` set, subtype `collection_id` / `sheet_id` NULL, `position` NULL. `archived_by`, `archive_reason` and the snapshot columns are set only while archived, and Return to storage clears them.
- A Container with no subtype row (type `unknown`) is never archived by that fact alone; custody comes from `archived_at`. The integrity report flags a typed Container that has no Collection while not archived.
- **Archive reason** is optional and one of `consumed`, `discarded`, `shipped`, `lost`, `damaged`, `other`.

## Schema (migration 018, schema version 18)

- The four subtype tables are rebuilt (SQLite cannot drop `NOT NULL` in place) with `collection_id` / `sheet_id` nullable. The three grid tables gain `CHECK (collection_id IS NOT NULL OR position IS NULL)`: a Grid position needs a Collection. Every index is recreated, 12 in all, including micronix's unique barcode.
- The migration starts with `PRAGMA defer_foreign_keys = ON`. Installs can hold a tube whose Collection row is gone; copying it into the rebuilt table would fail an immediate foreign-key check and abort startup ([ADR 0003](./0003-sqlite-schema-evolution.md) fails hard). Deferred, the copy adds the violation and dropping the old table removes it, so the row survives unchanged and the commit succeeds.
- `storage_container` is not rebuilt (too many tables reference it). It gains, by `ADD COLUMN`: `archived_at` (UTC `YYYY-MM-DD HH:MM:SS`), `archived_by` (foreign key to `users`), `archive_reason`, and a last-known placement snapshot of five columns: `archived_from_collection_type`, `archived_from_collection_id`, `archived_from_collection_name`, `archived_from_position`, `archived_from_location_path`. A partial index covers `archived_at IS NOT NULL`.
- The snapshot has no foreign keys on purpose. Archiving every Container on a plate leaves it empty, and the empty plate must be deletable without losing the record of where its tubes were.
- The migration changes no Tag data. A lab that used an `Archived` Tag converts it with a **Data fix** of its own.

## Reads

- Container placement gains a third variant for a typed Container with no Collection, beside the stored (typed, with Collection) and unknown (no subtype row) variants. The stored variant's `collection` stays non-null, so code that has a stored placement need not check for null.
- Readers that join subtype rows to their Collection treat a missing Collection as "no placement", not as an error. An Archived container keeps its barcode or sublabel, so barcode and id lookups still find it.

## Bulk archive

- A bulk archive selects Containers by id, by Collection (every Container, or on a plate or cryovial box only its **Unplaced containers**, by the same rule the plate and box pages use), or by a list of tube barcodes (micronix and cryovial, trimmed and case-insensitive). A preview reads the same resolution and changes nothing.
- Selected items that cannot be archived (no such Container, already archived, no type, unknown barcode, or ambiguous barcode matching multiple tubes) are reported by the preview and skipped by the archive, which archives the rest in one transaction. A selection with nothing to archive is refused. Skipping, not refusing, lets a user confirm a preview that lists a few already-archived or missing tubes without editing the selection.
- One `container.archived` event records the bulk archive with counts, the reason and capped source Collections, never a list of barcodes or sublabels. It links every archived Container, its Specimen and each source Collection, so it appears in each one's Record history.

## Considered options

- **Keep archived Containers on their last Collection and add a flag**: rejected. It keeps the Collection non-empty, keeps them in grid and scan reads unless every reader filters, and still needs the snapshot once the Collection is deleted.
- **A separate archive table, moving rows out of the subtype tables**: rejected. Barcode uniqueness, Derivation and qPCR links, and every identifier lookup would have to look in two places.
- **A stored custody enum column**: rejected. It could disagree with the Collection columns; deriving it keeps one source of truth.
- **A foreign key on `archived_from_collection_id`**: rejected, as above: it would block deleting the emptied Collection.
- **Loosening the stored placement variant's `collection` to nullable**: rejected. Every reader of a stored placement would have to handle null; a separate variant keeps the narrowing in one place.

## Consequences

- One module owns archive and Return to storage writes, each in `withWriteTransaction` with an Activity event ([ADR 0013](./0013-activity-events.md)).
- Container selection gains a custody filter that narrows Containers but is not a Container-level filter, so Specimens with no Containers stay on the statistics dashboard (amends [ADR 0011](./0011-container-selection.md)).
- The app and Integration API wire contracts gain optional archive fields, and the Integration API a `container_archived` warning (amends [ADR 0014](./0014-read-only-integration-api.md)).
- Plate scan validation stops expecting archived tubes and reports a scanned archived tube as such; a Scan move refuses an Archived container.
