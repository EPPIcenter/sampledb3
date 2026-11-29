# Coding standards

## Domain language

- Name a domain concept with the term `CONTEXT.md` defines for it, in code, test names, issue titles, and proposals. Treat a term the glossary lists under _Avoid_ as a synonym, and replace it with the defined term.
- When a concept has no glossary entry, say so in the issue, PR, or proposal before you introduce a term for it.
- When a change contradicts an ADR in `docs/adr/`, name the ADR and give the reason to reopen it, in the PR or proposal. For example: _Contradicts ADR 0006 (unified container inbound write), but worth reopening because…_

## Tests

- Assert the expected behaviour. When a test fails, fix the code under test and keep the assertion as strict as before. You may land a new test that fails, if it states the expected behaviour.

## API

Paths are relative to `packages/api/`, unless they start with `packages/`.

### Database

- Run a write of several statements that `await`s inside `withWriteTransaction` from `src/db/write-transaction.ts`. Drizzle's bun-sqlite `db.transaction(async () => …)` commits at the callback's first `await` instead of awaiting the returned Promise, so the rest of the write runs outside the transaction. ESLint rejects any callback passed to `.transaction(...)` that returns a Promise.
- Change the schema with a numbered migration, following the recipe in `src/db/README.md`, and refresh `initial_schema.sql` to match. Keep DDL out of the connection code (`src/db/open.ts`, `src/db/client.ts`), routes, and `src/lib/`. The schema-evolution modules in `src/db/` (`migration-runner.ts`, `migration-preflight.ts`, `legacy-baseline.ts`, `apply-initial-schema.ts`) run DDL as part of evolution, and tests may create tables inline to build a legacy or partial database, as `src/db/__tests__/client.test.ts` and `src/lib/subjects/__tests__/subject-read.test.ts` do.
- Open a database through `openOperationalDatabase`, which runs schema evolution. Open the file directly only when the code must not migrate it, and say why in a comment. For example, `src/scripts/check-integrity.ts` opens a backup with `new Database(path, { readonly: true })` so that checking it leaves it unchanged, and `src/db/__tests__/initial-schema-snapshot.test.ts` applies `initial_schema.sql` alone so that pending migrations can't hide a stale snapshot.

### Domain modules

- In a new write path, create Specimens and Containers with `registerSpecimens` from `src/lib/specimen-registration/` (ADR 0010). Bulk combined import, `/subjects/with-specimens` and `/specimens/bulk` have migrated. The paths in ADR 0010's later slices still create the Specimen themselves and add each Container through `createContainerForSpecimen` from `src/lib/container-creation.ts`, a wrapper over `registerSpecimens` that reports only the first error: `POST /specimens` and `POST /specimens/:id/containers` (`src/routes/specimens.ts`), derivations and the derivation CSV (`src/lib/derivations.ts`, `src/lib/derivations-csv.ts`), and control batches (`src/lib/controls/batch-with-specimens.ts`). Call `createContainerForSpecimen` only from those paths.
- In a new write path, validate a registration with `checkSpecimenRegistration`, or wrap the whole write in `withRolledBackTransaction` when the caller writes its own records first (ADR 0010).
- Validate an inbound container with a `@sampledb/contract` schema (`containerWriteInputSchema`, `bulkCombinedContainerSchema` or `optionalContainerInputSchema`), not an endpoint-specific container Zod schema (ADR 0006).
- Map a CSV row to `ContainerWriteInput` with `csvRowToContainerWriteInput` from `@sampledb/contract` (ADR 0006). The web bulk import and control-batch CSVs still map through `flatBulkContainerToWriteInput` and `flatControlBatchContainerToWriteInput` in `packages/web/src/lib/`.
- In a `ContainerWriteInput`, place a paper container on a `collection` of type `sheet`, not on a box or bag `collection` with a sibling `sheetName` (ADR 0006).
- Accept an inbound container field only under its `ContainerWriteInput` name; map no alias for a name ADR 0006 removed (`type`, `containerBarcode`, flat `collectionName`, `collectionType`, `collectionLocationId`, `sheetName`, `sheetParentType`, `sheetParentName`, a CSV `barcode` column as a paper `sublabel`, and the control-batch `createCollections` sidecar). A schema may reject a removed name with a message naming its replacement, as `src/lib/controls/batch-schemas.ts`, `src/lib/derivation-schemas.ts` and `packages/contract/src/bulk-combined.ts` do.
- In new or changed code, get the fields of a Specimen's Source (its Subject and Study, or its Control batch and Control definition) from `resolveSpecimenSource` or `resolveSpecimenSources` in `src/lib/specimens/provenance.ts`, or from the Container read view, which calls `resolveSpecimenSources` (ADR 0007). A query that only filters, sorts, counts or groups by a Source column may join `studySubject`, `study` or `controlBatch` itself. Direct reads of those tables predate this rule, among them `listSpecimens` in `src/lib/specimens/specimen-read.ts`, which selects `studySubject`, `study` and `controlBatch` columns for each `GET /specimens` row, and `POST /qpcr-experiments/:id/plate` in `src/routes/qpcr-experiments.ts`, which queries `controlBatch` and `controlDefinition` for a control's `targetDensity`.
- Where a response reports a Specimen's Source, return the full `SpecimenSource` shape, not a per-endpoint subset (ADR 0007). The `GET /specimens` rows from `listSpecimens` predate this rule: they carry `studySubject`, `study` and `controlBatch` columns instead.
- In new or changed code, load what a response or export row reports about a Container (placement, identity, Tags, unit, location, Specimen, Source) with `loadContainerReadViews` or `loadContainerReadViewsByIds` from `src/lib/container-read-view.ts`, not with per-endpoint queries (ADR 0009). A caller that needs part of the view ignores the rest. A write path may query the tables it validates or writes, as `PATCH /containers/:id` in `src/routes/containers.ts` does to find the Container's subtype. Responses built from per-endpoint Container queries predate this rule, among them the activity feed in `src/routes/activity.ts` and `searchContainers` in `src/lib/search/container-search.ts`.
- Map the read view to its read path's type: `EnrichedContainerApi` for list, the derivation chain and PATCH; `EnrichedStorageContainer` for collection detail; CSV row fields for Container export; and for `GET /containers/:id`, the wire container with the view's Specimen and Source (ADR 0009).
- Type the `specimen` that a Container read path returns as `SpecimenSummaryWire` from `@sampledb/contract/wire`, not as a Drizzle `$inferSelect` row, so the audit columns `createdBy` and `updatedBy` stay off the wire (ADR 0007). The read view's `specimen`, which `GET /containers/:id` returns, and `EnrichedStorageContainer.specimen` have that type.
- To choose which Containers an export or statistic covers, call `selectContainers` from `src/lib/container-selection/`, and filter a paginated Container query by Tags with `containerHasAllTags` and by Location with `containerAtLocation` (ADR 0011).

### Routes

- In new or changed route code, report an error by throwing a typed error from `src/lib/error-handler.ts` or returning `handleRouteError(error, c)`, not with `return c.json({ error }, status)` for any 4xx or 5xx status (ADR 0004). Returns of that kind for 4xx statuses remain in `src/routes/` and predate this rule.
- Use `RouteError` from `src/lib/error-handler.ts` when the client-visible error body must stay the same, as export's `"Failed to export …"` responses do (ADR 0004). Throw it, as `src/lib/export/container-export.ts` does for an invalid format and `moveResultResponse` in `src/routes/collections.ts` does for a move that moved nothing, or pass `new RouteError(status, body, cause)` to `handleRouteError` in a `catch` block. When building a `RouteError` from a caught error, pass the caught error as the third argument (`cause`) so `handleRouteError` logs it to stdout and `error_logs`, as `handleExportFailure` in `src/routes/export.ts`, `src/routes/containers.ts` and `src/routes/search.ts` do. `handleRouteError` logs 5xx `RouteError`s at `error` level and 4xx `RouteError`s at `warning` level.
- Do not put a caught error's message or stack in a 5xx response body when `process.env.NODE_ENV === 'production'`: `handleRouteError` omits them on its own 500s, and routes that build a 500 `RouteError` body do the same while passing the caught error as `cause`, as `containersFetchFailedBody` and `searchFailedBody` in `src/lib/error-handler.ts` and `handleExportFailure` in `src/routes/export.ts` do.
- In new or changed route code, throw `ExpectedNotFoundError` for a 404 caused by user input, such as an export preflight miss or a user-supplied lookup, and `NotFoundError` for a missing resource on a direct GET or a stale link (ADR 0004). `handleRouteError` does not log the first and logs the second at `warning` level. The `return c.json({ error }, 404)` returns that remain in `src/routes/` predate this rule.
- Write no route-level `catch` block that calls `console.error`; return `handleRouteError(error, c)` from it instead (ADR 0004).
- Write structured stdout (request lines, diagnostics) with `logDebug`, `logInfo`, `logWarn` or `logError` from `src/lib/observability.ts`, and persist a failure to the `error_logs` table with `src/lib/error-logger.ts`; use each module only for its own sink (ADR 0004). Both modules export `logError`, so a file that imports both has to rename one. `src/lib/error-handler.ts` and `src/routes/qpcr-experiments.ts` import the observability one as `logObservabilityError`.
- Use plain `console.*` only for human-readable bootstrap, migration and script output: the startup lines in `src/index.ts`, the open and schema-evolution modules in `src/db/`, `src/scripts/`, and the CLI entry of `src/lib/demo-seed.ts` (ADR 0004). In new or changed request-time code, use `observability.ts`. Two request-time uses predate this rule: the `console.warn` in `logTemplateError` in `src/routes/qpcr-experiments.ts`, and the seeding progress lines in `POST /setup/initialize` in `src/routes/setup.ts`.
- In a new or changed route handler, do not spread a Drizzle row into a `c.json` payload (ADR 0005). Spreads in `src/routes/` predate this rule, among them `...newSpecimen` in `src/routes/specimens.ts`, `...locationRecord` and `...loc` in `src/routes/locations.ts`, `...subject` in `GET /studies/:id/subjects` (`src/routes/studies.ts`), and others in `src/routes/controls.ts` and `src/routes/qpcr-experiments.ts`.
- In a new or changed route handler, map a response that has a schema in `@sampledb/contract/wire` to that wire DTO before `c.json` (ADR 0005). Today those schemas cover a Container (`enrichedContainerWireSchema`) and the Specimen summary returned beside it (`specimenSummaryWireSchema`, ADR 0007).
- Leave null omission to `omitOnWireMiddleware`: do not call `toWireJson()` in a route handler (ADR 0005). Only two file-download responses opt out by calling `keepNullsOnWire` from `src/middleware/omit-on-wire.ts`: a JSON Container export in `src/routes/export.ts` (so every row keeps its null columns) and a Transfer link download in `src/routes/transfers.ts` (so staged files keep their exact bytes and download headers, ADR 0012). No other response calls `keepNullsOnWire`.

### API tests

- Give each test its own database from `setupTestDatabase()`, and close it with `cleanupTestDatabase()` in `afterEach`.
- Seed rows with the factories in `src/__tests__/helpers/factories.ts`.
- Test a route behind session auth through `setupAuthenticatedRouteTest`. Log in by hand with `loginAndGetCookie` only when the login flow is under test, as in the auth route and middleware tests.
- For a CRUD route with `checkInUse`, write a delete test for both the in-use and the free case.
- Test a route's error cases as well as its success: validation errors, 404s, and duplicates.

## Web

Paths are relative to `packages/web/`, unless they start with `packages/`.

- Call the API through its domain module, `src/lib/api/<domain>`. Its methods resolve to the response body, so read `res.study`. Reference-data `list()` helpers are the exception: their body is `{ data, meta? }` (ADR 0002).
- Read a setting with `settingsApi.getValue(key)` or `settingsApi.get(key).value`, never `api.get` on `/settings/:key` (ADR 0002).
- Write a setting with `settingsApi.putValue`, `settingsApi.update`, or the bulk wrappers `exportConfigurationsApi.update`, `scannerConfigurationsApi.update` and `tableViewConfigurationsApi.update`, never `api.put` on `/settings/:key` (ADR 0002).
- Send frontend error-log requests through `axiosApi` from `src/lib/api/client.ts`, as `src/lib/error-logger.ts` does, so that they carry the `X-Request-Id` header that ties a browser failure to an API failure (ADR 0004).
- Attach an interceptor to `axiosApi`, not to the global `axios` object (ADR 0004).
- In a new or changed `src/lib/api/` method that returns a container response, parse the body at runtime with the wire schemas from `@sampledb/contract/wire`, as `parseContainersList` and `parseContainerDetailWire` in `src/lib/api/parse-response.ts` do for `containersApi.list` and `containersApi.get` (ADR 0005).
- In a field you add to the schemas in `packages/contract/src/wire/container-wire.ts`, mark an unset value `.optional()`, not `.nullish()` or `.nullable().optional()` (ADR 0005). The existing `.nullable().optional()` fields in that file predate this rule, and parsers of other responses, such as `parseSettingsEnvelope`, are out of its scope.
- On a screen ADR 0001 lists as migrated, show a query's read error inline with `PageError` or `SectionMessage` from `src/ui/`, not a toast (ADR 0001). Show a mutation's error with a toast, or with the inline mutation banner where the screen already has one. Workflow local state (CSV parse, server validate, export and import submits, wizard review and submit) keeps its inline or toast errors.
- In a query hook used on a screen ADR 0001 lists as migrated, do not toast when the fetch fails (ADR 0001). `useSpecimenTypes` and `useStrains` in `src/hooks/useReferenceData.ts` toast unless the caller passes `{ silent: true }`, so pass it on a migrated screen.
- In new code, send a mutation that changes queried data through a domain hook, such as `useCreateStudy`, that invalidates the queries it changes, including `dashboardKeys` when it changes dashboard data (ADR 0001 says "should"). Two kinds of call stay direct: workflow submit and resolve calls, which keep local state (ADR 0001's workflow write paths, ADR 0008), and settings writes through `settingsApi` and the `*ConfigurationsApi` wrappers in the settings forms and managers under `src/components/`. Direct `*Api` mutations on CRUD screens predate this rule, among them `Locations.tsx`, `QpcrExperimentDetail.tsx`, `StudyDetail.tsx`, `ControlBatchDetail.tsx`, `AdminUsers.tsx`, `SubjectForm.tsx` and `ControlDefinitionForm.tsx`.
- Put new Scan move behaviour in the `src/lib/scan-move/` core with plain-data unit tests, not in `ContainerMoveMicronix.tsx` or `ContainerMoveCryovial.tsx` (ADR 0008). `ContainerMovePapers.tsx` (interactive paper move) and `CollectionMove.tsx` (moving a Collection to a new Location) are not Scan moves, and this rule and the two below do not cover them.
- Pass a Scan move effect a `ScanMoveGateway` instead of importing `collectionsApi` into it (ADR 0008). Only the production adapter, `src/lib/scan-move/gateway.ts`, imports `collectionsApi`.
- Test Scan move effects with plain stub gateway functions, not `vi.mock` (ADR 0008).
- Open a modal with `Modal` from `src/ui/`, not `ModalPortal` (ADR 0001). `CommandPalette` and `SearchModal` still use `ModalPortal` directly.

### Web tests

- Mock the domain module the code imports with `createMockedDomainModule`. Make each override replace a whole `*Api` object and resolve to the same body the real module returns.
- In a new or changed test, render with `await render(...)` from `src/__tests__/helpers/render`, query elements by role or label (`getByRole`, `getByLabelText`), and drive interactions with `@testing-library/user-event`. Older tests still render with `@testing-library/react`'s `render`, click with `fireEvent`, and query by text; convert a test when you change it. Tests of a provider itself, such as `src/contexts/__tests__/ThemeContext.test.tsx`, render without the helper because it would wrap them in a second copy of the provider.
- Wait for async results with `findBy*` queries or `waitFor`.
- Test a component's loading and error states, not only its loaded state.
- In a mutation hook's test, assert which queries it invalidates.
