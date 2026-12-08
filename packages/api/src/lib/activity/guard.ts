/**
 * Test-mode coverage guards for HTTP write routes and MCP `write` tools (#166, #169, #174).
 *
 * When `NODE_ENV === 'test'`:
 * - Every successful (2xx) POST/PUT/PATCH/DELETE HTTP route must record an Activity event
 *   unless listed in `ACTIVITY_GUARD_EXCEPTIONS` (permanent, with reason) or explicitly
 *   exempted per request via `exemptCurrentRequestFromActivityGuard`.
 * - Every successful (`!result.isError`) MCP tool marked `access: 'write'` must record an
 *   Activity event unless listed in `MCP_WRITE_TOOL_EXCEPTIONS` or exempted per request.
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
    path: '/api/containers/archive/preview',
    reason: 'Non-mutating bulk archive preview: reads which Containers would be archived or skipped (ADR 0015)',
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

  // OAuth 2.1 protocol endpoints that do not represent user-facing Connected app lifecycle events
  {
    method: 'POST',
    path: '/api/oauth/register',
    reason: 'OAuth 2.1 Dynamic Client Registration creates unattached public client metadata; Connected app events are recorded on user approval/denial',
  },
  {
    method: 'POST',
    path: '/api/oauth/token',
    reason: 'OAuth 2.1 token exchange and routine refresh rotation; approval is recorded at /api/oauth/authorize and refresh token reuse records connected_app.refresh_reused',
  },

  // Read-only server-to-server integration endpoints (ADR 0014)
  {
    method: 'POST',
    path: '/api/integrations/v1/auth/verify',
    reason: 'Read-only credential verification without creating a session (failed attempts record auth.login_failed)',
  },
  {
    method: 'POST',
    path: '/api/integrations/v1/containers/resolve',
    reason: 'Read-only batch Container lookup (reads are never recorded per ADR 0013)',
  },
  {
    method: 'POST',
    path: '/api/integrations/v1/provenance/lookup',
    reason: 'Read-only batch provenance lookup (reads are never recorded per ADR 0013)',
  },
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
  {
    tool: 'propose_changes',
    reason: 'Staging-only tool: validates typed operations and persists a change plan without mutating operational data',
  },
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
const mcpExceptionTools = new Set(MCP_WRITE_TOOL_EXCEPTIONS.map((entry) => entry.tool))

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
  if (exceptionRouteKeys.has(key)) {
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
 * and the tool is not on `MCP_WRITE_TOOL_EXCEPTIONS`.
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

  if (mcpExceptionTools.has(toolName)) {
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
