# MCP staged change plans and read-only curated SQL views

---
status: accepted
---

The **MCP endpoint** ([ADR 0012](./0012-mcp-endpoint-and-connected-apps.md)) originally supported bulk CSV imports (`start_import` → `validate_import` → `import`), creating Locations (`create_location`), and targeted read/export tools. Day-to-day lab reconciliation (such as comparing a plate-scanner CSV against SampleDB, archiving missing tubes, moving misplaced tubes, and creating a new **Control batch**) exposed two gaps:

1. No safe write path existed for archiving, moving, updating existing **Containers**, or creating an empty **Control batch** without exposing unconstrained mutation tools.
2. Ad-hoc analytical and cross-entity questions that do not fit a single export selection had no read-only query escape hatch.

We close both gaps with two mechanisms backed by migration 020 (schema version 20):

## Staged change plans (`propose_changes` → `apply_changes`)

- All non-import operational edits through MCP go through a two-step **Change plan** flow matching the `validate_import` → `import` trust model ([ADR 0012](./0012-mcp-endpoint-and-connected-apps.md)):
  - `propose_changes(operations[])` validates typed operations (`archive_containers`, `move_containers`, `update_containers`, `create_control_batch`) without mutating operational data, checks cross-operation conflicts and grid occupancy, records preconditions (Container `last_updated`/placement/tags, cell occupancy, destination Collection existence, Control definition/batch names), and persists a short-lived `mcp_change_plans` row (30-minute TTL) bound to the caller's `user_id` and `connected_app_id`.
  - `apply_changes(planId)` carries `REQUIRE_USER_INTERACTION_META` (`anthropic/requiresUserInteraction: true`) and `destructiveHint: true` so the MCP client prompts the user after displaying the diff. On execution, it atomically claims the `pending` plan inside `withWriteTransaction`, re-verifies every precondition (refusing stale, expired, already-applied, or cross-user/cross-Connected-app plans), runs operations in dependency-safe order (create batches → archive containers → globally stage and place all moves across operations → update containers), and writes **Activity events** ([ADR 0013](./0013-activity-events.md)) attributed to the acting user.
- Operations are strictly typed and capped (`MAX_OPERATIONS_PER_PLAN = 50`, `MAX_ITEMS_PER_OPERATION = 500`, `MAX_TOTAL_ITEMS_PER_PLAN = 1000`). No free-form SQL writes or arbitrary row edits are permitted.
- Both tools are `access: 'write'` (hidden from and refused for **Viewer** accounts, capped at **Member**). Expired `pending` plans are pruned opportunistically on new proposals.

## Read-only curated SQL views (`query_views`)

- Migration 020 defines 9 non-sensitive SQLite **Curated views** (`v_locations`, `v_collections`, `v_studies`, `v_subjects`, `v_control_definitions`, `v_control_batches`, `v_specimens`, `v_containers`, `v_activity`).
  - Views expose user display names (`*_by_name`) only — never emails, password hashes, sessions, Connected-app tokens, API tokens, transfers, or change plans.
  - `v_activity` restricts rows to `PUBLIC_ACTIVITY_CATEGORIES` (`data`, `import`, `move`, `delete`, `reference`), excluding `security`, `settings`, and `connected_app` events.
- `query_views` enforces defense-in-depth read-only isolation:
  1. **Strict tokenizer & schema-backed deny-list**: rejects bind-parameter syntax (`$`, `:`, `@`, `#`, `?`) and non-ASCII characters outside string literals/comments (preventing SQLite TCL-variable lexer desyncs), limits punctuation to an explicit allowlist, caps parenthesis nesting (`MAX_PAREN_DEPTH = 16`), loads every non-curated table/view name from `sqlite_schema` (plus `sqlite_*`, `pragma_*`, and built-in virtual tables such as `dbstat`), and rejects any query containing those names as an identifier token anywhere in the query.
  2. **Strict single-`SELECT` allowlist**: permits a single non-recursive `SELECT` or top-level `WITH ... SELECT` statement referencing only the 9 curated views (and `json_each` / `json_tree`), checks every `JOIN` and comma-join across the entire `FROM` clause, forbids nested `WITH`, forbids parenthesized bare tables (`FROM (t)`), forbids `IN table_name`, forbids memory-amplifying functions (`randomblob`, `zeroblob`, `printf`, `format`, `hex`, `unhex`, `quote`, `char`, `load_extension`), and caps total relation references per query (`MAX_RELATION_REFERENCES = 8`).
  3. **Subprocess & resource isolation**: enforces an in-process concurrency semaphore (max 2 global, max 1 per user). On file-backed SQLite databases, executes each query in a disposable Bun child process (`Bun.spawn`) opened with `{ readonly: true }`, `PRAGMA query_only = ON`, a 64 MB `PRAGMA hard_heap_limit`, and `stmt.paramsCount === 0`, terminating the OS process with `SIGKILL` on timeout (`default 5s`, max `15s`) so slow queries cannot block the event loop, leak WAL read locks, or exhaust API server memory. Hard-caps results at 10,000 rows (and 16 MB output) and stages results exceeding `inlineLimit` behind a short-lived **Transfer link**.
  4. **Structured logging**: logs every accepted, rejected, and failed query with `userId`, `connectedAppId`, `requestId`, duration, row count, and referenced views.

## Considered options

- **Direct MCP write tools (`archive_containers`, `move_containers`) without staging**: rejected. Multi-step lab reconciliations need an inspectable, all-or-nothing diff and staleness verification between preview and commit.
- **Separate HTTP approval routes (`/api/change-plans/:id/approve`)**: rejected. Without a dedicated web review UI, an optional approval state added dead state and races without adding enforcement beyond `REQUIRE_USER_INTERACTION_META` and the `propose_changes` → `apply_changes` boundary.
- **Allowing arbitrary SQLite reads on base tables**: rejected. Base tables contain authentication secrets (`users.password_hash`, `sessions`, `api_tokens`, `connected_apps`) and admin-only Activity categories (`security`, `settings`, `connected_app`).
- **Synchronous in-process or Worker timeout checks on `bun:sqlite`**: rejected. `bun:sqlite` runs `sqlite3_step` synchronously in native code; `Worker.terminate()` cannot interrupt a running native step, leaving zombie CPU threads, open WAL read locks, and shared-heap OOM risks. Spawning a disposable child process (`Bun.spawn`) with `PRAGMA hard_heap_limit` and `SIGKILL` cleanly bounds CPU, memory, and WAL lock duration.

## Consequences

- `initial_schema.sql`, `schema.ts`, and `schema-evolution.ts` advance to schema version 20 ([ADR 0003](./0003-sqlite-schema-evolution.md)).
- `v_activity` must stay synchronized with `PUBLIC_ACTIVITY_CATEGORIES` in `packages/api/src/lib/activity/categories.ts` (enforced by tests).
- `reconcile_collection` uses `loadContainerReadViewsByIds` ([ADR 0009](./0009-container-read-view.md)) for all Container placement and custody reads.
