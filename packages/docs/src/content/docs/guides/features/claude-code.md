---
title: Use SampleDB from Claude Code
description: Connect Claude Code to SampleDB to ask questions, export files, model storage, and run bulk imports
---

You can connect Claude Code directly to your SampleDB instance to ask questions about your inventory, export matching containers to files on your computer, model storage and create missing locations, and validate and run bulk imports. Nothing extra is installed on your computer, and you never handle passwords or keys in your terminal. Everything runs against your SampleDB instance using your own SampleDB account and role.

Before you begin, check these prerequisites:

- Your SampleDB administrator must turn on **Connected Apps** in **Application Settings → Security Settings → Connected Apps**.
- Claude Code must be installed on your computer.
- Your computer must be able to reach your SampleDB website in a browser, including any required lab network or VPN connection.

## What data reaches your AI provider

SampleDB does not run an AI model itself. Every answer SampleDB returns to Claude Code goes to the AI model provider configured in Claude Code.

That data includes:

- Lookup results for studies, subjects, specimens, containers, collections, locations, and reference data
- Container preview rows and search matches
- Validation error rows, offending cell values, and validation summaries, including names of subjects that an import will create
- Any exported file or spreadsheet that you ask Claude to read or analyze on your computer

Subject names and collection dates are among the fields returned in those results. Large export and import files move directly between your computer and SampleDB through short-lived transfer links so bulk rows do not travel inside tool replies, though Claude reads a local file whenever you ask it to reshape a spreadsheet or analyze a download.

The **Connected Apps** setting in **Application Settings → Security Settings** is your instance's control over whether this access is permitted. It is turned off by default on fresh and upgraded installs. Turning it off immediately blocks the MCP endpoint, browser sign-in, and transfer links for every user on the instance.

Access through Claude Code uses your SampleDB role, capped at Member:

- **Viewer accounts.** Viewers can ask questions, search, count, preview, and run exports. Import and location-creation tools are hidden.
- **Member and Administrator accounts.** Members and administrators can read, export, validate and run bulk imports, and create locations. Even for an administrator, a connected app cannot manage users, change application settings, edit reference data, or delete records.

## Connect Claude Code

You register your SampleDB instance once per computer. The setup command adds SampleDB for every folder on your computer, so you do not repeat setup for each project.

1. In SampleDB, open **Settings → My Profile** and scroll to the **Connected apps** section. If the section says connected apps are turned off, ask your administrator to turn on **Connected Apps** in **Application Settings**.
2. Under **Connect Claude Code**, click **Copy**. SampleDB fills in your instance's web address and names the connection after that address, so connecting to two SampleDB instances does not overwrite either one.
3. Open a terminal window on your computer, outside a Claude Code session, paste the command, and press Enter.

The copied command follows this format:

```bash
claude mcp add --transport http --scope user sampledb-example-org https://sampledb.example.org/api/mcp
```

Claude Code prints a confirmation line when the server is saved. Because the tools live on your SampleDB instance, they stay aligned with your instance's version without updates on your computer.

## Sign in through your browser

After adding the server, sign in once through your browser so SampleDB can link Claude Code to your account.

1. In your terminal, start Claude Code by running `claude`. When a server needs sign-in, Claude Code displays a startup notice.
2. At the Claude Code prompt, type `/mcp` and press Enter to open the server list. Your SampleDB server appears as needing authentication.
3. Select your SampleDB server, press Enter, and select **Authenticate**. Your browser opens SampleDB.
4. If you are not signed in to SampleDB in that browser, sign in with your usual SampleDB email or username and password. SampleDB returns you to the approval page.
5. Review the details on the approval page. It names the application asking for access, shows the local address on your computer that it returns to, displays your signed-in SampleDB account, and lists what the app can do under your role.
6. Click **Allow** to connect, or click **Deny** if you did not start the sign-in request.
7. Return to your terminal. In `/mcp`, your SampleDB server shows as connected and displays the count of available tools.

After you sign in, Claude Code renews the connection automatically so you do not need to sign in again each day. A connection that goes unused for 90 days expires. When that happens, open `/mcp`, select your SampleDB server, and choose **Re-authenticate**.

If your browser does not open automatically, copy the sign-in link Claude Code prints and open it in your browser. You can also start browser sign-in from a terminal outside a Claude Code session by running `claude mcp login SERVER_NAME`, replacing `SERVER_NAME` with the server name from your setup command.

## Ask questions about your inventory

With SampleDB connected, ask questions in plain English. You do not need to memorize tool names or numeric IDs. SampleDB tools take the names you see in the web app, such as study short codes, specimen type names, tag names, and location paths.

You can ask questions like these:

- "Which SampleDB account and instance am I connected to, and can I run imports?"
- "How many dried blood spot containers do we have for study NAM15?"
- "Where is plate P0123 stored, and how full is it?"
- "Show me the first 10 plasma containers collected in 2024 for study TCC08."
- "Which collections sit under Freezer 1 → Shelf A?"
- "Who created plate P0123 or study NAM15?"
- "Search SampleDB for barcode MTX-10042."

Study and collection lookups return creator and updater names when recorded. You can also request the optional `created_by` and `updated_by` columns in container previews and exports. Older records have no recorded creator, and Claude reports them as not recorded.

If you mistype a study short code, specimen type, tag, or location path, SampleDB returns the closest matches so Claude can ask which one you meant rather than reporting zero results.

## What the transfer prompt looks like

Large files move directly between your computer and SampleDB through short-lived transfer links. Download links for exports stay valid for 10 minutes, and upload links for filter files and import spreadsheets stay valid for 30 minutes. Each link works only for that one file and only for your account and connection.

To download an exported file to your computer or upload a local CSV file to SampleDB, Claude Code runs a `curl` shell command on your computer. In Claude Code's default permission mode, that shell command pauses and opens a **Bash command** approval prompt.

The prompt shows these parts:

- It opens with a **Bash command** heading and a short description of the download or upload.
- It displays the exact `curl` command targeting an `/api/transfers/` address on your SampleDB instance. For an export download, the command looks like this:

  ```bash
  curl -fsSL "https://sampledb.example.org/api/transfers/xfer_abc123/..." -o "containers_20261128.csv"
  ```

  For an upload, the command sends your local file with `-X PUT --data-binary` to an `/api/transfers/` address on your SampleDB instance.
- It prints `This command requires approval`, asks `Do you want to proceed?`, and offers choices including **Yes** and **No**.

This prompt is expected. Check that the web address starts with your SampleDB instance's address followed by `/api/transfers/` and that the local filename matches the file you expect, then select **Yes**. Approve the command once with **Yes** rather than saving a permanent rule for one transfer URL, because every transfer uses a different short-lived link.

## Export containers and audit snapshots

You can run the same container exports from Claude Code that SampleDB provides in the web app, plus location filtering and flat CSV audit snapshots for specimens and inventory.

Container exports support three selection modes:

- **One study.** Exports containers from a single study with optional filters.
- **A list of subjects.** Exports containers across one or more studies, with optional per-subject collection dates or date ranges, a date tolerance in days, and optional filters.
- **A list of micronix tube barcodes.** Exports those exact tubes, with no extra filters.

With a study or subject selection, you can filter by specimen type, collection date range, container type, tags where matching containers carry every listed tag, specimen or container created date range, and storage location including everything inside a freezer, room, or shelf. You can choose CSV, XLSX, or JSON format, and pick one of your saved export configurations by name, give an explicit column list, or rely on your default export configuration.

Study and subject exports, counts, and previews include only on-site containers unless you ask for off-site or archived ones. Off-site containers sit in a collection stored under an external location, such as a plate shipped to a collaborator. Archived containers have left storage. For example, ask "include off-site containers," "count only off-site containers," or "include archived containers." A barcode export always includes off-site and archived tubes, and its Export summary reports how many archived tubes it found. The `custody_status` column reads `On-site`, `Off-site`, or `Archived`. Archived rows show the status `Archived`. Search results mark archived containers and include when and why each was archived and where it was last stored.

To run an export from Claude Code:

1. Open Claude Code in the folder where you want the exported file saved.
2. Describe the export you need. For example, ask: "Using the subjects in `cohort.csv`, export all plasma containers from 2024 stored under Freezer 1 as XLSX, using my Standard Export configuration."
3. If your subject or barcode list has up to 500 entries and you paste it in chat, Claude sends it directly. For longer lists or a local CSV filter file, Claude requests a 30-minute upload link and shows a **Bash command** prompt to upload the file. Approve the prompt.
4. Claude runs the export and shows the **Export summary**, including total matching containers, any subjects or barcodes not found, and any subjects that had no matching containers.
5. Claude asks to download the file from its 10-minute transfer link. Approve the **Bash command** prompt to save the file in your folder.

CSV downloads from Claude Code use the same UTF-8 BOM, CRLF line endings, and formula neutralization as web downloads. Choose XLSX when you plan to open the file in Excel and want leading zeros and long barcodes preserved as text.

You can also ask Claude for a **Specimen export**, optionally filtered by study short code or source type, or an **Inventory export** of specimen counts by source type. Both save a CSV file through a 10-minute download link.

For more information about web exports and export filter CSV columns, see [Multi-study export](/docs/guides/bulk-operations/export/) and [Micronix barcode export](/docs/guides/advanced/barcode-export/).

## Model your storage

When you ask Claude how to organize samples before an import, Claude reads SampleDB's live template columns and storage rules from the `describe_import_format` tool. SampleDB models physical storage in one four-level chain:

```text
Specimen → Container → Collection → Location
```

Follow these storage rules when preparing an import:

- **Container placement by type.** A micronix tube or static well sits in a micronix plate at a grid position from `A01` to `H12`, named by `plate_name` or `collection_barcode`. A cryovial tube sits in a cryovial box at a grid position from `A01` to `J10`, named by `box_name` or `collection_barcode`. A paper container sits on a sheet named by `sheet_name` inside one box named by `box_name` or one bag named by `bag_name`. Choosing `none` registers specimens without containers.
- **Every paper container needs a sheet.** Each paper row must include a `sheet_name`. You cannot place a paper directly in a box or bag without a sheet. A sheet belongs to one box or one bag, never both. Multiple papers can share one sheet and can carry an optional `sublabel` that is unique within that sheet. Never use `barcode` or `position` for paper containers. If your lab does not track separate sheets inside a bag of papers, agree on a sheet-naming convention with Claude before building the CSV, such as one sheet per bag named `Sheet-1`.
- **Boxes and bags sit at a location and cannot hold each other.** Boxes, bags, micronix plates, and cryovial boxes are stored directly at a location that has collection storage turned on. A box cannot contain bags, and a bag cannot contain boxes.
- **Model a box of bags as a location containing bag collections.** When you keep bags of dried blood spot papers inside a physical box on a bench or shelf, model the physical box itself as a **Location** that can hold collections, and model each bag inside it as a `bag` collection stored at that location.
- **Top-level collection names are unique per collection type across the entire instance.** Names for micronix plates, cryovial boxes, boxes, and bags are not scoped to a location. Two bags in different locations cannot share the same name. Prefix each bag with its box name, such as `BoxA-Bag-1` and `BoxB-Bag-1` instead of `Bag-1`.
- **Sheet names are scoped to their parent box or bag.** Different boxes or bags can each contain a `Sheet-1`. Rows that name the same `sheet_name` inside the same box or bag place those papers on the same sheet.
- **Barcodes, grid positions, and subjects follow instance rules.** Tube barcodes for micronix and cryovial tubes are unique across all tube types in the instance, ignoring letter case and spaces. Each grid position holds at most one container. Subject names are unique within a study ignoring letter case, and repeating the same subject, specimen type, and collection date adds container aliquots to that same specimen instead of creating a second specimen.

### Create a missing location

If the shelf, bench, or physical box where your collections belong is not in SampleDB, ask Claude to create it, or approve when Claude offers to create it during an import.

Claude creates missing levels along a full path from the root in one step, such as `Lab 201 → Bench 2 → Box A`, leaving levels already in SampleDB untouched and turning on collection storage on the final level when needed. If the top-level root location is new, SampleDB requires one of your instance's storage types, such as Freezer, Room, or Bench.

Claude Code always asks your approval before calling the `create_location` tool and displays the full path it will create. If a newly created location has a typo, any member can delete it in SampleDB under **Browse Data → Locations** while it has no child locations and holds no collections. For more information about managing locations in the web app, see [Locations](/docs/guides/workflows/locations/).

## Import a spreadsheet

SampleDB imports CSV files that match the bulk import template format. You can hand Claude either a filled-in template CSV or a spreadsheet in another shape, such as a field-site export with renamed columns or mixed date formats. One file can span several studies when each row carries its own `study_short_code`, and every row in one import uses one container type.

To import a file through Claude Code:

1. Open Claude Code in the folder containing your file and tell Claude what to import. Name the file, the container type, and the study short code if the file has no `study_short_code` column. For example: "Import `field_dbs.csv` into study NAM15 as paper containers."
2. Review any proposed cleanup before upload.
   - If your file matches the bulk import template, Claude leaves it unchanged.
   - If your file needs reshaping into the template, Claude checks SampleDB's format, studies, specimen types, and locations, then lists every proposed change grouped by kind with counts and examples. Claude hands back rows it cannot resolve and, only after you agree, saves a reshaped copy next to your original file named after it (for example `freezer-run-nov.template.csv`) and tells you where it is. You can open that CSV in Excel to inspect or edit rows yourself, and you can also upload it through the SampleDB web app as a fallback.
3. Choose atomicity if needed. By default, imports use `full_file` mode so every row succeeds together or nothing is written. You can ask for `per_subject` mode instead so one failing subject does not block the rest of the file.
4. Approve the **Bash command** prompt when Claude uploads the CSV to a 30-minute transfer link.
5. Review SampleDB's validation results. Validation runs without writing any operational records.
   - If SampleDB finds problems, Claude reports them grouped by kind with counts, spreadsheet row numbers where row 1 is the header, column names, offending values, and suggested corrections where SampleDB has one. Agree on fixes, let Claude update the local CSV, approve re-uploading to the same link, and validate again.
   - If the CSV names plates, boxes, or bags that are not in SampleDB, validation lists them. Tell Claude which storage location each new collection belongs in. If a location is missing, approve the `create_location` tool prompt first, then validate again.
6. Check the validation summary before approving the write. Claude displays the names of any new subjects the import will create, counts of subjects created and updated, specimens created and reused, containers created, and each new collection with its assigned location path. In `per_subject` mode, Claude also lists any subjects that would be skipped and why so you can decide whether to fix those rows first or proceed with the passing subjects. Review the new subject names closely to catch typos before they become duplicate subjects.
7. Approve the `import` tool permission prompt in Claude Code. SampleDB writes the records under your user account, deletes the uploaded file from its staging directory, and returns the final import summary. For a `per_subject` import, the summary also lists any failed subjects with their row numbers and reasons so you can fix and rerun only those rows.

If you upload an import file and stop without importing it, SampleDB deletes the staged file automatically after the 30-minute upload link expires, within 35 minutes on its background cleanup schedule.

For more information about template columns, date formats, and web imports, see [Bulk import](/docs/guides/bulk-operations/import/).

## Import safeguards

Four layers protect your database during an import from Claude Code:

- **Server-side validation lock.** SampleDB records a fingerprint of the exact uploaded CSV and assigned collection locations that passed validation under your account. The `import` tool refuses to run if the file has not passed validation, if the file was re-uploaded or modified after validation, or if the collection locations changed since validation.
- **Forced approval prompts on every write.** The `import` and `create_location` tools require your confirmation in Claude Code on every call. Even if you allowed other SampleDB tools or switched Claude Code to auto or accept-edits mode, Claude Code pauses and asks you to approve each `import` and `create_location` call and offers no option to skip future prompts.
- **No silent edits or guessed locations.** SampleDB never rewrites cell values on the server. Server instructions require Claude to list every proposed spreadsheet change and get your agreement before editing a file, ask you where every missing collection goes rather than guessing a location, and show you the full validation summary before importing.
- **Role enforcement and creator provenance.** Every created record carries your SampleDB user as creator. Access is checked against your current role on each request and capped at Member, so demoting an account to Viewer stops imports on the next call.

## Disconnect Claude Code

You can end Claude Code's access to SampleDB at any time from your Profile page.

1. In SampleDB, open **Settings → My Profile** and scroll to **Connected apps**.
2. Under **Your connected apps**, find the entry you want to revoke. Each entry shows when it was connected and when it was last used.
3. Click **Disconnect** beside the app, then click **Disconnect** in the confirmation dialog.

Access ends immediately on SampleDB.

Access also ends in these situations:

- **Administrator revocation.** An administrator can open **Admin → User Management**, click the **View sessions and connected apps** icon for a user, and click **Disconnect** beside any entry under **Connected apps**.
- **Password change or account removal.** Changing your password in **My Profile**, an administrator resetting your password, or an administrator deleting your account immediately disconnects all of your connected apps. Signing out of a single browser session leaves connected apps active.
- **Instance setting turned off.** If an administrator turns off **Enable Connected Apps** in **Application Settings**, all connected apps stop working immediately. Stored connections remain listed for administrators and resume only if the setting is turned back on and they have not been disconnected or expired.

Optional: To remove the SampleDB server from Claude Code's local configuration on your computer as well, run this command in your terminal, replacing `SERVER_NAME` with the server name from your setup command:

```bash
claude mcp remove SERVER_NAME --scope user
```

Removing a server in Claude Code deletes its local sign-in data without revoking the connection on SampleDB, so always disconnect in **My Profile** when you want to revoke access on the server.
