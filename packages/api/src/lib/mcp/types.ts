import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server'
import type { z } from 'zod'
import type { Database } from '../../db/client'

export type McpEffectiveRole = 'viewer' | 'member'

export type McpToolAccess = 'read' | 'write'

/**
 * Claude Code MCP tool metadata that forces an interactive permission prompt on every call,
 * overriding allow rules and bypass/auto permission modes.
 */
export const REQUIRE_USER_INTERACTION_META = {
  'anthropic/requiresUserInteraction': true,
} as const

export interface McpConnectionContext {
  db: Database
  connection: {
    id: string
    clientId: string
    clientName: string
  }
  user: {
    id: number
    email: string
    username: string | null
    name: string
    role: 'admin' | 'member' | 'viewer'
  }
  effectiveRole: McpEffectiveRole
  canWrite: boolean
  instance: {
    name: string
    version: string
    buildId: string
  }
  /** Configured public origin for building transfer links, or null if unset in production. */
  publicOrigin: string | null
  /** Directory holding staged transfer files beside the operational database file. */
  stagingDir: string
  /** Configured maximum upload size in bytes for transfer links. */
  maxUploadBytes: number
  /** Current clock (injectable for deterministic expiry tests). */
  now: () => Date
  /** Request ID from the enclosing HTTP request (for error references and structured logs). */
  requestId: string
}

export interface McpToolDefinition<
  TInput extends z.ZodTypeAny | undefined = z.ZodTypeAny | undefined,
> {
  name: string
  title?: string
  description: string
  /** Every MCP tool must explicitly declare whether it reads or writes. */
  access: McpToolAccess
  inputSchema?: TInput
  outputSchema?: z.ZodTypeAny
  annotations?: ToolAnnotations
  _meta?: Record<string, unknown>
  handler: (
    args: TInput extends z.ZodTypeAny ? z.infer<TInput> : Record<string, never>,
    ctx: McpConnectionContext,
  ) => Promise<CallToolResult> | CallToolResult
}

/**
 * Helper to define a type-safe MCP tool with explicit read/write access declaration.
 */
export function defineMcpTool<
  TInput extends z.ZodTypeAny | undefined = undefined,
>(definition: McpToolDefinition<TInput>): McpToolDefinition<TInput> {
  return definition
}

/**
 * Format a structured JSON payload as an MCP tool result with matching text and structuredContent.
 */
export function jsonToolResult(payload: object): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>,
  }
}
