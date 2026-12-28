---
title: Data integrity
description: Audit empty collections and maintain data consistency (admin-only).
---

Data integrity tools help administrators audit database consistency and clean up empty collections in bulk. These pages are **admin-only**; members and administrators can also delete individual empty collections from **Browse Data → Collections** or from an empty collection's detail page.

## Page structure

The Data Integrity area (**Admin → Data Integrity**, or `/admin/data-integrity`) is split into:

- **Overview** (`/admin/data-integrity`): summary counts and links to the two sub-pages.
- **Empty collections** (`/admin/data-integrity/empty-collections`): list of empty plates/boxes/bags with checkboxes and **Delete selected** for bulk cleanup.
- **Integrity report** (`/admin/data-integrity/report`): read-only checks in collapsible sections (see below).

From the command palette, run **Go to Data Integrity**, **Data Integrity — Empty Collections**, or **Data Integrity — Report**.

## Integrity report (read-only)

The **Integrity report** sub-page lists rows that failed one or more checks. Each section is collapsible and shows a count. Fixing issues is done outside this page (e.g. via normal app flows or database corrections).

- **Collections with missing location.** Plates, boxes, or bags whose `locationId` no longer exists in `location`.
- **Containers with missing specimen.** Storage containers that reference a deleted specimen.
- **Subtype orphans.** `storage_container` rows with no corresponding row in any of micronix_tube, cryovial_tube, paper, or static_well.
- **Sheets with missing box or bag.** Sheets that reference a deleted box or bag.
- **Specimens with missing subject or batch.** Specimens that reference a deleted study subject or control batch.
- **Study subjects with missing study.** Study subjects that reference a deleted study.
- **Derivation broken references.** container_derivation rows with missing parent or child container.
- **Storage container tag orphans.** Tag links that reference a deleted container or tag.
- **Duplicate tube barcodes.** Micronix and cryovial tubes that share a barcode, comparing without case or surrounding spaces, so `CK3-3FR4` and `ck3-3fr4` count as one barcode. **Spellings** lists each stored form when they differ. Moves and derivations refuse to pick between these tubes, so identify them by container id or position.
- **Duplicate Specimens.** Specimens of one Subject with the same Specimen type and collection date, dated or undated. Registration treats these as one collection event and adds new Containers to the existing Specimen, but older data can hold groups. Merge them by hand if they are one collection event. Fresh installs refuse a second dated Specimen; upgraded databases do not.
- **Subject names that differ only by case.** Subjects in one study whose names are the same ignoring case, such as `abc-1` and `ABC-1`. Subject names in a study ignore case, so the app refuses new ones. Merge or rename the Subjects.
- **Collection names that differ only by case or spaces.** Plates, boxes, or bags of one type, or sheets in one box or bag, whose names are the same ignoring case and surrounding spaces. Names are quoted to show the spaces. Click one to open it and use **Edit…** to rename it, or delete it if it is empty.
- **Containers in a type their Specimen type does not allow.** Containers whose Container type is not one of the allowed Container types of their Specimen type. Allow the type for the Specimen type in Reference data, or correct the Container.
- **Exhausted Containers with remaining quantity.** Containers whose comment says `exhausted` but whose remaining quantity is above 0, so they show as In Use. Set the remaining quantity to 0 if the material is used up.
- **Placeholder collection dates.** Specimens dated `1970-01-01`, `1999-09-09`, `1899-12-30` or `1111-01-01`, dates often stored when the real date was unknown. Clear the date or enter the real one.
- **Collection dates in the future.** Specimens whose collection date is after today. New dates in the future are refused; correct the legacy ones by hand.
- **Location path inconsistencies.** Locations whose stored `path` does not match the path computed from the parent chain.
- **Collection date not ISO.** Specimens whose collection date is not a real date written `YYYY-MM-DD`. Date filters, exports, and study summaries can't read such a date, so they leave these Specimens out. An upgrade to schema version 8 converts `M/D/YY` and `M/D/YYYY` dates and leaves any other value as it was, for you to find here. A fresh install refuses a second dated Specimen for one Subject (or control batch), Specimen type and collection date, so there the upgrade also leaves a date as it was when converting it would make two Specimens share that combination: for example `1/2/24` on one Specimen and `2024-01-02` on another. Correct the date of each Specimen listed, or merge the Specimens if they are one collection event.
- **Containers with an invalid Grid position.** Tubes or wells whose stored position is not a well or slot of their plate (A01–H12) or box (A01–J10), or is not stored as a row letter plus a two-digit column (`A1` instead of `A01`). Such a tube shows as unplaced, and another tube can be put in its cell. These count toward the overview issue total. Move each one to its real position, or clear the position. An upgrade to schema version 10 repairs the legacy cases automatically: it strips leading dashes (`--A01` becomes `A01`) and clears positions that are the tube's own barcode or `NA`. It leaves a position as it was, for you to find here, when it fits none of these cases or when repairing it would put two Containers in one position of a Collection.
- **Archived Containers with a Collection or Grid position.** Archived containers (`archived_at` set) whose subtype row still references a collection (`collection_id` or `sheet_id`) or a grid position. Archiving should detach a container from its collection and clear its position. Counts toward the overview issue total.
- **Non-archived Containers without a Collection.** Typed containers (micronix tube, cryovial tube, static well, or paper) whose `archived_at` is unset but whose subtype row has no collection (`collection_id` or `sheet_id` is `NULL`). Return each container to a collection or archive it. Counts toward the overview issue total.
- **Non-archived Containers with stale archive metadata.** Containers whose `archived_at` is unset but that still carry `archived_by`, `archive_reason`, or last-known placement snapshot fields (`archived_from_*`). **Return to storage** should clear all archive metadata. Counts toward the overview issue total.
- **Non-root External Locations.** Non-root locations (`parent_id` set) that have `is_external` set directly. Only root locations may be marked as [External Locations](/docs/guides/workflows/locations/#external--off-site-locations); descendants inherit the setting from their root. Counts toward the overview issue total.
- **Containers with no grid position.** Tubes or wells in a collection with no well or slot. Legacy rows are allowed and do **not** count toward the overview issue total. Archived containers are excluded—they have no collection and are not flagged as missing a grid position. Assign a position via edit or scan move when the well is known.

## Empty collections

A **collection** is a container that can hold items: micronix plates, cryovial boxes, boxes, and bags. An **empty collection** is one that has zero items (no tubes, wells, or sheets). Empty collections may be left behind after moves, imports, deletions, or bulk archiving every container in a plate or cryovial box.

### Viewing empty collections

1. Go to **Admin** → **Data Integrity** → **Empty collections** (or `/admin/data-integrity/empty-collections`).
2. The table lists all collections that currently have no items.
3. Each row shows type, name, and location path.

### Deleting empty collections

1. In the Empty collections table, select one or more rows with the checkboxes.
2. Click **Delete selected (N)**.
3. Confirm in the modal. Only collections that are **still empty** at the time of the request are deleted.
4. The result shows how many were deleted and, if any could not be deleted, short error messages (e.g. collection no longer empty or not found).

**Caveats:**

- Deletion is **not** cascaded to other data; only the collection row is removed. Because the collection is empty, there are no child records to worry about.
- If a collection gains an item between when you load the page and when you click Delete, that collection will be skipped and reported in the errors list.
- Deleting an already-deleted or invalid ID is reported as an error and does not affect other selected collections.
