# Read-only integration API and service tokens

---
status: accepted
---

External lab services — starting with **EPPIcenter Commander**, which ingests sequencing runs into lab storage, runs analysis pipelines, and archives results — need to read SampleDB's people, Containers, controls, and provenance server-to-server on behalf of signed-in lab staff. Commander owns all sequencing records and writes nothing to SampleDB; SampleDB remains a specimen inventory system and keeps assay result storage out of scope ([CONTEXT.md](../../CONTEXT.md)).

Because SampleDB may run on the same host as an integration client or on a separate server behind a reverse proxy, the integration endpoints are designed as if they were public.

## Decisions

1. **Dedicated `/api/integrations/v1` route group.** All server-to-server integration endpoints live under `/api/integrations/v1`. The group grants no browser CORS headers (matching `/api/mcp`) and ends with a JSON 404 catch-all (`errorCode: "NOT_FOUND"`, `reason: "route_not_found"`) after service-token authentication so unmatched routes never fall through to the SPA's `index.html` or return plain text.
2. **Admin-minted service tokens (`api_tokens`), scoped exclusively to `/api/integrations/v1`.**
   - Migration 017 adds `api_tokens` ([ADR 0003](./0003-sqlite-schema-evolution.md)).
   - Each service token is generated from at least 256 bits of cryptographic randomness (`sdb_int_` prefix + 32 random bytes base64url-encoded) and stored only as its SHA-256 hex digest (`token_hash`, unique index), matching `sessions` and `connected_apps`. The raw token is printed once at creation and never stored or retrievable again.
   - Tokens carry an explicit `scope` column (`integrations:read` for `v1`), an optional `expires_at` timestamp, `revoked_at`, and throttled `last_used_at` (updated at most once per minute).
   - Admins create, list, and revoke tokens via `bun run api-token create|list|revoke` (backed by a shared service module so an Admin UI can reuse it later). Creation and revocation write admin-only `security` **Activity events** ([ADR 0013](./0013-activity-events.md)).
   - **Strict credential isolation (amends [ADR 0012](./0012-mcp-endpoint-and-connected-apps.md) decision 3).** Service tokens are accepted only on `/api/integrations/v1/*` and are refused on `/api/mcp` and on all session-authenticated `/api/*` routes. Browser session cookies and **Connected app** OAuth access tokens are refused on `/api/integrations/v1/*`.
3. **Acting-user verification on every data request.**
   - Every data-reading endpoint (`POST /containers/resolve`, `POST /provenance/lookup`) requires an `X-Acting-User` header naming a SampleDB `users.id` (positive decimal integer).
   - SampleDB checks on every call that the named user exists, has `approved_at IS NOT NULL`, and has `deleted_at IS NULL`. Unknown, unapproved, or soft-deleted users are rejected with `403 FORBIDDEN` (`reason: "acting_user_inactive"`).
   - Every role (`viewer`, `member`, `admin`) is allowed because every endpoint in `v1` is read-only.
   - `POST /auth/verify` and `GET /users/:id` establish or inspect user state and do not require `X-Acting-User`.
4. **Read-only endpoints in `v1`.**
   - `POST /api/integrations/v1/auth/verify`: checks `emailOrUsername` and `password` through the exact same credential, constant-time bcrypt, soft-delete, approval, and failed-sign-in Activity logic as `POST /api/auth/login`, without creating a SampleDB session or setting a cookie. Rate-limited at 10 attempts per minute per forwarded client address (`X-Forwarded-For` sent by the authenticated service; when `TRUST_PROXY` is enabled and a reverse proxy appends the service's IP as the final hop, the hop before the proxy is used). Returns the verified user's id, email, optional username, display name, role, and active status.
   - `GET /api/integrations/v1/users/:id`: returns any user by id — including unapproved and soft-deleted accounts — with role, `status` (`active`, `pending_approval`, or `deleted`, with deletion taking precedence), `active` boolean, and optional `approvedAt`/`deletedAt` timestamps. Missing ids return `404 NOT_FOUND` (`reason: "user_not_found"`).
   - `POST /api/integrations/v1/containers/resolve`: batch-resolves up to 1,536 plate-map rows to Containers in one call. Supports `barcode` (reusing `findContainersByBarcode` / `AmbiguousBarcodeError`), `paper` (`sheetId` with optional `sublabel`), `position` (`collectionName` + Grid position, optional `collectionType`, resolving static wells, micronix tubes, and cryovial tubes via `parseGridPosition`), `container_id`, and `subject` (`studyShortCode` + `subjectName` with optional `specimenTypeName` and `collectionDate`). Returns each Container via `loadContainerReadViewsByIds` ([ADR 0009](./0009-container-read-view.md)) with its `SpecimenSummaryWire` and full `SpecimenSource` ([ADR 0007](./0007-specimen-source-resolution.md)) — including structured positive-control `strains` (`{ strainId, name, percentage? }`), `targetDensityUnitId`, and `propertiesError` for unparseable legacy `control_definition.properties` alongside the human-readable `strainComposition` string — and optional latest qPCR well run (`includeQpcr`). Missing and ambiguous identifiers are reported per row (`not_found`, `ambiguous` with up to 20 candidates), never as a whole-request error. Water no-template controls have no Container in SampleDB; callers mark them themselves.
   - `POST /api/integrations/v1/provenance/lookup`: batch-looks up up to 1,000 ids per kind across `studyIds`, `studySubjectIds`, `specimenIds`, and `containerIds`. Returns each found record in ascending id order with its parents and current names; Subjects and Specimens include their current `containerIds` so clients anchored on Container ids can follow Subject merges (`lib/subjects/merge.ts`), and Specimens and Containers include the full `SpecimenSource`. Missing ids are omitted, never an error.
5. **Structured errors with stable `errorCode` and `reason`.** Errors follow [ADR 0004](./0004-structured-logging-and-error-persistence.md) (`handleRouteError` / `RouteError`), returning `{ error, errorCode, reason?, details?, retryAfter? }` with no `null` values. Machine-readable `reason` values distinguish outcomes callers must branch on: `missing_api_token`, `invalid_api_token`, `token_scope`, `invalid_credentials`, `pending_approval`, `missing_acting_user`, `invalid_acting_user`, `acting_user_inactive`, `user_not_found`, and `route_not_found`.
6. **Admin-only deletion of a single Specimen from a Control batch.** Because external clients anchor on SampleDB Container ids, removing a Container should happen only through admin-only **Destructive actions**. `DELETE /api/blood-controls/batches/:batchId/specimens/:specimenId` moves from `memberMiddleware` to `adminMiddleware`, matching `DELETE /api/blood-controls/batches/:id`.

## What `v1` promises

- **Additive-only evolution.** Within `/api/integrations/v1`, SampleDB may add new endpoints, new optional request properties with backward-compatible defaults, new optional response fields, and new non-breaking enum/issue values. Clients must ignore unknown response fields.
- **Breaking changes require `/api/integrations/v2`.** Removing or renaming endpoints or fields, narrowing accepted inputs, changing field types or semantics, or removing documented `errorCode`/`reason` values will happen only under a new major path prefix.
- **Wire conventions.** Every response uses camelCase JSON, omits unset optional fields instead of emitting `null` ([ADR 0005](./0005-wire-dto-omit-on-wire.md)), formats UTC timestamps as `YYYY-MM-DD HH:MM:SS`, and formats calendar dates as `YYYY-MM-DD`.
- **Published contract.** Zod schemas live in `@sampledb/contract/integrations` and generate draft 2020-12 JSON Schemas under `packages/contract/schemas/integrations/v1/`, verified by a freshness test.
- **Read-only guarantee.** No `v1` endpoint mutates operational data. Only internal operational metadata (`api_tokens.last_used_at` and failed sign-in `activity_events` on `auth/verify`) is written.

## Considered options

- **Accepting Connected app OAuth tokens on `/api/integrations/v1`**: rejected. Connected apps represent one user approving an interactive client (like Claude Code) via browser PKCE; a lab server needs a service-level credential paired with per-request acting-user verification and no interactive browser OAuth flow.
- **Reusing `/api/auth/login` or browser sessions for Commander**: rejected. Creating and managing SampleDB browser sessions on behalf of another app conflates session lifetimes and breaks session revocation semantics.
- **Storing sequencing tables in SampleDB**: rejected (superseded by Commander ADR 0007). SampleDB runs at labs that do no sequencing and keeps assay results out of scope.
- **Relying on loopback-only network isolation instead of service tokens**: rejected. SampleDB may run on a separate host or behind a reverse proxy, so every request must authenticate as if the endpoint were public.

## Consequences

- Amends [ADR 0012](./0012-mcp-endpoint-and-connected-apps.md) decision 3 to allow service tokens exclusively on `/api/integrations/v1/*`, keeping Connected app tokens and service tokens strictly isolated.
- Migration 017 adds `api_tokens` and refreshes `packages/api/initial_schema.sql` ([ADR 0003](./0003-sqlite-schema-evolution.md)).
- Structured stdout request logs ([ADR 0004](./0004-structured-logging-and-error-persistence.md)) include `serviceTokenId` (public id, never the raw token or hash) and `userId` when an acting user is present.
- The three read-only `POST` routes under `/api/integrations/v1` are registered as named non-mutating exceptions in `ACTIVITY_GUARD_EXCEPTIONS` ([ADR 0013](./0013-activity-events.md)).
- `CONTEXT.md` documents the integration API and moves single-specimen Control batch deletion into the admin-only **Destructive action** list; `ControlBatchDetail` hides that delete control from non-admins.
