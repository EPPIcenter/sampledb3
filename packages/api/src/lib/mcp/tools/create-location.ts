import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../../db/client'
import { storageType, type Location } from '../../../db/schema'
import { ValidationError } from '../../error-handler'
import { createLocationPath } from '../../location-creation'
import { defineMcpTool } from '../types'

/**
 * Claude Code MCP tool metadata that forces an interactive permission prompt on every call,
 * overriding allow rules and bypass/auto permission modes.
 * Confirmed from https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool.
 */
export const REQUIRE_USER_INTERACTION_META = {
  'anthropic/requiresUserInteraction': true,
} as const

export const createLocationInputSchema = z.object({
  path: z
    .string()
    .describe(
      'Full Location path from the root, separated by " → " (also accepts "->" or ">"), e.g. "Freezer 1 → Shelf A → Rack 2 → Box 1".',
    ),
  canContainCollections: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Whether the final Location in the path can directly hold Collections (plates, boxes, bags). Newly created intermediate levels are set to false. Defaults to false.',
    ),
  storageType: z
    .string()
    .optional()
    .describe(
      'Storage type name (e.g. "Freezer", "Room", "Bench"). Required when the root Location does not exist yet; ignored when the root already exists.',
    ),
  description: z
    .string()
    .optional()
    .describe(
      'Optional description for the final Location if it is newly created. Existing Locations are never modified.',
    ),
})

export const locationLevelSchema = z.object({
  id: z.number(),
  parentId: z.number().optional(),
  name: z.string(),
  path: z.string(),
  canContainCollections: z.boolean(),
  storageType: z.string().optional(),
})

export const createLocationOutputSchema = z.object({
  location: locationLevelSchema,
  created: z.array(locationLevelSchema),
  existing: z.array(locationLevelSchema),
})

type LocationLevel = z.infer<typeof locationLevelSchema>

/**
 * Split a Location path string into level names from root to leaf.
 * Ticket #151 adds a shared Location path resolver; this local splitter handles
 * "→", "->", and ">" separators independently until merged.
 */
export function splitLocationPath(rawPath: string): string[] {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    throw new ValidationError('Location path must not be empty.')
  }
  const segments = trimmed.split(/\s*(?:→|->|>)\s*/).map((part) => part.trim())
  if (segments.some((part) => part.length === 0)) {
    throw new ValidationError(
      `Location path "${rawPath}" contains an empty level name. Provide non-empty names separated by " → ".`,
    )
  }
  return segments
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost)
      prev = temp
    }
  }
  return dp[n]!
}

function closestStorageTypeNames(query: string, names: readonly string[], limit = 5): string[] {
  const normalizedQuery = query.toLowerCase()
  return [...names]
    .map((name) => {
      const lower = name.toLowerCase()
      const substringBonus = lower.includes(normalizedQuery) || normalizedQuery.includes(lower) ? -2 : 0
      return {
        name,
        score: levenshteinDistance(normalizedQuery, lower) + substringBonus,
      }
    })
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((entry) => entry.name)
}

async function resolveStorageTypeByName(
  database: Database,
  requestedName: string | undefined,
  rootName: string,
): Promise<string> {
  const allTypes = await database.select().from(storageType).all()
  const availableNames = allTypes.map((st) => st.name).sort((a, b) => a.localeCompare(b))
  const trimmed = requestedName?.trim()

  if (!trimmed) {
    const suffix =
      availableNames.length > 0
        ? ` Available storage types: ${availableNames.join(', ')}.`
        : ' No storage types are configured yet.'
    throw new ValidationError(
      `Storage type is required when creating a new root Location ("${rootName}").${suffix}`,
    )
  }

  const exact = allTypes.find((st) => st.name === trimmed)
  if (exact) {
    return String(exact.id)
  }

  const lower = trimmed.toLowerCase()
  const caseInsensitive = allTypes.find((st) => st.name.toLowerCase() === lower)
  if (caseInsensitive) {
    return String(caseInsensitive.id)
  }

  const suggestions = closestStorageTypeNames(trimmed, availableNames)
  const suffix =
    suggestions.length > 0
      ? ` Closest matches: ${suggestions.join(', ')}.`
      : ' No storage types are configured yet.'
  throw new ValidationError(`Unknown storage type "${trimmed}".${suffix}`)
}

async function loadStorageTypeNameMap(
  database: Database,
  rows: readonly Location[],
): Promise<Map<string, string>> {
  const rootStorageTypeIds = [...new Set(rows.map((r) => r.storageTypeId).filter(Boolean) as string[])]
  const map = new Map<string, string>()
  for (const idStr of rootStorageTypeIds) {
    const numericId = Number.parseInt(idStr, 10)
    if (Number.isNaN(numericId)) continue
    const row = await database
      .select({ id: storageType.id, name: storageType.name })
      .from(storageType)
      .where(eq(storageType.id, numericId))
      .get()
    if (row) {
      map.set(String(row.id), row.name)
    }
  }
  return map
}

function toLocationLevel(
  row: Location,
  fallbackPath: string,
  storageTypeNames: ReadonlyMap<string, string>,
): LocationLevel {
  const storageTypeName = row.storageTypeId ? storageTypeNames.get(row.storageTypeId) : undefined
  return {
    id: row.id,
    ...(row.parentId !== null ? { parentId: row.parentId } : {}),
    name: row.name,
    path: row.path ?? fallbackPath,
    canContainCollections: row.canContainCollections,
    ...(storageTypeName !== undefined ? { storageType: storageTypeName } : {}),
  }
}

export const createLocationTool = defineMcpTool({
  name: 'create_location',
  title: 'Create Location',
  description:
    'Create missing Location levels along a full path from the root in one transaction, leaving existing levels untouched. Requires storageType when the root Location is new.',
  access: 'write',
  inputSchema: createLocationInputSchema,
  outputSchema: createLocationOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  _meta: REQUIRE_USER_INTERACTION_META,
  handler: async (args, ctx) => {
    try {
      const segments = splitLocationPath(args.path)
      const result = await createLocationPath(ctx.db, {
        segments,
        canContainCollections: args.canContainCollections,
        storageTypeId: (txDb, rootName) =>
          resolveStorageTypeByName(txDb, args.storageType, rootName),
        description: args.description,
        createdBy: ctx.user.id,
      })

      const allLevels = [...result.existing, ...result.created]
      const storageTypeNames = await loadStorageTypeNameMap(ctx.db, allLevels)

      const walkedNames: string[] = []
      const pathById = new Map<number, string>()
      for (const level of allLevels) {
        walkedNames.push(level.name)
        pathById.set(level.id, walkedNames.join(' → '))
      }

      const existing = result.existing.map((row) =>
        toLocationLevel(row, pathById.get(row.id) ?? row.name, storageTypeNames),
      )
      const created = result.created.map((row) =>
        toLocationLevel(row, pathById.get(row.id) ?? row.name, storageTypeNames),
      )
      const finalLocation = toLocationLevel(
        result.location,
        pathById.get(result.location.id) ?? result.location.name,
        storageTypeNames,
      )

      const payload: z.infer<typeof createLocationOutputSchema> = {
        location: finalLocation,
        created,
        existing,
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload, null, 2),
          },
        ],
        structuredContent: payload,
      }
    } catch (error) {
      if (error instanceof ValidationError) {
        return {
          content: [{ type: 'text', text: error.message }],
          isError: true,
        }
      }
      throw error
    }
  },
})
