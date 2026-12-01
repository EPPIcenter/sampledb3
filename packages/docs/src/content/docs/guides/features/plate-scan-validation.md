---
title: Validate a plate scan
description: Compare a scanned plate CSV to the database
---

Validate plate scan compares a scanner CSV to a micronix plate in the database. It is read-only. Open **Operations → Validate Plate Scan**.

## When to use it

Use validate plate scan when you want to:

- Check that a scanned plate CSV matches the plate record in the database.
- Find wells that are missing from the scan (expected in DB but not scanned or scanned empty). Archived containers are excluded from expected wells and are never flagged as missing.
- Find wells that appear in the scan but are not in the database (extra in scan).
- Spot archived tubes that physically appear in the scan (**Archived in scan**).
- Find tubes that belong to the plate but have no grid position recorded (unplaced).
- Spot barcode mismatches (same position, different barcode in scan vs DB).
- See which wells are exhausted (remaining quantity zero) or have tags.

Validation is read-only: it does not change any data.

## Upload and configure

1. **Scanner configuration**  
   Choose the scanner configuration that matches your CSV format (column names for barcode and position, row/column vs single position column, how many header rows to skip, and optionally whether the **destination plate** is inferred from the **file name** or a **CSV column** that repeats the plate name). The same configurations are used for container move and qPCR plate upload. Manage them in **Application Settings → Data Management → Scanner Configurations**.

2. **CSV file**  
   Upload the scanned plate CSV. The file should have a barcode column and a position column (or separate row and column columns), as defined by the selected scanner configuration.

3. **Plate**  
   Choose how to identify the plate:
   - **I know the plate**: Select the micronix plate in the database to compare against. The system suggests plates from the file name (after stripping common date/time suffixes) or from a configured CSV column—the same rules as micronix container move. You can confirm a suggestion or pick another from the list.
   - **Infer plate from scan**: Use this when you do not know the plate name. The system infers the plate from the barcodes in the scan: all scanned tubes must exist in the database, not be archived, and belong to the same plate. When inference succeeds, the result shows the inferred plate name and the same comparison (match/mismatch/missing/extra) as when you select a plate. When the system **cannot** infer a single plate—for example the scan has no barcodes (you get an error message), or it has archived barcodes, unknown barcodes (not in the database), or tubes from more than one plate—you see a **detailed inference report** instead of a single error. The report lists archived barcodes (if any), unknown barcodes (if any), and a per-plate breakdown: for each plate that appears in the scan, how many tubes are from that plate and how many of those are in their expected position on that plate. You can download this report as CSV.

4. **Validate**  
   Click **Validate scan**. The app sends the CSV (and plate ID if you selected one) to the server and displays the comparison result.

## Reading the result

The result shows:

- **Summary counts**: **Matched**, **Mismatch** (same position, different barcode), **Missing in scan** (in DB but not in scan or scanned empty), **Extra in scan** (in scan but not in DB), **Unplaced in plate** (a scanned tube that belongs to this plate but has no grid position recorded), and **Archived in scan** (scanned barcodes belonging to archived containers). Archived containers are excluded from the plate's expected wells, so they never count as **Missing in scan**. Unplaced tubes count as expected: one found in the scan is not an extra, and one missing from the scan counts as missing. If any wells are exhausted or have tags, those counts are shown as well.
- **Overall status**: Indicates whether the scan matches the database or there are discrepancies (any mismatch, missing in scan, extra in scan, or archived in scan).
- **Well grid**: Each row is a well (position). Columns show:
  - **Position** (e.g. A01)
  - **Scanned** barcode from the CSV (or — if empty)
  - **Expected** barcode from the database (or — for static wells)
  - **Scanned barcode from**: For mismatch or extra-in-scan, where that scanned barcode is registered in the database (plate name and position). For **Archived in scan**, shows the container's last known collection and position (`Last: <collection>, <position>`) when recorded. Shows — when the barcode is not in the database.
  - **Status**: **Match** (green), **Mismatch** (red), **Missing in scan** (amber), **Extra in scan** (blue), **Unplaced in plate** (grey), **Archived in scan** (red).
  - **Notes**: For **Archived in scan**, shows when the container was archived, its archive reason (if any), and a **View container** link so you can inspect it or use [Return to storage](/docs/guides/workflows/containers/#return-an-archived-container-to-storage). Also shows badges for **Exhausted** and any tag names on the container.
- **Unplaced tubes**: When the plate has tubes with no grid position, or a stored position that is not a plate cell, a second table lists each one with its stored position and where the scan found it (or **Not in scan**).
- **Download report**: Downloads the validation result as CSV, including `Archived in scan` in the summary, four archive columns on the well rows (`Archived at`, `Archive reason`, `Archived from (collection)`, `Archived from (position)`), and the unplaced tubes list.

Use the table to track down specific wells that don't match, are missing, or contain archived tubes so you can correct the physical plate or the database as needed.

## When inference cannot determine a single plate

If you use **Infer plate from scan** and the scan contains archived barcodes, unknown barcodes (not in the database), and/or tubes from more than one plate, the app shows an **Inference report** instead of a validation result. The report includes:

- **Archived barcodes (no longer in tracked storage)**: A callout showing the count and list of scanned barcodes that belong to archived containers. Archived containers have no current plate and cannot be used to infer a plate; verify whether the tubes were archived by mistake or use **Return to storage**.
- **Unknown barcodes (not in database)**: Count and list of barcodes in the scan that are not in the database. Use this to add missing tubes or correct typos.
- **Plate breakdown**: A table with one row per plate that appears in the scan. For each plate you see how many tubes from that plate are on the scan and how many of those are in their expected well position (i.e. scanned at the position where that tube is registered on that plate). This helps you see whether the scan might be a mix of plates or tubes in the wrong wells.

Click **Download report** to download the inference report as CSV, including the archived barcodes, unknown barcodes, and plate breakdown sections.

## Filename matching

Plate suggestion from the filename works best when the filename starts with or contains the plate name. The system:

- Removes the `.csv` extension.
- Strips common date/time suffixes (e.g. `_2024-01-15`, `_20240115`, `_143000`).
- Uses the remaining stem to find plates by exact name (case-insensitive), or by "contains" (plate name contains stem, or stem contains plate name).

A **unique exact** match on the stem is auto-selected even if longer plate names also contain the stem. If there is no unique exact match but exactly one partial match exists, that plate is auto-selected. If several plates match, you choose from the list. If none match, you can still pick any plate manually.

## Related workflows

- **Container move (micronix)** uses the same CSV format and scanner configurations to move tubes to a destination plate. If the destination plate does not exist, the move wizard creates it before resolving tubes — you can choose any new plate name in the destination picker, not only the name inferred from the file. Container move does not perform read-only validation like this page.
- **qPCR experiments** use a similar plate CSV upload for plate layout; validate plate scan is independent and does not create or change experiments.
