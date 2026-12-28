---
title: Containers
description: Track tubes, papers, wells, and the collections that hold them
---

A **container** is the physical unit that holds specimen material. A **collection** is the plate, box, or bag you handle as one piece. The stored chain is Specimen → Container → Collection → Location. A specimen can exist without a container until it is stored.

## Container types

**Micronix Tubes.** Small tubes in 96-well plates. Require a plate, a unique barcode, and a position (`A01` through `H12`).

**Cryovial Tubes.** Vials in boxes. Require a box and a position. Position format follows the box (`A5` or `25`). Barcode is optional.

**Papers.** Dried blood spot sheets in a box or bag. Require **sheet name**. Optional **spot label**, stored as `sublabel` in CSV and API data. Papers do not use tube barcodes or grid positions.

**Static Wells.** Fixed wells in a plate. Require a collection. Position is optional and uses the same A01-H12 format as micronix.

## Collection types

**Micronix Plates.** Named plates, optional barcode, stored at a location. Typically 8×12.

**Cryovial Boxes.** Named boxes, optional barcode. Layout is not declared up front; positions are whatever you enter when adding tubes.

**Boxes** and **Bags.** Hold paper sheets. **Sheets** group papers inside a box or bag.

## Create a collection

There is no standalone "create plate" page. Collections are created when a workflow needs them:

- **Move Micronix Tubes** or **Move Cryovial Tubes:** **Create Plates** or **Create Boxes** when the destination does not exist. See [Container movement](/docs/guides/bulk-operations/container-movement/).
- **Bulk import:** assign a location on the **Collection Locations** step when the CSV names a collection that is not in the database; the import creates it.
- **Specimen registration** or **Add container:** **Create new collection** on the collection field.

You provide a name, a location, and optionally a barcode.

## Add a container to a specimen

On the specimen form, select **Add Container** under Container Registration. Type to search collections by name; matches show name and storage path. You can create a new collection from the same control when the flow allows it.

- Micronix: unique barcode and position.
- Cryovial: position, optional barcode.
- Paper: **sheet name**, optional **spot label**.
- Static wells: position optional.

**Unit (Optional)** and total and remaining quantity are prefilled for the type.

Collection detail pages do not have an add-specimens control. To put a specimen in an existing collection, register it with **Add Container** checked, use **Add container** on the specimen detail page, or use [Bulk import](/docs/guides/bulk-operations/import/).

### Add container from specimen details

On the specimen detail page, in **Containers**, click **Add container**. Choose the type allowed for that specimen type, select or create a collection, and enter the required fields.

## Container detail page

Shows type, barcode or sublabel, grid position or sheet, collection, location, and status. Notes appear here and on the specimen and subject pages.

SampleDB separates **Container quantity status** from **Custody status**:

- **In Use** and **Exhausted** reflect remaining quantity while a container is in storage (`> 0` is **In Use**; `0` is **Exhausted**). An exhausted container is still physically in its collection.
- **Off-site** means the container is stored in a collection under an [External Location](/docs/guides/workflows/locations/#external--off-site-locations), such as a plate shipped intact to a collaborator. An **Off-site** badge appears beside the heading on the container detail page and on its collection detail page alongside the container's quantity status.
- **Archived** means the physical container is no longer in tracked storage (consumed, discarded, shipped loose, lost, or damaged). Its record, barcode or sublabel, specimen, derivations, qPCR links, tags, and notes are kept, and its status pill shows **Archived** rather than **In Use** or **Exhausted** even if remaining quantity is still above zero.
- **Unplaced** is different from archived: an **Unplaced container** still belongs to a plate or cryovial box, just without a valid grid position.
- An **Archived** status comes from archiving, not from a user-defined `Archived` tag.

The footer shows who created and last updated the container (`Created <date> by <name> · Updated <date> by <name>`). Older records created before SampleDB recorded creators show **Not recorded**. Deactivated accounts show `(deactivated)` after the user's name.

## Archiving containers

When a tube, well, or paper spot leaves tracked storage, archive it instead of leaving it on its plate, box, or sheet. (If a whole plate, box, or bag leaves the lab with its grid layout still tracked, move the collection to an [External Location](/docs/guides/workflows/locations/#external--off-site-locations) instead of archiving its containers as **Shipped**.) Archiving detaches the container from its collection and grid position, freeing the cell or sheet slot, and removes it from plate/box grids, **Unplaced** lists, expected [Validate Plate Scan](/docs/guides/features/plate-scan-validation/) tubes, location contents, control inventory counts, and default on-site [Statistics](/docs/guides/advanced/statistics/) and study exports.

Archived containers stay searchable in global search (with an **Archived** badge and last placement), remain reachable by barcode or ID on their detail page, keep all derivation and qPCR links (you can still create derivations from an archived parent container), and are always included in [Micronix Barcode Export](/docs/guides/advanced/barcode-export/). A [Scan move](/docs/guides/bulk-operations/container-movement/) refuses archived containers; use **Return to storage** first.

### Archive a single container

1. On the container detail page, click **Archive**. Members and administrators see this button; viewers don't.
2. Optional: choose a **Reason**: **Consumed**, **Discarded**, **Shipped**, **Lost**, **Damaged**, or **Other** (or leave **No reason**).
3. Choose whether to check **Set remaining quantity to 0**. Picking **Consumed** checks it by default; picking **Shipped**, **Lost**, or **Damaged** clears it so the recorded quantity is kept. You can change the checkbox before confirming.
4. Click **Archive container**.

The container leaves its collection and grid position. An **Archived container** banner on its detail page shows when and by whom it was archived, the reason, and its **Last placement** (collection, position, and location path). You can still edit an archived container's notes, tags, quantity, unit, and barcode or sublabel with **Edit**. The archive is recorded in the record history of both the container and the collection it left.

### Return an archived container to storage

Archiving is reversible. If an archived tube, well, or paper spot was archived by mistake or returned to the lab, place it back into storage:

1. Open the archived container's detail page (from search, its specimen or subject page, or a derivation link).
2. In the **Archived container** banner, click **Return to storage**. Members and administrators see this button; viewers don't.
3. Select an existing compatible collection (**Micronix plate** for micronix tubes and static wells, **Cryovial box** for cryovial tubes, or **Sheet** for papers). This dialog does not create a new collection—create one first if needed. The dialog shows the container's **Last placement** for reference.
4. For plates and cryovial boxes, optionally enter a free **Position** (for example `A01`, within `A01`–`H12` for plates or `A01`–`J10` for cryovial boxes). Leave blank to place the container in the collection as **Unplaced**. Papers do not have grid positions.
5. Optional: adjust **Remaining quantity** (prefilled with the container's current remaining quantity).
6. Click **Return to storage**.

The container rejoins the chosen collection, its archive metadata and last-placement snapshot are cleared, its status returns to **In Use** or **Exhausted** based on remaining quantity, and the return is recorded in the record history of both the container and the destination collection.

### Bulk archive from a collection

To retire a spent plate, a box of discarded cryovials, or a sheet of used spots, archive containers together from a micronix plate, cryovial box, or sheet detail page. Members and administrators see these buttons; viewers don't.

- **Archive all containers…** archives every container in the collection, including Unplaced containers.
- **Archive Unplaced (_N_)…** (plates and cryovial boxes, shown when unplaced containers exist) archives only the containers listed under **Unplaced**.
- **Archive selected (_N_)…** archives the rows you check in **Table** view.

1. Click one of the buttons. SampleDB previews the archive: how many containers will leave storage, the collections they will leave, and any selected items it will skip (such as containers that are already archived).
2. Optional: choose a **Reason** and whether to check **Set remaining quantity to 0**, as for a single container.
3. Click **Archive _N_ containers**.

Every archivable container is archived in one transaction: if any write fails, none is archived. The operation writes one event to the record history of the collection and of each archived container. When you archive every container on a plate or cryovial box, the collection becomes empty and any member can delete it with **Delete collection…**.

### Bulk archive by barcode CSV or pasted list

To archive micronix or cryovial tubes across one or more collections by barcode, open **Operations → Archive Containers** in the sidebar (or press **Ctrl+Shift+K** / **Cmd+Shift+K** and run **Archive Containers**). This page is available to members and administrators only and accepts up to 2,000 barcodes at once.

1. Under **1. Select tubes by barcode**, provide the barcodes using either input:
   - **Upload barcode CSV**: select a `.csv` file with a `barcode`, `container_barcode`, or `container barcode` column (header matching is case-insensitive).
   - **Or paste barcodes**: paste tube barcodes separated by new lines, commas, semicolons, or tabs (a leading header like `barcode` is ignored automatically). Duplicates are removed automatically.
2. Click **Preview archive**.
3. Under **2. Review & confirm**, check the matched count, **Collections they leave**, and the **Matched tubes** table (showing Barcode, Type, Collection, and Position with links to each container). Any barcodes that cannot be archived are listed as skipped items with a badge (**Already archived**, **Unknown barcode**, **Ambiguous barcode**, **Not found**, or **Untyped**); they are skipped on confirmation instead of blocking the rest. If no matched containers can be archived, confirmation stays disabled.
4. Optional: choose a **Reason** and whether to check **Set remaining quantity to 0**.
5. Click **Archive _N_ containers**.

All matched containers are archived together in one transaction and recorded as a single event across the containers and their source collections. The completion banner summarizes how many containers were archived and zeroed, **Collections updated**, and any **Skipped items**, with a **Start another archive** button.

## Position and barcode rules

Micronix and static wells: letter plus two digits. `A01` is stored; `A1` is padded to `A01`. Cryovial: match the box and stay consistent inside it.

Micronix barcodes must be unique across the system. Paper uses **sheet name** and optional **sublabel**, not the tube `barcode` column. Collection barcodes are optional.

## Browse collections

Open **Browse Data → Collections**. Tabs: **All**, **Micronix Plates**, **Cryovial Boxes**, **Boxes**, **Bags**. See [Browsing collections](/docs/guides/features/browse-collections/).

Micronix plate and cryovial box pages include a grid of occupied and empty cells. The grid always shows the whole plate (A–H, 1–12) or box (A–J, 1–10). Tubes that belong to the plate or box but have no position, or a stored position that is not a cell of the grid, appear below the grid in an **Unplaced** section, labelled with the stored value. Box and bag pages list sheets. Every collection detail page (plate, cryovial box, box, bag, and sheet) shows who created and last updated it in the header, and displays an **Off-site** badge when the collection is stored under an [External Location](/docs/guides/workflows/locations/#external--off-site-locations). Every collection type has a **Table** view and **Export CSV**, which downloads the rows currently shown; on plates and boxes this includes unplaced tubes after the grid rows.

## Rename a collection or change its barcode

Members and administrators can edit any collection, whether or not it holds anything. Open its detail page and click **Edit…**, or click **Edit** on its row in **Browse Data → Collections**. Sheets are not in that table, so edit a sheet from its own page.

- **Name.** Every collection type has one. Containers, positions, and location stay the same.
- **Barcode.** Micronix plates and cryovial boxes only. Clear the field to remove the barcode.

A new name must differ from the other collections of the same type by more than letter case or surrounding spaces. For a sheet, only the other sheets in the same box or bag count. Two plates, or two cryovial boxes, cannot share a barcode.

The old name stops working once you save. An import file that still uses it no longer matches the collection, and can create a new one with the old name. **History** on the detail page lists the old and new values. An [archived container](#archiving-containers) keeps the collection name it had when it was archived.

To change where a collection is stored, use [Move collections](/docs/guides/features/collection-move/).

## Delete a collection

### Empty collections

Members and administrators can delete an empty collection — a micronix plate or cryovial box with no tubes or wells (placed or unplaced), or a box or bag with no sheets. Viewers cannot delete collections.

You can delete an empty collection from its detail page (**Delete collection…**) or directly from **Browse Data → Collections** (where an **Empty only** filter lists collections with zero items). Deleting an empty collection removes only the collection itself and cannot be undone.

### Collections with contents (administrators only)

Only administrators can delete a collection that still holds items. On a plate, cryovial box, box, or bag (not the sheet-only page), **Delete collection** removes:

- The collection
- Every container in it
- Specimen records that would have no storage left (a specimen with another container elsewhere is kept)
- Optional: with **Also remove study participants (subjects) that have no specimens left**, subjects who would have no specimens. Control batches are never removed this way.

Before you confirm, the dialog counts the containers, specimens, and subjects the delete removes. Subjects count only when the option to remove them is on; otherwise the dialog shows how many would be left with no specimens. Containers that belong to the collection but have no grid position are counted and removed too.

Type the exact collection name to confirm. The operation is all or nothing. Afterwards the Collections list, dashboard, study and subject pages, and location contents show the result.

### When deletion is blocked

| Code | Meaning | What to do |
|------|---------|------------|
| `qpcr_wells_link_storage_containers` | A container is assigned on a qPCR well. | Clear that assignment, then try again. See [qPCR experiments](/docs/guides/features/qpcr-experiments/). |
| `qpcr_wells_link_specimens` | A specimen you would remove is still on a qPCR well. | Clear the well, then try again. |
| `container_derivation_spans_outside_collection` | A derivation parent is in this collection and the child is in another. | Move or remove the child, or reassign the derivation. Deleting a collection that only holds child containers is allowed. |

The dialog lists blockers before you confirm, and keeps **Delete collection** disabled until they are fixed. Nothing is partially deleted. Fix the listed codes and open the dialog again.

To move tubes between plates, see [Container movement](/docs/guides/bulk-operations/container-movement/). To move a whole plate or box to a new freezer, see [Move collections](/docs/guides/features/collection-move/).
