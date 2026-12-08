import { desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { controlBatch, controlDefinition, strain, unit } from '../../../db/schema'
import { parseControlProperties } from '../../control-properties'
import {
  buildControlInventoryCountSubqueries,
  controlInventoryCountSelectFields,
  type BatchGroupedSubqueries,
} from '../../controls/control-inventory-counts'
import {
  collectAuditUserIds,
  formatUserAttributionName,
  loadUserAttributions,
} from '../../user-attribution'
import { resolveControlDefinitionByName } from '../name-resolvers'
import { defineMcpTool, jsonToolResult } from '../types'

const DEFAULT_PAGE_LIMIT = 25
const MAX_PAGE_LIMIT = 50

const findControlBatchesInputSchema = z.object({
  query: z
    .string()
    .optional()
    .describe('Optional case-insensitive substring matching Control batch name or definition name.'),
  definitionName: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional exact Control definition name (resolved case-insensitively; fails with closest matches if unknown).',
    ),
  controlType: z
    .string()
    .min(1)
    .optional()
    .describe('Optional control type filter (e.g. "blood", "plasma").'),
  batchDate: z
    .string()
    .min(1)
    .optional()
    .describe('Optional exact batch production date filter (YYYY-MM-DD).'),
  batchDateFrom: z
    .string()
    .min(1)
    .optional()
    .describe('Optional inclusive production date lower bound (YYYY-MM-DD).'),
  batchDateTo: z
    .string()
    .min(1)
    .optional()
    .describe('Optional inclusive production date upper bound (YYYY-MM-DD).'),
  page: z.number().int().min(1).default(1).describe('1-based page number (default 1).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_LIMIT)
    .default(DEFAULT_PAGE_LIMIT)
    .describe(`Page size (default ${DEFAULT_PAGE_LIMIT}, max ${MAX_PAGE_LIMIT}).`),
})

const findControlBatchesOutputSchema = z.object({
  batches: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      definitionName: z.string().optional(),
      controlType: z.string().optional(),
      productionDate: z.string().optional(),
      strains: z.array(
        z.object({
          name: z.string(),
          percentage: z.number().optional(),
        }),
      ),
      targetDensity: z.number().optional(),
      targetDensityUnit: z.string().optional(),
      properties: z.record(z.string(), z.unknown()).optional(),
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

export const findControlBatchesTool = defineMcpTool({
  name: 'find_control_batches',
  title: 'Find Control Batches',
  description:
    'Find SampleDB Control batches filtered by Control definition name, production/batch date (exact or range), controlType, or name substring. Returns definition metadata (strains, targetDensity, unit), batch properties, on-site inventory counts, and Record authorship.',
  access: 'read',
  inputSchema: findControlBatchesInputSchema,
  outputSchema: findControlBatchesOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const resolvedDefinition =
      args.definitionName !== undefined
        ? await resolveControlDefinitionByName(ctx.db, args.definitionName)
        : undefined

    const inventoryCounts = buildControlInventoryCountSubqueries(ctx.db, {
      groupBy: 'batch',
      countScope: 'in_stock',
    }) as BatchGroupedSubqueries
    const countFields = controlInventoryCountSelectFields(inventoryCounts)

    const [allStrains, allUnits, rows] = await Promise.all([
      ctx.db.select({ id: strain.id, name: strain.name }).from(strain),
      ctx.db.select({ id: unit.id, symbol: unit.symbol }).from(unit),
      ctx.db
        .select({
          id: controlBatch.id,
          controlDefinitionId: controlBatch.controlDefinitionId,
          name: controlBatch.name,
          productionDate: controlBatch.productionDate,
          batchProperties: controlBatch.properties,
          created: controlBatch.created,
          lastUpdated: controlBatch.lastUpdated,
          createdBy: controlBatch.createdBy,
          updatedBy: controlBatch.updatedBy,
          definitionName: controlDefinition.name,
          controlType: controlDefinition.controlType,
          definitionProperties: controlDefinition.properties,
          ...countFields,
        })
        .from(controlBatch)
        .leftJoin(controlDefinition, eq(controlBatch.controlDefinitionId, controlDefinition.id))
        .leftJoin(
          inventoryCounts.specimenCounts,
          eq(controlBatch.id, inventoryCounts.specimenCounts.batchId),
        )
        .leftJoin(
          inventoryCounts.spotCounts,
          eq(controlBatch.id, inventoryCounts.spotCounts.batchId),
        )
        .leftJoin(
          inventoryCounts.micronixCounts,
          eq(controlBatch.id, inventoryCounts.micronixCounts.batchId),
        )
        .leftJoin(
          inventoryCounts.cryovialCounts,
          eq(controlBatch.id, inventoryCounts.cryovialCounts.batchId),
        )
        .leftJoin(
          inventoryCounts.staticWellCounts,
          eq(controlBatch.id, inventoryCounts.staticWellCounts.batchId),
        )
        .leftJoin(
          inventoryCounts.tubeCounts,
          eq(controlBatch.id, inventoryCounts.tubeCounts.batchId),
        )
        .orderBy(desc(controlBatch.productionDate), desc(controlBatch.created)),
    ])

    const queryLower = args.query?.trim().toLowerCase()
    const typeLower = args.controlType?.trim().toLowerCase()
    const exactDate = args.batchDate?.trim()
    const dateFrom = args.batchDateFrom?.trim()
    const dateTo = args.batchDateTo?.trim()

    const filtered = rows.filter((row) => {
      if (resolvedDefinition && row.controlDefinitionId !== resolvedDefinition.id) return false
      if (typeLower && (row.controlType ?? '').toLowerCase() !== typeLower) return false
      if (exactDate && (row.productionDate ?? '') !== exactDate) return false
      if (dateFrom && (!row.productionDate || row.productionDate < dateFrom)) return false
      if (dateTo && (!row.productionDate || row.productionDate > dateTo)) return false
      if (queryLower) {
        const matchesBatch = row.name.toLowerCase().includes(queryLower)
        const matchesDef = (row.definitionName ?? '').toLowerCase().includes(queryLower)
        if (!matchesBatch && !matchesDef) return false
      }
      return true
    })

    const total = filtered.length
    const limit = Math.min(Math.max(1, args.limit), MAX_PAGE_LIMIT)
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const page = Math.max(1, args.page)
    const slice = filtered.slice((page - 1) * limit, page * limit)

    const strainMap = new Map(allStrains.map((s) => [s.id, { name: s.name }]))
    const unitById = new Map(allUnits.map((u) => [u.id, u.symbol]))
    const userMap = await loadUserAttributions(ctx.db, collectAuditUserIds(slice))

    const batches = slice.map((row) => {
      const parsed = parseControlProperties(row.definitionProperties, strainMap)
      const targetDensityUnit =
        parsed.unitSymbol ??
        (parsed.targetDensityUnitId != null ? unitById.get(parsed.targetDensityUnitId) : undefined)
      const createdBy = formatUserAttributionName(
        row.createdBy != null ? userMap.get(row.createdBy) : undefined,
      )
      const updatedBy = formatUserAttributionName(
        row.updatedBy != null ? userMap.get(row.updatedBy) : undefined,
      )
      const batchProps =
        row.batchProperties &&
        typeof row.batchProperties === 'object' &&
        !Array.isArray(row.batchProperties) &&
        Object.keys(row.batchProperties as Record<string, unknown>).length > 0
          ? (row.batchProperties as Record<string, unknown>)
          : undefined

      return {
        id: row.id,
        name: row.name,
        ...(row.definitionName ? { definitionName: row.definitionName } : {}),
        ...(row.controlType ? { controlType: row.controlType } : {}),
        ...(row.productionDate ? { productionDate: row.productionDate } : {}),
        strains: parsed.strains.map((s) => ({
          name: s.name,
          ...(s.percentage !== undefined ? { percentage: s.percentage } : {}),
        })),
        ...(parsed.targetDensity !== undefined ? { targetDensity: parsed.targetDensity } : {}),
        ...(targetDensityUnit ? { targetDensityUnit } : {}),
        ...(batchProps ? { properties: batchProps } : {}),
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
      batches,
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
