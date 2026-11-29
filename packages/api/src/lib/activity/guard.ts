/**
 * Test-mode coverage guards for HTTP write routes and MCP `write` tools (#166, #169).
 *
 * When `NODE_ENV === 'test'`:
 * - Every successful (2xx) POST/PUT/PATCH/DELETE HTTP route must record an Activity event
 *   unless listed in `ACTIVITY_GUARD_EXCEPTIONS` (permanent, with reason) or
 *   `DEFERRED_ACTIVITY_ROUTES` (temporary rollout list shrunk by #170, #172, #173 and
 *   removed by #174).
 * - Every successful (`!result.isError`) MCP tool marked `access: 'write'` must record an
 *   Activity event unless listed in `MCP_WRITE_TOOL_EXCEPTIONS` or
 *   `DEFERRED_ACTIVITY_MCP_TOOLS`.
 *
 * Outside `NODE_ENV === 'test'`, both guards are no-ops.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context, Next } from 'hono'
import { getRequestId } from '../../middleware/request-context'
import { getActorContext, runWithActorContext } from './context'

export type WriteHttpMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE'

const WRITE_HTTP_METHODS = new Set<string>(['POST', 'PUT', 'PATCH', 'DELETE'])

export interface ActivityGuardException {
  method: WriteHttpMethod
  path: string
  reason: string
}

export interface DeferredActivityRoute {
  method: WriteHttpMethod
  path: string
}

export interface McpWriteToolException {
  tool: string
  reason: string
}

export class UnrecordedActivityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnrecordedActivityError'
  }
}

/**
 * Permanent named exceptions from #166 "Testing decisions". Every entry explains why
 * the route intentionally writes no Activity event.
 */
export const ACTIVITY_GUARD_EXCEPTIONS: readonly ActivityGuardException[] = [
  // Non-mutating validation, resolve, preflight, check, and suggest routes
  {
    method: 'POST',
    path: '/api/imports/bulk-combined/validate',
    reason: 'Non-mutating validation route (runs inside withRolledBackTransaction)',
  },
  {
    method: 'POST',
    path: '/api/imports/derivations-csv/validate',
    reason: 'Non-mutating CSV derivation validation route',
  },
  {
    method: 'POST',
    path: '/api/specimens/bulk/validate',
    reason: 'Non-mutating validation route (runs inside withRolledBackTransaction)',
  },
  {
    method: 'POST',
    path: '/api/subjects/bulk/validate',
    reason: 'Non-mutating bulk subject validation route',
  },
  {
    method: 'POST',
    path: '/api/collections/plates/micronix/validate-scan',
    reason: 'Non-mutating plate scan validation route',
  },
  {
    method: 'POST',
    path: '/api/collections/check',
    reason: 'Non-mutating collection existence check route',
  },
  {
    method: 'POST',
    path: '/api/collections/resolve',
    reason: 'Non-mutating collection lookup route',
  },
  {
    method: 'POST',
    path: '/api/collections/containers/resolve',
    reason: 'Non-mutating container lookup route',
  },
  {
    method: 'POST',
    path: '/api/collections/delete-with-contents/preflight',
    reason: 'Non-mutating destructive delete preflight check',
  },
  {
    method: 'POST',
    path: '/api/blood-controls/check-unique',
    reason: 'Non-mutating control definition uniqueness check',
  },
  {
    method: 'POST',
    path: '/api/blood-controls/suggest-name',
    reason: 'Non-mutating control definition name suggestion',
  },
  {
    method: 'POST',
    path: '/api/blood-controls/definitions/find',
    reason: 'Non-mutating control definition lookup',
  },
  {
    method: 'POST',
    path: '/api/blood-controls/batches/validate-name',
    reason: 'Non-mutating control batch name validation',
  },
  {
    method: 'POST',
    path: '/api/blood-controls/batches/suggest-name',
    reason: 'Non-mutating control batch name suggestion',
  },
  {
    method: 'POST',
    path: '/api/blood-controls/batches/validate-csv',
    reason: 'Non-mutating control batch CSV validation',
  },
  {
    method: 'POST',
    path: '/api/export/containers/validate-studies',
    reason: 'Non-mutating export study validation route',
  },

  // Read-only export routes (POST carries filter body; exports are not recorded per #166)
  {
    method: 'POST',
    path: '/api/export/containers',
    reason: 'Read-only container export (reads and exports are not recorded per #166)',
  },
  {
    method: 'POST',
    path: '/api/export/containers/multi-study',
    reason: 'Read-only multi-study container export (reads and exports are not recorded per #166)',
  },
  {
    method: 'POST',
    path: '/api/export/containers/by-barcodes',
    reason: 'Read-only barcode container export (reads and exports are not recorded per #166)',
  },

  // Personal preference writes (never recorded per #166)
  {
    method: 'DELETE',
    path: '/api/settings/:key/user',
    reason: 'Personal preference reset (personal preferences are never recorded per #166)',
  },
  {
    method: 'POST',
    path: '/api/settings/export-configurations/personal',
    reason: 'Personal preference write (personal export configurations are never recorded per #166)',
  },
  {
    method: 'PUT',
    path: '/api/settings/export-configurations/personal',
    reason: 'Personal preference write (personal export configurations are never recorded per #166)',
  },
  {
    method: 'POST',
    path: '/api/settings/scanner-configurations/personal',
    reason: 'Personal preference write (personal scanner configurations are never recorded per #166)',
  },
  {
    method: 'PUT',
    path: '/api/settings/scanner-configurations/personal',
    reason: 'Personal preference write (personal scanner configurations are never recorded per #166)',
  },

  // Web app error reporting
  {
    method: 'POST',
    path: '/api/error-logs',
    reason: 'Web app reporting its own frontend errors to error_logs',
  },

  // MCP transport endpoint (tools have their own per-tool guard)
  {
    method: 'POST',
    path: '/api/mcp',
    reason: 'MCP transport endpoint; individual MCP write tools record and are guarded per tool call',
  },

  // Transfer uploads only stage a file on disk
  {
    method: 'PUT',
    path: '/api/transfers/:id/:token',
    reason: 'Transfer upload only stages a file on disk without mutating operational data',
  },
] as const

/**
 * Temporary rollout list of existing HTTP write routes that have not yet been wired to
 * `recordActivity` / `withActivityScope`. Grouped by the ticket responsible for removing
 * each entry. Ticket #174 deletes this list once empty.
 *
 * Brand-new write routes must NEVER be added here; they must record an Activity event.
 */
export const DEFERRED_ACTIVITY_ROUTES: readonly DeferredActivityRoute[] = [
  // --- #170: Import, move, and Location events ---
  { method: 'POST', path: '/api/imports/bulk-combined' },
  { method: 'POST', path: '/api/imports/derivations-csv' },
  { method: 'POST', path: '/api/specimens/bulk' },
  { method: 'POST', path: '/api/subjects/bulk' },
  { method: 'POST', path: '/api/subjects/with-specimens' },
  { method: 'POST', path: '/api/collections/containers/move' },
  { method: 'POST', path: '/api/collections/move' },
  { method: 'POST', path: '/api/collections/sheets/move' },
  { method: 'POST', path: '/api/locations' },
  { method: 'PUT', path: '/api/locations/:id' },
  { method: 'DELETE', path: '/api/locations/:id' },

  // --- #172: Data edits, deletes, reference data, and redaction ---
  { method: 'POST', path: '/api/studies' },
  { method: 'PUT', path: '/api/studies/:id' },
  { method: 'DELETE', path: '/api/studies/:id' },
  { method: 'POST', path: '/api/subjects' },
  { method: 'PUT', path: '/api/subjects/:id' },
  { method: 'POST', path: '/api/subjects/:targetId/merge' },
  { method: 'POST', path: '/api/specimens' },
  { method: 'POST', path: '/api/specimens/:id/containers' },
  { method: 'PATCH', path: '/api/containers/:id' },
  { method: 'POST', path: '/api/containers/:id/tags' },
  { method: 'DELETE', path: '/api/containers/:id/tags/:tagId' },
  { method: 'POST', path: '/api/collections/plates/micronix' },
  { method: 'POST', path: '/api/collections/boxes/cryovial' },
  { method: 'POST', path: '/api/collections/boxes' },
  { method: 'POST', path: '/api/collections/bags' },
  { method: 'POST', path: '/api/collections/delete-with-contents' },
  { method: 'POST', path: '/api/admin/data-audit/empty-collections/delete' },
  { method: 'POST', path: '/api/derivations/containers/:id/derive' },
  { method: 'PATCH', path: '/api/derivations/derivations/:id' },
  { method: 'DELETE', path: '/api/derivations/derivations/:id' },
  { method: 'POST', path: '/api/blood-controls' },
  { method: 'PATCH', path: '/api/blood-controls/:id' },
  { method: 'POST', path: '/api/blood-controls/definitions/bulk' },
  { method: 'POST', path: '/api/blood-controls/:id/batches' },
  { method: 'PATCH', path: '/api/blood-controls/batches/:id' },
  { method: 'DELETE', path: '/api/blood-controls/batches/:id' },
  { method: 'POST', path: '/api/blood-controls/batches/create-with-specimens' },
  { method: 'POST', path: '/api/blood-controls/batches/create-many-with-specimens' },
  { method: 'POST', path: '/api/blood-controls/batches/:id/specimens/bulk' },
  { method: 'DELETE', path: '/api/blood-controls/batches/:batchId/specimens/:specimenId' },
  { method: 'POST', path: '/api/qpcr-experiments' },
  { method: 'PATCH', path: '/api/qpcr-experiments/:id' },
  { method: 'DELETE', path: '/api/qpcr-experiments/:id' },
  { method: 'POST', path: '/api/qpcr-experiments/:id/plate' },
  { method: 'PATCH', path: '/api/qpcr-experiments/:id/wells' },
  { method: 'POST', path: '/api/qpcr-experiments/:id/results' },
  { method: 'POST', path: '/api/reagents' },
  { method: 'PATCH', path: '/api/reagents/:id' },
  { method: 'POST', path: '/api/specimen-types' },
  { method: 'PUT', path: '/api/specimen-types/:id' },
  { method: 'DELETE', path: '/api/specimen-types/:id' },
  { method: 'POST', path: '/api/specimen-types/:id/container-types' },
  { method: 'DELETE', path: '/api/specimen-types/:id/container-types/:containerType' },
  { method: 'POST', path: '/api/storage-types' },
  { method: 'PUT', path: '/api/storage-types/:id' },
  { method: 'DELETE', path: '/api/storage-types/:id' },
  { method: 'POST', path: '/api/strains' },
  { method: 'PUT', path: '/api/strains/:id' },
  { method: 'DELETE', path: '/api/strains/:id' },
  { method: 'POST', path: '/api/tags' },
  { method: 'PUT', path: '/api/tags/:id' },
  { method: 'DELETE', path: '/api/tags/:id' },
  { method: 'POST', path: '/api/units' },
  { method: 'PUT', path: '/api/units/:id' },
  { method: 'DELETE', path: '/api/units/:id' },

  // --- #173: Security, settings, Connected apps, setup, and error-log admin actions ---
  { method: 'POST', path: '/api/setup/initialize' },
  { method: 'POST', path: '/api/auth/login' },
  { method: 'POST', path: '/api/auth/self-register' },
  { method: 'POST', path: '/api/auth/logout' },
  { method: 'POST', path: '/api/auth/register' },
  { method: 'PATCH', path: '/api/auth/me' },
  { method: 'PATCH', path: '/api/auth/me/password' },
  { method: 'DELETE', path: '/api/auth/me/connected-apps/:id' },
  { method: 'POST', path: '/api/auth/switch' },
  { method: 'PUT', path: '/api/auth/users/:id' },
  { method: 'PATCH', path: '/api/auth/users/:id/approve' },
  { method: 'PATCH', path: '/api/auth/users/:id/password' },
  { method: 'DELETE', path: '/api/auth/users/:id' },
  { method: 'POST', path: '/api/auth/users/:id/restore' },
  { method: 'DELETE', path: '/api/auth/sessions/:id' },
  { method: 'DELETE', path: '/api/auth/connected-apps/:id' },
  { method: 'PUT', path: '/api/settings/:key' },
  { method: 'POST', path: '/api/settings/container-types/:containerType/units' },
  { method: 'DELETE', path: '/api/settings/container-types/:containerType/units/:unitId' },
  { method: 'POST', path: '/api/oauth/register' },
  { method: 'POST', path: '/api/oauth/authorize' },
  { method: 'POST', path: '/api/oauth/token' },
  { method: 'PATCH', path: '/api/error-logs/:id/resolve' },
  { method: 'POST', path: '/api/error-logs/cleanup' },
] as const

/**
 * Permanent named exceptions for MCP tools marked `access: 'write'` (#166 "Testing decisions").
 */
export const MCP_WRITE_TOOL_EXCEPTIONS: readonly McpWriteToolException[] = [
  {
    tool: 'start_import',
    reason: 'Staging-only tool: creates a short-lived upload transfer link without mutating operational data',
  },
  {
    tool: 'validate_import',
    reason: 'Staging-only validation tool: runs inside withRolledBackTransaction without persisting data',
  },
  {
    tool: 'upload_filter_file',
    reason: 'Staging-only tool: creates a short-lived upload transfer link for an export filter file',
  },
] as const

/**
 * Temporary rollout list of existing MCP `write` tools not yet wired to `recordActivity`.
 * Grouped by ticket; #170 removes both entries and #174 deletes the list.
 */
export const DEFERRED_ACTIVITY_MCP_TOOLS: readonly string[] = [
  // --- #170: Import, move, and Location events ---
  'import',
  'create_location',
] as const

function normalizeRoutePath(routePath: string): string {
  if (routePath.length > 1 && routePath.endsWith('/')) {
    return routePath.replace(/\/+$/, '')
  }
  return routePath
}

function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${normalizeRoutePath(path)}`
}

const exceptionRouteKeys = new Set(
  ACTIVITY_GUARD_EXCEPTIONS.map((entry) => routeKey(entry.method, entry.path)),
)
const deferredRouteKeys = new Set(
  DEFERRED_ACTIVITY_ROUTES.map((entry) => routeKey(entry.method, entry.path)),
)
const mcpExceptionTools = new Set(MCP_WRITE_TOOL_EXCEPTIONS.map((entry) => entry.tool))
const deferredMcpTools = new Set<string>(DEFERRED_ACTIVITY_MCP_TOOLS)

function checkHttpWriteRecorded(c: Context): void {
  const method = c.req.method.toUpperCase()
  if (!WRITE_HTTP_METHODS.has(method)) {
    return
  }
  if (c.res.status < 200 || c.res.status >= 300) {
    return
  }

  const actor = getActorContext()
  if (actor?.recordedActivity || actor?.activityGuardExemptReason) {
    return
  }

  const matchedRoute = normalizeRoutePath(c.req.routePath)
  const key = routeKey(method, matchedRoute)
  if (exceptionRouteKeys.has(key) || deferredRouteKeys.has(key)) {
    return
  }

  throw new UnrecordedActivityError(
    `Write route "${key}" succeeded (${c.res.status}) without recording an Activity event. ` +
      `Call recordActivity() or withActivityScope(), or add an explicit exception to ACTIVITY_GUARD_EXCEPTIONS with a reason.`,
  )
}

/**
 * Hono middleware that enforces Activity event coverage for successful HTTP write routes
 * when `NODE_ENV === 'test'`. Ensures an ActorContext is active even in test harnesses
 * that do not mount `requestContextMiddleware()`.
 */
export function activityGuardMiddleware() {
  return async (c: Context, next: Next) => {
    if (process.env.NODE_ENV !== 'test') {
      await next()
      return
    }

    if (getActorContext()) {
      await next()
      checkHttpWriteRecorded(c)
      return
    }

    await runWithActorContext(
      {
        actorType: 'anonymous',
        channel: 'web',
        requestId: getRequestId(c),
      },
      async () => {
        await next()
        checkHttpWriteRecorded(c)
      },
    )
  }
}

interface McpGuardCapture {
  violation?: UnrecordedActivityError
}

const mcpGuardCaptureStorage = new AsyncLocalStorage<McpGuardCapture>()

/**
 * Wrap `transport.handleRequest(...)` in `routes/mcp.ts` so an `UnrecordedActivityError`
 * thrown by `assertMcpWriteToolRecordedActivity` escapes the MCP SDK's tool error wrapper
 * and fails the test loudly.
 */
export async function runWithMcpGuardCapture<T>(fn: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV !== 'test') {
    return fn()
  }
  const capture: McpGuardCapture = {}
  const result = await mcpGuardCaptureStorage.run(capture, fn)
  if (capture.violation) {
    throw capture.violation
  }
  return result
}

/**
 * Called by `runToolHandler` after a tool with `access: 'write'` succeeds (`!result.isError`).
 * Throws `UnrecordedActivityError` in `NODE_ENV === 'test'` if no Activity event was recorded
 * and the tool is not on `MCP_WRITE_TOOL_EXCEPTIONS` or `DEFERRED_ACTIVITY_MCP_TOOLS`.
 */
export function assertMcpWriteToolRecordedActivity(
  toolName: string,
  access: 'read' | 'write',
): void {
  if (process.env.NODE_ENV !== 'test' || access !== 'write') {
    return
  }

  const actor = getActorContext()
  if (actor?.recordedActivity || actor?.activityGuardExemptReason) {
    return
  }

  if (mcpExceptionTools.has(toolName) || deferredMcpTools.has(toolName)) {
    return
  }

  const error = new UnrecordedActivityError(
    `MCP write tool "${toolName}" succeeded without recording an Activity event. ` +
      `Call recordActivity() or withActivityScope(), or add an explicit exception to MCP_WRITE_TOOL_EXCEPTIONS with a reason.`,
  )
  const capture = mcpGuardCaptureStorage.getStore()
  if (capture) {
    capture.violation = error
  }
  throw error
}
