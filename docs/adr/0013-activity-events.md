# Activity events

---
status: accepted
---

Lab staff could not trace who did what in SampleDB. **Record authorship** (#164) records who created and last updated a row, but it does not capture bulk imports, **Scan moves**, field diffs, **Destructive actions**, sign-ins, settings changes, or whether a change came through a **Connected app**. The dashboard's Recent Activity card only listed recently touched rows without names, imports, moves, or deletes.

SampleDB records an **Activity event** (see [CONTEXT.md](../../CONTEXT.md) and issue #166) for every data, security, settings, and **Connected app** change. The goal is answering who did what day to day and tracing mistakes. It is not a formal, tamper-proof audit trail.

## One event per action, with link rows

Migration 016 adds two tables, `activity_events` and `activity_event_targets` ([ADR 0003](./0003-sqlite-schema-evolution.md)), and writes the `activity_tracking_started_at` setting once when the migration runs. The History panel uses `activity_tracking_started_at` to note when earlier history was not recorded.

`activity_events` stores one row per logical action with a typed relational envelope and a compact JSON `summary`.

- `id` and `occurred_at` (UTC, stored the way `utcNow()` stores timestamps).
- `category` from the closed set `data`, `import`, `move`, `delete`, `reference`, `security`, `settings`, and `connected_app`.
- `action` from a closed dot-namespaced set, such as `import.bulk_combined`, `scan_move.executed`, `paper.moved`, `container.updated`, `collection.deleted_with_contents`, and `auth.login_failed`. Interactive Paper moves between Sheets use `paper.moved` rather than `scan_move.executed` (which covers Micronix plates and Cryovial boxes).
- `outcome` from `succeeded`, `partial`, `failed`, and `denied`.
- `actor_type` (`user`, `system`, `anonymous`), `actor_user_id`, `actor_name` (snapshot at event time), and `actor_role` (effective role at event time, member-capped for MCP).
- `channel` from `web`, `mcp`, `transfer`, and `system`.
- `connected_app_id` and `connected_app_name` (snapshots). There is intentionally no foreign key on `connected_app_id`, so existing **Connected app** pruning can delete expired rows without breaking or clearing history.
- `target_type`, `target_id` (stored as `TEXT` for both integer and string identifiers), and `target_label` (a snapshot so deleted records stay readable).
- `request_id` for correlation with stdout observability logs and `error_logs` ([ADR 0004](./0004-structured-logging-and-error-persistence.md)).
- `summary` as JSON validated against a per-action Zod schema and capped at 4 KB.
- `redacted_at` and `redacted_by`, left null unless an admin redacts the event's free text.
- `count`, defaulting to 1 and incremented for grouped failed sign-ins.

`activity_event_targets` links an event to every record it touched (including its primary target) so per-record **Record history** and target-filtered Activity queries run through the targets primary key index without scanning `activity_events`.

- Columns are `event_id` (with `ON DELETE CASCADE`), `entity_type`, `entity_id`, and `relation` (`created`, `updated`, `moved`, `deleted`, `source_collection`, `target_collection`, `study`, and similar roles).
- The primary key is `(entity_type, entity_id, event_id, relation)`. Target-filtered queries drive from a distinct subquery/union over `activity_event_targets` joined to `activity_events` by primary key, with no unindexed `OR` fallback on `activity_events.target_type`/`target_id`. A secondary index on `(event_id)` keeps cascade deletes off full table scans.

One bulk import, **Scan move**, or cascade delete writes one `activity_events` row plus chunked link rows in `activity_event_targets`. Lists inside `summary` (`collectionsCreated`, `sourceCollections`, `targetCollections`, `collections`, `studyShortCodes`, `collectionNames`, setting configuration names) are capped by item count and UTF-8 byte budget with exact totals and `*Truncated` flags so real summaries stay under the 4 KB limit. Large delete cascades link at most 500 descendants, always store exact deleted counts in `summary`, and set `targetsTruncated`. At current lab scale, both tables are expected to grow by about 12 to 16 MB per year.

Edits store old and new values for each changed field. Free-text fields (`comment`, `description`, `notes`, `protocol`, and free-text JSON `properties` on **Derivation**, **Control batch**, and reagent edits) are cut to about 200 characters each. Failed sign-ins are grouped into one event per attempted account per minute with `count` incremented as attempts arrive. Attempts on accounts that do not exist share one unknown-account event per minute, and the HTTP response stays unchanged so it never reveals whether an account exists. IP addresses and user agents are not stored on events.

Page loads, searches, statistics, MCP reads, exports, and personal preferences (theme, personal table views, personal **Export configurations**) are never recorded.

## Transactional write path

Every event for a data change is written inside the caller's `withWriteTransaction` through two primitives in `packages/api/src/lib/activity/`.

- `recordActivity(tx, spec)` validates `summary`, checks the 4 KB cap, and writes `activity_events` and chunked `activity_event_targets` rows on the same `tx` handle.
- `withActivityScope(tx, init, fn)` groups nested domain helper calls into one event. For example, a bulk import calls `registerSpecimens` many times inside a scope. Inner calls contribute their targets to the outer scope instead of writing duplicate events, and the scope writes one event with deduplicated links when `fn` finishes.

Writing inside `withWriteTransaction` guarantees atomicity. If a write fails and rolls back, its event rolls back too. Validation routes run inside `withRolledBackTransaction` ([ADR 0010](./0010-specimen-registration.md)), so their events disappear automatically without dry-run flags.

Recording lives in the shared write modules (**Specimen registration**, bulk combined import, container move, **Collection** move, **Sheet** move, **Location** creation, **Collection** create/lifecycle/delete cascade, `crud-routes`, **Derivations**, controls, **Subject** merge, OAuth service, **Connected apps**, transfers, auth, and settings). Thin route-level writes call `recordActivity` directly.

Five synchronous `database.transaction` writes (`lib/container-move.ts`, `lib/collection-move.ts`, `lib/controls/batch-delete.ts`, `lib/subjects/merge.ts`, and the **Subjects** insert in `routes/subjects.ts`) move to `withWriteTransaction` first so they share the transaction lock and can record events.

Two write paths behave slightly differently.

- `per_subject` bulk imports commit each **Subject** in its own transaction, accumulate committed targets across the loop, and write one event after the loop with outcome `partial` when some **Subjects** fail. If the server crashes mid-loop, already committed **Subjects** keep their `created_by` but have no import event. That gap is accepted for now.
- Failed sign-ins write their event in a small standalone write before returning 401.

Writes outside a user request (setup, pruning, demo seed) record `actor_type = 'system'` and `channel = 'system'`. Operator **Data fixes** stay in `data_fix_log` and are not recorded as Activity events.

## Actor context with AsyncLocalStorage

Following the `AsyncLocalStorage` pattern already used in `packages/api/src/db/write-transaction.ts`, actor metadata is captured once per request instead of threading extra arguments through every domain helper.

The context holds `actorType`, `userId`, `actorName`, effective `actorRole`, `channel`, `connectedAppId`, `connectedAppName`, `requestId`, and a flag tracking whether `recordActivity` ran. It is bound at four entry boundaries.

1. Request context middleware initializes an anonymous `web` context with `requestId`. Authenticated requests also include `userId` on the per-request stdout observability line.
2. Auth middleware upgrades the context with the signed-in user's id, name, and role.
3. `routes/mcp.ts` wraps each tool call with `channel = 'mcp'`, the user's effective **Member**-capped role, and the **Connected app** id and name.
4. `routes/transfers.ts` wraps authenticated transfer handlers with `channel = 'transfer'`, the user, and the **Connected app**.

## Test guard and named exceptions

To prevent new write paths from silently skipping Activity recording, two guards run when `NODE_ENV === 'test'`.

- An HTTP write-route guard fails any successful (2xx) `POST`, `PUT`, `PATCH`, or `DELETE` request that recorded no event, unless the route appears on a named exception list. Every exception must state its reason, covering routes that do not change data (validate, resolve, preflight, check, suggest), personal preference writes, `POST /api/error-logs`, `POST /api/mcp` (guarded per tool instead), and transfer uploads (which only stage a file).
- An MCP write-tool guard fails any successful tool call marked `access = 'write'` that recorded no event. Staging-only tools (`start_import`, `validate_import`, `upload_filter_file`) are named exceptions.

During incremental rollout across tickets, a shrinking deferred route list kept the build green while each slice landed. That temporary list has been removed (#174), so every write route and MCP write tool is enforced by the test-mode guards unless listed on a named exception list.

## Role scoping and keeping security events away from MCP

Everyone (**Viewer**, **Member**, and **Admin**) can read `data`, `import`, `move`, `delete`, and `reference` events on the Activity page, in per-record History panels (`GET /api/activity/records/:type/:id`), in the dashboard Recent Activity card (`GET /api/activity/recent`), and through `GET /api/activity`. Non-admins see actors by name (`actor_name`), never by email.

Only **Admins** can read `security`, `settings`, and `connected_app` events, and only **Admins** see those category filters on the Activity page.

MCP `list_activity` is a read-only tool that returns only `data`, `import`, `move`, `delete`, and `reference` events. Security, settings, and **Connected app** events never cross `/api/mcp`, matching the **Member** cap in [ADR 0012](./0012-mcp-endpoint-and-connected-apps.md).

## Retention

Data, import, move, delete, reference, settings, user-admin, and **Connected app** events are kept forever. Lab questions about who imported or moved a plate often come up years later, and expected growth stays modest.

Routine sign-in events (`auth.login_succeeded`, `auth.login_failed`, `auth.logout`, and `auth.user_switched`) are deleted after 365 days by default. Operators can override the window with `ACTIVITY_AUTH_RETENTION_DAYS`. Pruning runs on the same startup and periodic interval as existing OAuth and transfer cleanup, and `ON DELETE CASCADE` removes matching `activity_event_targets` rows.

## Redaction

Because edit events keep truncated free-text values, an **Admin** must be able to remove accidental sensitive text from an event after cleaning up the underlying record.

Redaction is **Admin**-only and driven by the action registry: every action in `ACTIVITY_ACTION_REGISTRY` declares its `freeTextFields` dot-paths (empty when an action carries no free text, or nested paths such as `changes.comment` and `changes.properties`), so new actions cannot miss redaction. Redacting an event walks the action's declared paths, replaces stored free-text values with `"[redacted]"`, sets `redacted_at` and `redacted_by` on the row, and returns a resolved `redactedByUser` attribution on the wire. It also records an admin-only `activity.redacted` event naming the redacted event, never the removed text. Only redaction and incrementing `count` on a grouped failed sign-in ever modify an existing event.

## Privacy and the label rule

Events never store **Subject** name lists, barcode lists, uploaded file contents, filter bodies, passwords, password hashes, session cookies, OAuth authorization codes or tokens, or **Transfer link** URLs.

The label rule draws the line for single-record identifiers. An event may carry one record's own name or barcode as its `target_label`, or inside a single-record edit's `summary`. A list of **Subject** names or barcodes is never stored, at any length.

`recordActivity` validates every `summary` against a strict per-action Zod schema. In tests, a serialized `summary` over 4 KB throws an error. In production, it is cut short and logged as a warning.

## Considered options

- **One event row per bulk action with no target join table.** Rejected. It cannot serve per-record **Record history** without scanning unbounded JSON arrays.
- **One full event row per affected record.** Rejected. A 500-tube import would flood the Activity page, lose bulk grouping, and multiply database size several times over.
- **Generic untyped JSON column for the whole event.** Rejected. Filtering by actor, category, action, channel, **Connected app**, or date would require JSON scans, and untyped payloads make it easy for secrets or large arrays to slip in.
- **Separate normalized tables per action kind.** Rejected. Reading a unified Activity feed or per-record history would require unioning many tables, and every new action would require a schema migration.
- **SQLite triggers for recording.** Rejected. Triggers only see single-row mutations, cannot group semantic operations like a **Scan move** or bulk import, cannot read channel, **Connected app**, or `requestId` without fragile connection state, cannot capture failed sign-ins, and add DDL complexity under [ADR 0003](./0003-sqlite-schema-evolution.md).
- **HTTP route middleware only.** Rejected. Middleware runs outside `withWriteTransaction`, can drift when writes fail, misses domain counts like created versus reused **Specimens**, and misses MCP tool semantics.
- **Keep every event forever.** Rejected. Routine sign-ins and failed sign-in bursts would accumulate without bound.
- **Uniform short TTL like `error_logs`.** Rejected. Deleting data events after 90 days would erase answers about older imports and moves.
- **Record reads and server-side exports.** Rejected. Recording routine reads would create heavy SQLite write load, and exports remain out of scope while stdout request logs continue to record requests.

## Consequences

- Amends [ADR 0004](./0004-structured-logging-and-error-persistence.md). Security and **Connected app** events move from `error_logs` warnings to **Activity events**, and stdout request lines add `userId`.
- Amends [ADR 0012](./0012-mcp-endpoint-and-connected-apps.md). **Connected app** lifecycle and security events are recorded as **Activity events**, and MCP writes attribute their channel and app snapshot.
- Adds **Activity event** and **Record history** to [CONTEXT.md](../../CONTEXT.md), and adds Activity recording and privacy rules to `CODING_STANDARDS.md`.
- Migration 016 adds `activity_events`, `activity_event_targets`, and `activity_tracking_started_at`, and refreshes `packages/api/initial_schema.sql`.
- Test-mode guards enforce coverage across HTTP write routes and MCP write tools, backed by dedicated atomicity, privacy, redaction, role-scoping, and retention tests.

## Related ADRs

- [ADR 0003](./0003-sqlite-schema-evolution.md) governs migration 016 and `initial_schema.sql`.
- [ADR 0004](./0004-structured-logging-and-error-persistence.md) defines stdout observability logs and `error_logs`, amended here for security events and `userId`.
- [ADR 0007](./0007-specimen-source-resolution.md) defines resolved **Record authorship** on wire responses, which complements **Record history**.
- [ADR 0008](./0008-scan-move-workflow-core.md) defines **Scan move**, recorded as one grouped event.
- [ADR 0010](./0010-specimen-registration.md) defines `registerSpecimens` and `withRolledBackTransaction`, which integrate with `withActivityScope`.
- [ADR 0012](./0012-mcp-endpoint-and-connected-apps.md) defines the **MCP endpoint**, **Connected apps**, and **Transfer links**, amended here for **Activity events**.
