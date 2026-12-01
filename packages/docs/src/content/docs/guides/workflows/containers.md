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

Shows type, barcode or sublabel, grid position or sheet, collection, location, and status. Status is **In Use** when remaining quantity is greater than zero, and **Exhausted** when it is zero. Notes appear here and on the specimen and subject pages.

The footer shows who created and last updated the container (`Created <date> by <name> · Updated <date> by <name>`). Older records created before SampleDB recorded creators show **Not recorded**. Deactivated accounts show `(deactivated)` after the user's name.

### Archive a container

When a tube, well, or paper spot is no longer in storage (used up, discarded, shipped loose, lost, or damaged), archive it instead of leaving it on its plate, box, or sheet. Archiving keeps the container's record: its barcode or sublabel, specimen, derivations, qPCR links, tags, and notes.

1. On the container detail page, click **Archive**. Members and administrators see this button; viewers don't.
2. Optional: choose a reason: **Consumed**, **Discarded**, **Shipped**, **Lost**, **Damaged**, or **Other**.
3. Choose whether to set the remaining quantity to 0. Choosing **Consumed** selects it; choosing **Shipped**, **Lost**, or **Damaged** clears it, so the recorded quantity is kept. You can change the choice.
4. Click **Archive container**.

The container leaves its collection and grid position, so its cell or sheet slot is free again. Its status becomes **Archived**, never **In Use**, even if quantity remains. A banner shows when and by whom it was archived, the reason, and its last collection, position, and location. You can still edit an archived container's notes, tags, quantity, unit, and barcode or sublabel with **Edit**. The archive appears in the record history of the container and of the collection it left.

An **Archived** status comes from archiving, not from a tag named `Archived`.

### Archive containers in bulk

To retire a spent plate, a box of discarded cryovials, or a sheet of used spots, archive its containers together from the micronix plate, cryovial box, or sheet detail page. Members and administrators see these buttons; viewers don't.

- **Archive all containers** archives every container in the collection, including Unplaced containers.
- **Archive Unplaced** (plates and cryovial boxes) archives only the containers listed under **Unplaced**.
- **Archive selected** archives the rows you tick in **Table** view.

1. Click one of the buttons. SampleDB previews the archive: how many containers leave storage, the collections they leave, and any selected container it will skip, such as one that is already archived.
2. Optional: choose a reason and whether to set the remaining quantity to 0, as for a single container.
3. Click **Archive _N_ containers**.

Every container is archived in one step: if any of them fails, none is archived. The archive appears once in the record history of the collection and of each container. When you archive every container on a plate or cryovial box, the collection is empty, so a member can delete it with **Delete collection**.

## Position and barcode rules

Micronix and static wells: letter plus two digits. `A01` is stored; `A1` is padded to `A01`. Cryovial: match the box and stay consistent inside it.

Micronix barcodes must be unique across the system. Paper uses **sheet name** and optional **sublabel**, not the tube `barcode` column. Collection barcodes are optional.

## Browse collections

Open **Browse Data → Collections**. Tabs: **All**, **Micronix Plates**, **Cryovial Boxes**, **Boxes**, **Bags**. See [Browsing collections](/docs/guides/features/browse-collections/).

Micronix plate and cryovial box pages include a grid of occupied and empty cells. The grid always shows the whole plate (A–H, 1–12) or box (A–J, 1–10). Tubes that belong to the plate or box but have no position, or a stored position that is not a cell of the grid, appear below the grid in an **Unplaced** section, labelled with the stored value. Box and bag pages list sheets. Every collection detail page (plate, cryovial box, box, bag, and sheet) shows who created and last updated it in the header. Every collection type has a **Table** view and **Export CSV**, which downloads the rows currently shown; on plates and boxes this includes unplaced tubes after the grid rows.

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
