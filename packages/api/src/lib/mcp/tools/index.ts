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
import { logError as logObservabilityError } from '../../observability'
import { UnknownNameError } from '../name-resolvers'
import type { McpConnectionContext, McpToolDefinition } from '../types'
import { countContainersTool } from './count-containers'
import { createLocationTool } from './create-location'
import { describeImportFormatTool } from './describe-import-format'
import { exportContainersTool } from './export-containers'
import { exportInventoryTool } from './export-inventory'
import { exportSpecimensTool } from './export-specimens'
import { findCollectionsTool } from './find-collections'
import { importTool } from './import'
import { listExportColumnsTool } from './list-export-columns'
import { listLocationsTool } from './list-locations'
import { listReferenceDataTool } from './list-reference-data'
import { listStudiesTool } from './list-studies'
import { previewContainersTool } from './preview-containers'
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
    searchTool,
    listExportColumnsTool,
    countContainersTool,
    previewContainersTool,
    uploadFilterFileTool,
    exportContainersTool,
    exportSpecimensTool,
    exportInventoryTool,
    describeImportFormatTool,
    startImportTool,
    validateImportTool,
    importTool,
    createLocationTool,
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

async function runToolHandler(
  tool: McpToolDefinition,
  args: unknown,
  ctx: McpConnectionContext,
): Promise<CallToolResult> {
  if (tool.access === 'write' && !ctx.canWrite) {
    return {
      content: [{ type: 'text', text: 'Forbidden: writing tools require member access.' }],
      isError: true,
    }
  }
  try {
    return await tool.handler(args as never, ctx)
  } catch (error) {
    if (error instanceof UnknownNameError) {
      return error.toToolResult()
    }
    if (isClientFacingToolError(error)) {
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
