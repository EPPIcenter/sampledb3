import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { controlBatch, controlDefinition, strain, unit } from '../../../db/schema'
import { parseControlProperties } from '../../control-properties'
import {
  buildControlInventoryCountSubqueries,
  controlInventoryCountSelectFields,
  type DefinitionGroupedSubqueries,
} from '../../controls/control-inventory-counts'
import {
  collectAuditUserIds,
  formatUserAttributionName,
  loadUserAttributions,
} from '../../user-attribution'
import { defineMcpTool, jsonToolResult } from '../types'

const DEFAULT_PAGE_LIMIT = 25
const MAX_PAGE_LIMIT = 50

const listControlDefinitionsInputSchema = z.object({
  query: z
    .string()
    .optional()
    .describe('Optional case-insensitive substring matching Control definition name.'),
  controlType: z
    .string()
    .min(1)
    .optional()
    .describe('Optional control type filter (e.g. "blood", "plasma").'),
  page: z.number().int().min(1).default(1).describe('1-based page number (default 1).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_LIMIT)
    .default(DEFAULT_PAGE_LIMIT)
    .describe(`Page size (default ${DEFAULT_PAGE_LIMIT}, max ${MAX_PAGE_LIMIT}).`),
})

const controlStrainSchema = z.object({
  name: z.string(),
  percentage: z.number().optional(),
})

const listControlDefinitionsOutputSchema = z.object({
  definitions: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      controlType: z.string(),
      strains: z.array(controlStrainSchema),
      targetDensity: z.number().optional(),
      targetDensityUnit: z.string().optional(),
      batchCount: z.number().int(),
      specimenCount: z.number().int(),
      micronixCount: z.number().int(),
      cryovialCount: z.number().int(),
      spotCount: z.number().int(),
      staticWellCount: z.number().int(),
      created: z.string().optional(),
      lastUpdated: z.string().optional(),
      createdBy: z.string().optional(),
      updatedBy: z.string().optional(),
    }),
  ),
  pagination: z.object({
    page: z.number().int(),
    limit: z.number().int(),
    total: z.number().int(),
    totalPages: z.number().int(),
    hasMore: z.boolean(),
  }),
})

export const listControlDefinitionsTool = defineMcpTool({
  name: 'list_control_definitions',
  title: 'List Control Definitions',
  description:
    'List SampleDB Control definitions (such as blood/strain-mixture control templates and other QC control types) with strain composition, target density, batch counts, and on-site inventory counts. Filter optionally by name substring or controlType.',
  access: 'read',
  inputSchema: listControlDefinitionsInputSchema,
  outputSchema: listControlDefinitionsOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const batchCountSubquery = ctx.db
      .select({
        definitionId: controlBatch.controlDefinitionId,
        count: sql<number>`count(*)`.as('batch_count'),
      })
      .from(controlBatch)
      .groupBy(controlBatch.controlDefinitionId)
      .as('batch_counts')

    const inventoryCounts = buildControlInventoryCountSubqueries(ctx.db, {
      groupBy: 'definition',
      countScope: 'in_stock',
    }) as DefinitionGroupedSubqueries
    const countFields = controlInventoryCountSelectFields(inventoryCounts)

    const [allStrains, allUnits, rows] = await Promise.all([
      ctx.db.select({ id: strain.id, name: strain.name }).from(strain),
      ctx.db.select({ id: unit.id, symbol: unit.symbol }).from(unit),
      ctx.db
        .select({
          id: controlDefinition.id,
          name: controlDefinition.name,
          controlType: controlDefinition.controlType,
          properties: controlDefinition.properties,
          created: controlDefinition.created,
          lastUpdated: controlDefinition.lastUpdated,
          createdBy: controlDefinition.createdBy,
          updatedBy: controlDefinition.updatedBy,
          batchCount: sql<number>`COALESCE(${batchCountSubquery.count}, 0)`,
          ...countFields,
        })
        .from(controlDefinition)
        .leftJoin(batchCountSubquery, eq(controlDefinition.id, batchCountSubquery.definitionId))
        .leftJoin(
          inventoryCounts.specimenCounts,
          eq(controlDefinition.id, inventoryCounts.specimenCounts.definitionId),
        )
        .leftJoin(
          inventoryCounts.spotCounts,
          eq(controlDefinition.id, inventoryCounts.spotCounts.definitionId),
        )
        .leftJoin(
          inventoryCounts.micronixCounts,
          eq(controlDefinition.id, inventoryCounts.micronixCounts.definitionId),
        )
        .leftJoin(
          inventoryCounts.cryovialCounts,
          eq(controlDefinition.id, inventoryCounts.cryovialCounts.definitionId),
        )
        .leftJoin(
          inventoryCounts.staticWellCounts,
          eq(controlDefinition.id, inventoryCounts.staticWellCounts.definitionId),
        )
        .leftJoin(
          inventoryCounts.tubeCounts,
          eq(controlDefinition.id, inventoryCounts.tubeCounts.definitionId),
        ),
    ])

    const queryLower = args.query?.trim().toLowerCase()
    const typeLower = args.controlType?.trim().toLowerCase()

    const filtered = rows
      .filter((row) => {
        if (typeLower && row.controlType.toLowerCase() !== typeLower) return false
        if (queryLower && !row.name.toLowerCase().includes(queryLower)) return false
        return true
      })
      .sort((a, b) => a.name.localeCompare(b.name))

    const total = filtered.length
    const limit = Math.min(Math.max(1, args.limit), MAX_PAGE_LIMIT)
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const page = Math.max(1, args.page)
    const slice = filtered.slice((page - 1) * limit, page * limit)

    const strainMap = new Map(allStrains.map((s) => [s.id, { name: s.name }]))
    const unitById = new Map(allUnits.map((u) => [u.id, u.symbol]))
    const userMap = await loadUserAttributions(ctx.db, collectAuditUserIds(slice))

    const definitions = slice.map((row) => {
      const parsed = parseControlProperties(row.properties, strainMap)
      const targetDensityUnit =
        parsed.unitSymbol ??
        (parsed.targetDensityUnitId != null ? unitById.get(parsed.targetDensityUnitId) : undefined)
      const createdBy = formatUserAttributionName(
        row.createdBy != null ? userMap.get(row.createdBy) : undefined,
      )
      const updatedBy = formatUserAttributionName(
        row.updatedBy != null ? userMap.get(row.updatedBy) : undefined,
      )
      return {
        id: row.id,
        name: row.name,
        controlType: row.controlType,
        strains: parsed.strains.map((s) => ({
          name: s.name,
          ...(s.percentage !== undefined ? { percentage: s.percentage } : {}),
        })),
        ...(parsed.targetDensity !== undefined ? { targetDensity: parsed.targetDensity } : {}),
        ...(targetDensityUnit ? { targetDensityUnit } : {}),
        batchCount: Number(row.batchCount),
        specimenCount: Number(row.specimenCount),
        micronixCount: Number(row.micronixCount),
        cryovialCount: Number(row.cryovialCount),
        spotCount: Number(row.spotCount),
        staticWellCount: Number(row.staticWellCount),
        ...(row.created ? { created: row.created } : {}),
        ...(row.lastUpdated ? { lastUpdated: row.lastUpdated } : {}),
        ...(createdBy ? { createdBy } : {}),
        ...(updatedBy ? { updatedBy } : {}),
      }
    })

    return jsonToolResult({
      definitions,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasMore: page * limit < total,
      },
    })
  },
})
