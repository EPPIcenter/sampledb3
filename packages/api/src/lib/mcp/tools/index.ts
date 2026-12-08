import type { CallToolResult, McpServer, ToolAnnotations } from '@modelcontextprotocol/server'
import {
  CollectionDeleteBlockedError,
  ConflictError,
  ExpectedNotFoundError,
  NotFoundError,
  PayloadTooLargeError,
  RouteError,
  UnauthorizedError,
  ValidationError,
} from '../../error-handler'
import { logBackendError } from '../../error-logger'
import { logError as logObservabilityError, logInfo } from '../../observability'
import { runWithActorContext } from '../../activity/context'
import {
  UnrecordedActivityError,
  assertMcpWriteToolRecordedActivity,
} from '../../activity/guard'
import { UnknownNameError } from '../name-resolvers'
import type { McpConnectionContext, McpToolDefinition } from '../types'
import { applyChangesTool } from './apply-changes'
import { countContainersTool } from './count-containers'
import { createLocationTool } from './create-location'
import { describeImportFormatTool } from './describe-import-format'
import { exportContainersTool } from './export-containers'
import { exportInventoryTool } from './export-inventory'
import { exportSpecimensTool } from './export-specimens'
import { findCollectionsTool } from './find-collections'
import { findControlBatchesTool } from './find-control-batches'
import { getContainerTool } from './get-container'
import { importTool } from './import'
import { listActivityTool } from './list-activity'
import { listControlDefinitionsTool } from './list-control-definitions'
import { listExportColumnsTool } from './list-export-columns'
import { listLocationsTool } from './list-locations'
import { listReferenceDataTool } from './list-reference-data'
import { listStudiesTool } from './list-studies'
import { previewContainersTool } from './preview-containers'
import { proposeChangesTool } from './propose-changes'
import { queryViewsTool } from './query-views'
import { reconcileCollectionTool } from './reconcile-collection'
import { searchTool } from './search'
import { startImportTool } from './start-import'
import { uploadFilterFileTool } from './upload-filter-file'
import { validateImportTool } from './validate-import'
import { whoamiTool } from './whoami'

/**
 * Default tools registered on the SampleDB MCP endpoint.
 */
export function getDefaultMcpTools(): readonly McpToolDefinition[] {
  return [
    whoamiTool,
    listStudiesTool,
    listReferenceDataTool,
    listLocationsTool,
    findCollectionsTool,
    findControlBatchesTool,
    listControlDefinitionsTool,
    getContainerTool,
    searchTool,
    listActivityTool,
    listExportColumnsTool,
    countContainersTool,
    previewContainersTool,
    reconcileCollectionTool,
    queryViewsTool,
    uploadFilterFileTool,
    exportContainersTool,
    exportSpecimensTool,
    exportInventoryTool,
    describeImportFormatTool,
    startImportTool,
    validateImportTool,
    importTool,
    createLocationTool,
    proposeChangesTool,
    applyChangesTool,
  ]
}

function isClientFacingToolError(error: unknown): error is Error {
  return (
    error instanceof ValidationError ||
    error instanceof ConflictError ||
    error instanceof NotFoundError ||
    error instanceof ExpectedNotFoundError ||
    error instanceof PayloadTooLargeError ||
    error instanceof CollectionDeleteBlockedError ||
    error instanceof UnauthorizedError ||
    (error instanceof RouteError && error.status < 500)
  )
}

type McpToolOutcome = 'ok' | 'rejected' | 'unknown_name' | 'forbidden' | 'failed'

const SAFE_TOP_LEVEL_COUNT_KEYS = [
  'rowCount',
  'count',
  'total',
  'totalProblems',
  'skippedSubjectsCount',
  'failedSubjectsCount',
  'createdCount',
] as const

const SAFE_SUMMARY_COUNT_KEYS = [
  'subjectsCreated',
  'subjectsUpdated',
  'specimensCreated',
  'specimensReused',
  'containersCreated',
  'returned',
] as const

function extractToolResultCounts(result: CallToolResult): Record<string, number> {
  const counts: Record<string, number> = {}
  const structured = result.structuredContent
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) {
    return counts
  }
  const record = structured as Record<string, unknown>
  for (const key of SAFE_TOP_LEVEL_COUNT_KEYS) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      counts[key] = value
    }
  }
  const summary = record.summary
  if (summary && typeof summary === 'object' && !Array.isArray(summary)) {
    const summaryRecord = summary as Record<string, unknown>
    for (const key of SAFE_SUMMARY_COUNT_KEYS) {
      const value = summaryRecord[key]
      if (typeof value === 'number' && Number.isFinite(value)) {
        counts[key] = value
      }
    }
    if (
      !('total' in counts) &&
      typeof summaryRecord.total === 'number' &&
      Number.isFinite(summaryRecord.total)
    ) {
      counts.total = summaryRecord.total
    }
    if (Array.isArray(summaryRecord.collectionsCreated)) {
      counts.collectionsCreated = summaryRecord.collectionsCreated.length
    }
  }
  return counts
}

function logToolCall(
  toolName: string,
  outcome: McpToolOutcome,
  startedAt: number,
  ctx: McpConnectionContext,
  counts: Record<string, number> = {},
): void {
  logInfo('MCP tool call', {
    tool: toolName,
    outcome,
    durationMs: Date.now() - startedAt,
    userId: ctx.user.id,
    connectedAppId: ctx.connection.id,
    requestId: ctx.requestId,
    ...counts,
  })
}

async function runToolHandler(
  tool: McpToolDefinition,
  args: unknown,
  ctx: McpConnectionContext,
): Promise<CallToolResult> {
  const startedAt = Date.now()
  if (tool.access === 'write' && !ctx.canWrite) {
    logToolCall(tool.name, 'forbidden', startedAt, ctx)
    return {
      content: [{ type: 'text', text: 'Forbidden: writing tools require member access.' }],
      isError: true,
    }
  }
  return runWithActorContext(
    {
      actorType: 'user',
      userId: ctx.user.id,
      actorName: ctx.user.name,
      actorRole: ctx.effectiveRole,
      channel: 'mcp',
      connectedAppId: ctx.connection.id,
      connectedAppName: ctx.connection.clientName,
      requestId: ctx.requestId,
    },
    async () => {
      try {
        const result = await tool.handler(args as never, ctx)
        const outcome: McpToolOutcome = result.isError ? 'rejected' : 'ok'
        if (outcome === 'ok') {
          assertMcpWriteToolRecordedActivity(tool.name, tool.access)
        }
        logToolCall(
          tool.name,
          outcome,
          startedAt,
          ctx,
          outcome === 'ok' ? extractToolResultCounts(result) : {},
        )
        return result
      } catch (error) {
        if (error instanceof UnrecordedActivityError) {
          throw error
        }
        if (error instanceof UnknownNameError) {
          logToolCall(tool.name, 'unknown_name', startedAt, ctx)
          return error.toToolResult()
        }
        if (isClientFacingToolError(error)) {
          logToolCall(tool.name, 'rejected', startedAt, ctx)
          return {
            isError: true,
            content: [{ type: 'text', text: error.message }],
          }
        }

        const underlying =
          error instanceof RouteError && error.cause !== undefined ? error.cause : error
        const errObj = underlying instanceof Error ? underlying : new Error(String(underlying))
        logObservabilityError('MCP tool failed', errObj, {
          tool: tool.name,
          userId: ctx.user.id,
          connectedAppId: ctx.connection.id,
          requestId: ctx.requestId,
        })
        await logBackendError(ctx.db, errObj, {
          userId: ctx.user.id,
          requestId: ctx.requestId,
          url: '/api/mcp',
          additionalContext: {
            tool: tool.name,
            connectedAppId: ctx.connection.id,
          },
        })
        logToolCall(tool.name, 'failed', startedAt, ctx)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Something went wrong running ${tool.name}. Reference: ${ctx.requestId}.`,
            },
          ],
        }
      }
    },
  )
}

/**
 * Register every allowed tool on a per-request McpServer.
 * Writing tools are registered only when ctx.canWrite is true (member or admin user, capped at member).
 */
export function registerMcpToolsForConnection(
  server: McpServer,
  tools: readonly McpToolDefinition[],
  ctx: McpConnectionContext,
): void {
  for (const tool of tools) {
    if (tool.access === 'write' && !ctx.canWrite) {
      continue
    }

    const annotations: ToolAnnotations | undefined =
      tool.access === 'read'
        ? { readOnlyHint: true, ...tool.annotations }
        : tool.annotations

    const baseConfig = {
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      description: tool.description,
      ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(tool._meta !== undefined ? { _meta: tool._meta } : {}),
    }

    if (tool.inputSchema !== undefined) {
      server.registerTool(
        tool.name,
        {
          ...baseConfig,
          inputSchema: tool.inputSchema,
        },
        (args) => runToolHandler(tool, args, ctx),
      )
    } else {
      server.registerTool(tool.name, baseConfig, () =>
        runToolHandler(tool, {} as Record<string, never>, ctx),
      )
    }
  }
}
