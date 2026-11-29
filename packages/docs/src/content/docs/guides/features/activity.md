---
title: Activity and record history
description: Trace who changed, imported, moved, or deleted records in SampleDB
---

SampleDB records an Activity event whenever data changes. One import, Scan move, edit, or delete writes one event in the same transaction as the change. This helps lab staff trace mistakes and see who did what. It is not a formal, tamper-proof compliance trail.

Reads, searches, exports, and personal preferences are never recorded.

## The Activity page

Open **Activity** in the sidebar under **Overview**. Every signed-in user can open this page.

Events appear newest first. Each row shows the kind of action, a plain-language summary sentence, the person who acted, and the timestamp. Changes made through a Connected app such as Claude Code show a **via Claude Code** badge.

### Filtering events

Use the filter bar at the top of the page to narrow the list.

- **Person.** Match part of the name of the person who made the change.
- **Study.** Show events tied to one Study.
- **Kind of action.** Filter by Data, Import, Move, Delete, or Reference data. Administrators also see Security, Settings, and Connected apps.
- **Source.** Filter by Web app, Connected app (MCP), Transfer link, or System.
- **App.** Match the name of a Connected app, such as Claude Code.
- **Date from** and **Date to.** Limit results to an inclusive date range.
- **Label search.** Match part of a record label, such as a barcode, plate name, or Study short code.

Click **Clear filters** to reset every filter and return to page 1.

### Reading event details

Click the arrow button on any row to expand it. The expanded panel shows the internal action name, channel, outcome, linked target record, structured summary details, and the request ID.

For administrators, clicking the request ID opens **Error Logs** filtered to that request. Non-administrators see the request ID as plain text.

## The History panel

Record detail pages include a **History** panel showing that record's Record history newest first. You will find it on detail pages for Containers, Specimens, Subjects, Studies, micronix plates, cryovial boxes, boxes, bags, Sheets, Locations, and Control batches.

Each entry reads as a short sentence alongside the person, date, and any **via** Connected app badge. Edit entries list the old and new values for changed fields.

If a record existed before activity tracking was turned on, the History panel notes the date tracking started and says that earlier history is not recorded.

## Recent activity on the dashboard

The **Recent Activity** card on the [Dashboard](/docs/guides/getting-started/dashboard/) shows the latest grouped operational events with actor names and Connected app badges. Click **View all** to open the full Activity page.

## Asking Claude Code about activity

If your lab uses [Claude Code](/docs/guides/features/claude-code/), you can ask questions such as "who created this plate" or "what happened to tube MT-004129". Claude queries data, import, move, delete, and reference events. Security, settings, and Connected app events are never exposed through Claude Code.

## Notes for administrators

Administrators see three extra categories on the Activity page.

- **Security.** Sign-ins, grouped failed sign-ins, sign-outs, account switches, user management changes, password changes and resets, and ended sessions. Routine sign-in events are pruned automatically after 365 days by default, controlled by `ACTIVITY_AUTH_RETENTION_DAYS`.
- **Settings.** Changes to system and shared application settings. Personal preferences are never recorded.
- **Connected apps.** Approvals, denials, disconnections, revocations after a reused refresh token, and refused Transfer links.

Data, import, move, delete, reference, settings, user management, and Connected app events are kept indefinitely.

### Redacting free text

Edit events keep short previews of free-text fields such as comments, descriptions, notes, protocols, and properties. If someone accidentally enters sensitive text in one of those fields, clean up the record first and then remove the saved preview from the Activity event.

Only administrators can redact text. On the Activity page, click **Redact text** on an event that still holds free text, then confirm in the dialog. SampleDB permanently replaces the stored free-text values in that event with `[redacted]` and marks the event as redacted. Counts, labels, and timestamps stay intact. SampleDB also records an admin-only `activity.redacted` event naming the redacted event without repeating the removed text.
