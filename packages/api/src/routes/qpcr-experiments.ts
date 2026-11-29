import { Hono } from 'hono'
import type { Database } from '../db/client'
import {
  qpcrExperiment,
  qpcrExperimentTarget,
  qpcrExperimentWell,
  qpcrRun,
  qpcrWellResult,
  qpcrAmplificationData,
  specimen,
  controlBatch,
  controlDefinition,
  storageContainer,
} from '../db/schema'
import { eq, inArray, sql, asc, desc } from 'drizzle-orm'
import { resolveSpecimenSources, type SpecimenSource } from '../lib/specimens/provenance'
import { parseBioradCsv, parseQuantStudioXls } from '../lib/qpcr-result-parse'
import { z } from 'zod'
import { handleRouteError } from '../lib/error-handler'
import { logError, type ErrorLogContext } from '../lib/error-logger'
import { logError as logObservabilityError } from '../lib/observability'
import { createAuthMiddleware, createMemberMiddleware } from '../middleware/auth'
import { validateLimit } from '../lib/constants'
import { getScannerConfigurationById } from '../lib/settings'
import type { ScannerConfiguration } from '../lib/settings'
import { resolveMicronixBarcodesToContainers } from '../lib/export/query'
import { normalizeWellPosition, parsePlateCSV, validateWellPosition } from '../lib/plate-csv'
import { utcNow } from '../lib/datetime'
import { requireParam } from '../lib/common-validators'
import { stripRawAuditColumns } from '../lib/user-attribution'
import { withWriteTransaction } from '../db/write-transaction'
import { recordQpcrResults } from '../lib/qpcr-results-write'
import { serializeCsv, type CsvCellValue, type CSVExportOptions } from '@sampledb/contract'
import {
  buildFieldChanges,
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
  type ActivityTarget,
} from '../lib/activity'

/**
 * Attach the Source (subject vs control provenance) to each well, resolving
 * all wells' specimens in one batched lookup.
 */
async function attachWellSources<W extends { specimenId: number | null }>(
  database: Database,
  wells: W[],
): Promise<Array<W & { source: SpecimenSource | null }>> {
  const specimenIds = wells.map((w) => w.specimenId).filter((value): value is number => value != null)
  const sources = await resolveSpecimenSources(database, specimenIds)
  return wells.map((w) => ({
    ...w,
    source: w.specimenId != null ? sources.get(w.specimenId) ?? null : null,
  }))
}

const ROWS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']

/**
 * Instrument software imports the template, so it keeps its plain LF layout with no BOM and no
 * formula neutralizing; fields are still quoted, and a missing value is written empty.
 */
const TEMPLATE_CSV_OPTIONS: CSVExportOptions = { bom: false, lineEnding: 'lf' }
const COLS = 12

export function createQpcrExperimentsRoutes(database: Database): Hono {
  const qpcr = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)

  const createSchema = z.object({
    name: z.string().optional().nullable(),
    templateFormat: z.enum(['biorad', 'quant_studio']),
    standardLayout: z.record(z.string(), z.unknown()).optional().nullable(),
  })

  const targetSchema = z.object({
    targetName: z.string(),
    fluorophore: z.string().optional().nullable(),
    reporter: z.string().optional().nullable(),
  })
  const updateSchema = z.object({
    name: z.string().optional().nullable(),
    standardLayout: z.record(z.string(), z.unknown()).optional().nullable(),
    status: z.enum(['setup', 'in_progress', 'results_uploaded']).optional(),
    targets: z.array(targetSchema).optional(),
    instrumentType: z.string().optional().nullable(),
  })

  // GET / - List experiments (with well count, run count, last run date per experiment). Optional limit, ordered by lastUpdated desc.
  qpcr.get('/', authMiddleware, async (c) => {
    try {
      const statusFilter = c.req.query('status')
      const limitParam = c.req.query('limit')
      const limit =
        limitParam !== undefined && limitParam !== ''
          ? await validateLimit(database, limitParam)
          : undefined

      const baseQuery = statusFilter
        ? database
            .select()
            .from(qpcrExperiment)
            .where(eq(qpcrExperiment.status, statusFilter))
        : database.select().from(qpcrExperiment)
      const orderedQuery = baseQuery.orderBy(desc(qpcrExperiment.lastUpdated))
      const rows =
        limit !== undefined ? await orderedQuery.limit(limit) : await orderedQuery

      const experimentIds = rows.map((r) => r.id)
      if (experimentIds.length === 0) {
        return c.json({ experiments: [] })
      }

      const wellCounts = await database
        .select({
          qpcrExperimentId: qpcrExperimentWell.qpcrExperimentId,
          wellCount: sql<number>`count(*)`.as('well_count'),
        })
        .from(qpcrExperimentWell)
        .where(inArray(qpcrExperimentWell.qpcrExperimentId, experimentIds))
        .groupBy(qpcrExperimentWell.qpcrExperimentId)

      const runStats = await database
        .select({
          qpcrExperimentId: qpcrRun.qpcrExperimentId,
          runCount: sql<number>`count(*)`.as('run_count'),
          lastRunAt: sql<string | null>`max(${qpcrRun.created})`.as('last_run_at'),
        })
        .from(qpcrRun)
        .where(inArray(qpcrRun.qpcrExperimentId, experimentIds))
        .groupBy(qpcrRun.qpcrExperimentId)

      const wellCountByExp = new Map(wellCounts.map((w) => [w.qpcrExperimentId, w.wellCount]))
      const runStatsByExp = new Map(
        runStats.map((r) => [r.qpcrExperimentId, { runCount: r.runCount, lastRunAt: r.lastRunAt }])
      )

      const targetsByExp = new Map<number, { id: number; targetName: string; fluorophore: string | null; reporter: string | null; sortOrder: number }[]>()
      const targetsRows = await database
        .select()
        .from(qpcrExperimentTarget)
        .where(inArray(qpcrExperimentTarget.qpcrExperimentId, experimentIds))
        .orderBy(asc(qpcrExperimentTarget.qpcrExperimentId), asc(qpcrExperimentTarget.sortOrder))
      for (const t of targetsRows) {
        const list = targetsByExp.get(t.qpcrExperimentId) ?? []
        list.push({
          id: t.id,
          targetName: t.targetName,
          fluorophore: t.fluorophore,
          reporter: t.reporter,
          sortOrder: t.sortOrder,
        })
        targetsByExp.set(t.qpcrExperimentId, list)
      }

      const experiments = rows.map((row) => {
        const stats = runStatsByExp.get(row.id)
        return {
          ...stripRawAuditColumns(row),
          wellCount: wellCountByExp.get(row.id) ?? 0,
          runCount: stats?.runCount ?? 0,
          lastRunAt: stats?.lastRunAt ?? null,
          targets: targetsByExp.get(row.id) ?? [],
        }
      })

      return c.json({ experiments })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // POST / - Create experiment
  qpcr.post('/', authMiddleware, memberMiddleware, async (c) => {
    try {
      const body = await c.req.json()
      const data = createSchema.parse(body)
      const user = c.get('user') as { id: number } | undefined
      const now = utcNow()
      const inserted = await withWriteTransaction(database, async (tx) => {
        const [created] = await tx
          .insert(qpcrExperiment)
          .values({
            name: data.name ?? null,
            templateFormat: data.templateFormat,
            status: 'setup',
            standardLayout: data.standardLayout ?? null,
            created: now,
            lastUpdated: now,
            createdBy: user?.id ?? null,
            updatedBy: user?.id ?? null,
          })
          .returning()
        await tx.insert(qpcrExperimentTarget).values({
          qpcrExperimentId: created.id,
          targetName: 'varATS',
          fluorophore: 'FAM',
          reporter: 'FAM',
          sortOrder: 0,
        })
        await recordActivity(tx, {
          action: 'qpcr_experiment.created',
          targetType: 'qpcr_experiment',
          targetId: created.id,
          targetLabel: created.name || 'qPCR experiment',
          summary: {
            templateFormat: created.templateFormat,
            status: created.status,
            targetCount: 1,
          },
          targets: [{ entityType: 'qpcr_experiment', entityId: created.id, relation: 'created' }],
        })
        return created
      })
      return c.json(stripRawAuditColumns(inserted), 201)
    } catch (error) {
      if (error instanceof z.ZodError) {
        return c.json({ error: 'Validation error', details: error.issues, errorCode: 'VALIDATION_ERROR' }, 400)
      }
      return handleRouteError(error, c)
    }
  })

  // GET /:id - Detail with wells and resolved source, and targets
  qpcr.get('/:id', authMiddleware, async (c) => {
    try {
      const id = parseInt(requireParam(c, 'id'))
      if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400)
      const exp = await database.select().from(qpcrExperiment).where(eq(qpcrExperiment.id, id)).get()
      if (!exp) return c.json({ error: 'Not found' }, 404)
      const targets = await database
        .select()
        .from(qpcrExperimentTarget)
        .where(eq(qpcrExperimentTarget.qpcrExperimentId, id))
        .orderBy(asc(qpcrExperimentTarget.sortOrder))
      const wells = await database
        .select()
        .from(qpcrExperimentWell)
        .where(eq(qpcrExperimentWell.qpcrExperimentId, id))
      const wellsWithSource = await attachWellSources(database, wells)
      const experimentWithTargets = {
        ...stripRawAuditColumns(exp),
        targets: targets.map((t) => ({
          id: t.id,
          targetName: t.targetName,
          fluorophore: t.fluorophore,
          reporter: t.reporter,
          sortOrder: t.sortOrder,
        })),
      }
      return c.json({ experiment: experimentWithTargets, wells: wellsWithSource })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // DELETE /:id - Delete experiment and all related data (wells, runs, well results, amplification data)
  qpcr.delete('/:id', authMiddleware, memberMiddleware, async (c) => {
    try {
      const id = parseInt(requireParam(c, 'id'))
      if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400)
      const exp = await database.select().from(qpcrExperiment).where(eq(qpcrExperiment.id, id)).get()
      if (!exp) return c.json({ error: 'Not found' }, 404)

      // Subqueries rather than id lists, so an experiment with many runs stays under the parameter limit.
      const deleted = await withWriteTransaction(database, async (tx) => {
        const runsCountRow = await tx
          .select({ count: sql<number>`COUNT(*)`.as('count') })
          .from(qpcrRun)
          .where(eq(qpcrRun.qpcrExperimentId, id))
          .get()
        const wellsCountRow = await tx
          .select({ count: sql<number>`COUNT(*)`.as('count') })
          .from(qpcrExperimentWell)
          .where(eq(qpcrExperimentWell.qpcrExperimentId, id))
          .get()
        const runsDeleted = runsCountRow?.count ?? 0
        const wellsDeleted = wellsCountRow?.count ?? 0

        const runIds = tx
          .select({ id: qpcrRun.id })
          .from(qpcrRun)
          .where(eq(qpcrRun.qpcrExperimentId, id))
        const wellResultIds = tx
          .select({ id: qpcrWellResult.id })
          .from(qpcrWellResult)
          .where(inArray(qpcrWellResult.qpcrRunId, runIds))
        await tx
          .delete(qpcrAmplificationData)
          .where(inArray(qpcrAmplificationData.qpcrWellResultId, wellResultIds))
        await tx.delete(qpcrWellResult).where(inArray(qpcrWellResult.qpcrRunId, runIds))
        await tx.delete(qpcrRun).where(eq(qpcrRun.qpcrExperimentId, id))
        await tx.delete(qpcrExperimentWell).where(eq(qpcrExperimentWell.qpcrExperimentId, id))
        const rows = await tx.delete(qpcrExperiment).where(eq(qpcrExperiment.id, id)).returning()
        if (rows.length > 0) {
          await recordActivity(tx, {
            action: 'qpcr_experiment.deleted',
            targetType: 'qpcr_experiment',
            targetId: id,
            targetLabel: exp.name || 'qPCR experiment',
            summary: {
              status: exp.status,
              runsDeleted,
              wellsDeleted,
            },
            targets: [{ entityType: 'qpcr_experiment', entityId: id, relation: 'deleted' }],
          })
        }
        return rows
      })
      if (deleted.length === 0) {
        return c.json({ error: 'Not found' }, 404)
      }
      return c.body(null, 204)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // PATCH /:id - Update experiment (targets locked when status is results_uploaded)
  qpcr.patch('/:id', authMiddleware, memberMiddleware, async (c) => {
    try {
      const id = parseInt(requireParam(c, 'id'))
      if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400)
      const body = await c.req.json()
      const data = updateSchema.parse(body)
      const exp = await database.select().from(qpcrExperiment).where(eq(qpcrExperiment.id, id)).get()
      if (!exp) return c.json({ error: 'Not found' }, 404)
      if (data.targets !== undefined && exp.status === 'results_uploaded') {
        return c.json(
          { error: 'Targets cannot be changed after results have been imported.', errorCode: 'TARGETS_LOCKED' },
          409
        )
      }
      const user = c.get('user') as { id: number } | undefined
      const updates: Partial<typeof qpcrExperiment.$inferInsert> = {
        lastUpdated: utcNow(),
        updatedBy: user?.id ?? null,
      }
      if (data.name !== undefined) updates.name = data.name
      if (data.standardLayout !== undefined) updates.standardLayout = data.standardLayout
      if (data.status !== undefined) updates.status = data.status
      if (data.instrumentType !== undefined) updates.instrumentType = data.instrumentType
      const newTargets =
        data.targets !== undefined && (exp.status === 'setup' || exp.status === 'in_progress')
          ? data.targets.map((t, i) => ({
              qpcrExperimentId: id,
              targetName: t.targetName.trim() || 'varATS',
              fluorophore: t.fluorophore ?? null,
              reporter: t.reporter ?? null,
              sortOrder: i,
            }))
          : null
      if (newTargets) {
        const names = newTargets.map((t) => t.targetName)
        const duplicate = names.find((name, i) => names.indexOf(name) !== i)
        if (duplicate) {
          return c.json({ error: `Target '${duplicate}' is listed more than once.` }, 400)
        }
      }
      // Replace targets and update the experiment together, so a failure keeps the old targets.
      const updated = await withWriteTransaction(database, async (tx) => {
        const previousTargetRows = newTargets
          ? await tx
              .select({ targetName: qpcrExperimentTarget.targetName })
              .from(qpcrExperimentTarget)
              .where(eq(qpcrExperimentTarget.qpcrExperimentId, id))
              .orderBy(asc(qpcrExperimentTarget.sortOrder))
          : null

        if (newTargets) {
          await tx.delete(qpcrExperimentTarget).where(eq(qpcrExperimentTarget.qpcrExperimentId, id))
          if (newTargets.length > 0) {
            await tx.insert(qpcrExperimentTarget).values(newTargets)
          }
        }
        const [row] = await tx
          .update(qpcrExperiment)
          .set(updates)
          .where(eq(qpcrExperiment.id, id))
          .returning()

        const beforeFields: Record<string, unknown> = {
          name: exp.name,
          standardLayout: exp.standardLayout,
          status: exp.status,
          instrumentType: exp.instrumentType,
          ...(previousTargetRows
            ? { targets: previousTargetRows.map((t) => t.targetName).join(', ') || null }
            : {}),
        }
        const afterFields: Record<string, unknown> = {
          name: row.name,
          standardLayout: row.standardLayout,
          status: row.status,
          instrumentType: row.instrumentType,
          ...(newTargets
            ? { targets: newTargets.map((t) => t.targetName).join(', ') || null }
            : {}),
        }
        const trackedFields = [
          'name',
          'standardLayout',
          'status',
          'instrumentType',
          ...(newTargets ? ['targets'] : []),
        ]
        const changes = buildFieldChanges(beforeFields, afterFields, trackedFields)
        if (Object.keys(changes).length > 0) {
          await recordActivity(tx, {
            action: 'qpcr_experiment.updated',
            targetType: 'qpcr_experiment',
            targetId: id,
            targetLabel: row.name || 'qPCR experiment',
            summary: { changes },
            targets: [{ entityType: 'qpcr_experiment', entityId: id, relation: 'updated' }],
          })
        } else {
          exemptCurrentRequestFromActivityGuard('No qPCR experiment fields changed')
        }

        return row
      })
      const targets = await database
        .select()
        .from(qpcrExperimentTarget)
        .where(eq(qpcrExperimentTarget.qpcrExperimentId, id))
        .orderBy(asc(qpcrExperimentTarget.sortOrder))
      const result = updated
      return c.json({
        ...stripRawAuditColumns(result),
        targets: targets.map((t) => ({
          id: t.id,
          targetName: t.targetName,
          fluorophore: t.fluorophore,
          reporter: t.reporter,
          sortOrder: t.sortOrder,
        })),
      })
    } catch (error) {
      if (error instanceof z.ZodError) {
        return c.json({ error: 'Validation error', details: error.issues, errorCode: 'VALIDATION_ERROR' }, 400)
      }
      return handleRouteError(error, c)
    }
  })

  const plateUploadSchema = z.object({
    csvText: z.string(),
    scannerConfigurationId: z.string(),
    plateBarcode: z.string().optional().nullable(),
  })

  // POST /:id/plate - Upload plate layout (CSV with barcode + position); resolve barcodes, upsert wells
  qpcr.post('/:id/plate', authMiddleware, memberMiddleware, async (c) => {
    try {
      const id = parseInt(requireParam(c, 'id'))
      if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400)
      const body = await c.req.json()
      const data = plateUploadSchema.parse(body)
      const exp = await database.select().from(qpcrExperiment).where(eq(qpcrExperiment.id, id)).get()
      if (!exp) return c.json({ error: 'Not found' }, 404)
      if (exp.status !== 'setup') {
        return c.json(
          {
            error:
              'Plate layout cannot be changed after plate has been uploaded (in progress or results imported). Delete the experiment to start over.',
            errorCode: 'PLATE_LOCKED',
          },
          409
        )
      }

      const config = await getScannerConfigurationById(database, data.scannerConfigurationId)
      if (!config) return c.json({ error: 'Scanner configuration not found' }, 400)

      const rows = parsePlateCSV(data.csvText, config)
      const barcodes = [...new Set(rows.map((r) => r.barcode).filter((b) => b.length > 0))]
      const barcodeToContainerId = await resolveMicronixBarcodesToContainers(database, barcodes)

      const unresolved: { wellPosition: string; barcode: string }[] = []
      for (const r of rows) {
        if (!barcodeToContainerId.has(r.barcode)) {
          unresolved.push({ wellPosition: r.wellPosition, barcode: r.barcode })
        }
      }

      const containerIds = [...barcodeToContainerId.values()]
      const containerToSpecimen = new Map<number, number>()
      const containerToStorage = new Map<number, { specimenId: number | null }>()
      if (containerIds.length > 0) {
        const containers = await database
          .select({ id: storageContainer.id, specimenId: storageContainer.specimenId })
          .from(storageContainer)
          .where(inArray(storageContainer.id, containerIds))
        for (const row of containers) {
          containerToStorage.set(row.id, { specimenId: row.specimenId })
          containerToSpecimen.set(row.id, row.specimenId)
        }
      }

      const specimenIds = [...containerToSpecimen.values()]
      const specimenToContent = new Map<number, { contentType: string; standardDensity: number | null }>()
      if (specimenIds.length > 0) {
        const specimens = await database
          .select({ id: specimen.id, controlBatchId: specimen.controlBatchId })
          .from(specimen)
          .where(inArray(specimen.id, specimenIds))
        const batchIds = [...new Set(specimens.map((s) => s.controlBatchId).filter((id): id is number => id != null))]
        const definitionsByBatch = new Map<number, { targetDensity: number | null }>()
        if (batchIds.length > 0) {
          const batches = await database
            .select({
              id: controlBatch.id,
              controlDefinitionId: controlBatch.controlDefinitionId,
            })
            .from(controlBatch)
            .where(inArray(controlBatch.id, batchIds))
          const defIds = [...new Set(batches.map((b) => b.controlDefinitionId))]
          const defs = await database
            .select({ id: controlDefinition.id, properties: controlDefinition.properties })
            .from(controlDefinition)
            .where(inArray(controlDefinition.id, defIds))
          for (const b of batches) {
            const def = defs.find((d) => d.id === b.controlDefinitionId)
            if (def) {
              const props = def.properties as { targetDensity?: number } | null
              const targetDensity = props?.targetDensity != null ? Number(props.targetDensity) : null
              definitionsByBatch.set(b.id, { targetDensity })
            }
          }
        }
        for (const s of specimens) {
          if (s.controlBatchId != null) {
            const def = definitionsByBatch.get(s.controlBatchId)
            const targetDensity = def?.targetDensity ?? null
            const contentType = targetDensity !== null && targetDensity === 0 ? 'negative' : 'standard'
            specimenToContent.set(s.id, { contentType, standardDensity: targetDensity })
          } else {
            specimenToContent.set(s.id, { contentType: 'unknown', standardDensity: null })
          }
        }
      }

      const wellsToInsert: Array<{
        qpcrExperimentId: number
        wellPosition: string
        barcode: string | null
        storageContainerId: number | null
        specimenId: number | null
        contentType: string | null
        standardDensity: number | null
      }> = []
      const seenPositions = new Set<string>()
      for (const r of rows) {
        if (seenPositions.has(r.wellPosition)) continue
        seenPositions.add(r.wellPosition)
        if (!r.barcode.trim()) {
          continue
        }
        const containerId = barcodeToContainerId.get(r.barcode)
        if (!containerId) continue
        const storage = containerToStorage.get(containerId)!
        const specimenId = storage.specimenId
        const content = specimenId != null ? specimenToContent.get(specimenId) : null
        wellsToInsert.push({
          qpcrExperimentId: id,
          wellPosition: r.wellPosition,
          barcode: r.barcode,
          storageContainerId: containerId,
          specimenId,
          contentType: content?.contentType ?? null,
          standardDensity: content?.standardDensity ?? null,
        })
      }

      const now = utcNow()
      const userId = (c.get('user') as { id: number } | undefined)?.id ?? null
      // After plate upload, set status to in_progress and optionally update plate barcode
      const experimentUpdates: { status: string; plateBarcode?: string; lastUpdated: string; updatedBy: number | null } = {
        status: 'in_progress',
        lastUpdated: now,
        updatedBy: userId,
      }
      if (data.plateBarcode !== undefined && data.plateBarcode !== null) {
        experimentUpdates.plateBarcode = data.plateBarcode
      }
      // Replace the wells and advance the status together, so a failure keeps the previous layout.
      await withWriteTransaction(database, async (tx) => {
        await tx.delete(qpcrExperimentWell).where(eq(qpcrExperimentWell.qpcrExperimentId, id))
        if (wellsToInsert.length > 0) {
          await tx.insert(qpcrExperimentWell).values(wellsToInsert)
        }
        await tx.update(qpcrExperiment).set(experimentUpdates).where(eq(qpcrExperiment.id, id))

        const targets: ActivityTarget[] = [
          { entityType: 'qpcr_experiment', entityId: id, relation: 'updated' },
        ]
        for (const w of wellsToInsert) {
          if (w.storageContainerId != null) {
            targets.push({ entityType: 'container', entityId: w.storageContainerId, relation: 'affected' })
          }
          if (w.specimenId != null) {
            targets.push({ entityType: 'specimen', entityId: w.specimenId, relation: 'affected' })
          }
        }
        await recordActivity(tx, {
          action: 'qpcr_experiment.plate_saved',
          targetType: 'qpcr_experiment',
          targetId: id,
          targetLabel: exp.name || 'qPCR experiment',
          summary: {
            wellCount: wellsToInsert.length,
          },
          targets,
        })
      })

      const inserted = await database
        .select()
        .from(qpcrExperimentWell)
        .where(eq(qpcrExperimentWell.qpcrExperimentId, id))
      return c.json({ wells: inserted, unresolved }, 200)
    } catch (error) {
      if (error instanceof z.ZodError) {
        return c.json({ error: 'Validation error', details: error.issues, errorCode: 'VALIDATION_ERROR' }, 400)
      }
      return handleRouteError(error, c)
    }
  })

  const wellsPatchSchema = z
    .object({
      wellPosition: z.string().optional(),
      positions: z.array(z.string()).optional(),
      contentType: z.enum(['empty', 'negative']),
    })
    .refine(
      (data) => {
        const hasSingle = data.wellPosition != null && String(data.wellPosition).trim() !== ''
        const hasBulk = data.positions != null && data.positions.length > 0
        return hasSingle !== hasBulk
      },
      { message: 'Provide exactly one of wellPosition (single) or positions (bulk)' }
    )

  // PATCH /:id/wells - Set empty wells to NTC or empty (single or bulk)
  qpcr.patch('/:id/wells', authMiddleware, memberMiddleware, async (c) => {
    try {
      const id = parseInt(requireParam(c, 'id'))
      if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400)
      const body = await c.req.json()
      const data = wellsPatchSchema.parse(body)
      const exp = await database.select().from(qpcrExperiment).where(eq(qpcrExperiment.id, id)).get()
      if (!exp) return c.json({ error: 'Not found' }, 404)
      if (exp.status !== 'setup' && exp.status !== 'in_progress') {
        return c.json(
          {
            error: 'Well type cannot be changed after results have been imported.',
            errorCode: 'WELLS_LOCKED',
          },
          409
        )
      }

      const rawPositions = data.wellPosition != null ? [data.wellPosition] : data.positions ?? []
      const positions: string[] = []
      for (const p of rawPositions) {
        const normalized = validateWellPosition(p)
        if (!normalized) {
          return c.json({ error: `Invalid well position: ${p}. Use row A–H and column 1–12 (e.g. A01).` }, 400)
        }
        positions.push(normalized)
      }

      const currentWells = await database
        .select()
        .from(qpcrExperimentWell)
        .where(eq(qpcrExperimentWell.qpcrExperimentId, id))
      const wellByPosition = new Map(currentWells.map((w) => [w.wellPosition, w]))

      for (const pos of positions) {
        const well = wellByPosition.get(pos)
        if (well != null && well.barcode != null && well.barcode.trim() !== '') {
          return c.json(
            { error: `Well ${pos} has a sample or control; only empty wells can be set to NTC or empty.`, errorCode: 'WELL_NOT_EMPTY' },
            400
          )
        }
      }

      await withWriteTransaction(database, async (tx) => {
        let updatedCount = 0
        let clearedCount = 0

        if (data.contentType === 'negative') {
          for (const pos of positions) {
            const existing = wellByPosition.get(pos)
            if (existing) {
              await tx
                .update(qpcrExperimentWell)
                .set({
                  barcode: null,
                  storageContainerId: null,
                  specimenId: null,
                  contentType: 'negative',
                  standardDensity: null,
                })
                .where(eq(qpcrExperimentWell.id, existing.id))
            } else {
              await tx.insert(qpcrExperimentWell).values({
                qpcrExperimentId: id,
                wellPosition: pos,
                barcode: null,
                storageContainerId: null,
                specimenId: null,
                contentType: 'negative',
                standardDensity: null,
              })
            }
            updatedCount++
          }
        } else {
          for (const pos of positions) {
            const existing = wellByPosition.get(pos)
            if (existing != null && (existing.barcode == null || existing.barcode.trim() === '')) {
              await tx.delete(qpcrExperimentWell).where(eq(qpcrExperimentWell.id, existing.id))
              clearedCount++
            }
          }
        }

        await recordActivity(tx, {
          action: 'qpcr_experiment.wells_updated',
          targetType: 'qpcr_experiment',
          targetId: id,
          targetLabel: exp.name || 'qPCR experiment',
          summary: {
            updatedCount,
            ...(clearedCount > 0 ? { clearedCount } : {}),
          },
          targets: [{ entityType: 'qpcr_experiment', entityId: id, relation: 'updated' }],
        })
      })

      const wells = await database
        .select()
        .from(qpcrExperimentWell)
        .where(eq(qpcrExperimentWell.qpcrExperimentId, id))
      const wellsWithSource = await attachWellSources(database, wells)
      return c.json({ wells: wellsWithSource }, 200)
    } catch (error) {
      if (error instanceof z.ZodError) {
        return c.json({ error: 'Validation error', details: error.issues, errorCode: 'VALIDATION_ERROR' }, 400)
      }
      return handleRouteError(error, c)
    }
  })

  const resultsUploadSchema = z.object({
    fileContent: z.string(), // base64
    fileName: z.string(),
    instrumentType: z.enum(['Biorad_CFX', 'QuantStudio']),
  })

  // POST /:id/results - Upload result file (Biorad CSV or QuantStudio XLS)
  qpcr.post('/:id/results', authMiddleware, memberMiddleware, async (c) => {
    try {
      const id = parseInt(requireParam(c, 'id'))
      if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400)
      const body = await c.req.json()
      const data = resultsUploadSchema.parse(body)
      const exp = await database.select().from(qpcrExperiment).where(eq(qpcrExperiment.id, id)).get()
      if (!exp) return c.json({ error: 'Not found' }, 404)

      let parseResult: Awaited<ReturnType<typeof parseQuantStudioXls>>
      const buffer = Buffer.from(data.fileContent, 'base64')
      if (data.instrumentType === 'Biorad_CFX') {
        parseResult = parseBioradCsv(buffer.toString('utf-8'), data.fileName)
      } else {
        parseResult = await parseQuantStudioXls(buffer, data.fileName)
      }

      const recorded = await recordQpcrResults(database, {
        experimentId: id,
        instrumentType: data.instrumentType,
        parseResult,
        userId: (c.get('user') as { id: number } | undefined)?.id ?? null,
      })

      return c.json(recorded, 201)
    } catch (error) {
      if (error instanceof z.ZodError) {
        return c.json({ error: 'Validation error', details: error.issues, errorCode: 'VALIDATION_ERROR' }, 400)
      }
      return handleRouteError(error, c)
    }
  })

  /** Sample name for template: barcode when present (study or control in micronix tube), otherwise label for controls or empty. */
  function sampleNameForWell(
    well: { contentType: string | null; standardDensity: number | null; barcode: string | null },
    _source: SpecimenSource | null
  ): string {
    if (well.barcode) return well.barcode
    if (well.contentType !== 'standard' && well.contentType !== 'negative') return ''
    if (well.contentType === 'negative' || (well.standardDensity !== null && well.standardDensity === 0)) return 'Neg ctrl'
    if (well.standardDensity != null) {
      if (well.standardDensity >= 10000) return 'Std-10k'
      if (well.standardDensity >= 1000) return 'Std-1k'
      if (well.standardDensity >= 100) return 'Std-100'
      if (well.standardDensity >= 10) return 'Std-10'
      if (well.standardDensity >= 1) return 'Std-1'
    }
    return ''
  }

  /** Bio-Rad CFX Maestro Content: Unk, Std, NTC, Pos, Neg */
  function bioradContentForWell(well: { contentType: string | null; standardDensity: number | null }): string {
    if (well.contentType === 'negative' || (well.standardDensity !== null && well.standardDensity === 0)) return 'NTC'
    if (well.contentType === 'standard') return 'Std'
    return 'Unk'
  }

  /** QuantStudio Task: UNKNOWN, STANDARD, NTC, PC */
  function quantStudioTaskForWell(well: { contentType: string | null; standardDensity: number | null }): string {
    if (well.contentType === 'negative' || (well.standardDensity !== null && well.standardDensity === 0)) return 'NTC'
    if (well.contentType === 'standard') return 'STANDARD'
    return 'UNKNOWN'
  }

  function wellPositionToIndex(pos: string): number {
    const match = pos.match(/^([A-H])(\d{1,2})$/i)
    if (!match) return 0
    const rowIdx = ROWS.indexOf(match[1].toUpperCase())
    const col = parseInt(match[2], 10)
    return rowIdx * COLS + col
  }

  function wellPositionToA1(pos: string): string {
    const match = pos.match(/^([A-H])(\d{1,2})$/i)
    if (!match) return pos
    return `${match[1].toUpperCase()}${parseInt(match[2], 10)}`
  }

  // GET /:id/template?format=biorad|quant_studio - Uses stored targets; one row per well per target (multiplex).
  // QuantStudio Quencher inferred from Reporter: SYBR→None, else NFQ-MGB. See design/qpcr-fluorophore-reporter.md.
  qpcr.get('/:id/template', authMiddleware, async (c) => {
    const templateLogContext = (message: string, errorCode?: string): ErrorLogContext => ({
      userId: (c.get('user') as { id: number } | undefined)?.id,
      url: c.req.url,
      userAgent: c.req.header('user-agent'),
      additionalContext: {
        method: c.req.method,
        path: new URL(c.req.url).pathname,
        ...(errorCode && { errorCode }),
      },
    })
    const logTemplateError = (status: number, errorMessage: string, errorCode?: string) => {
      console.warn(`[qpcr template] ${status}: ${errorMessage}`)
      logError(
        database,
        'backend',
        'warning',
        errorMessage,
        new Error(errorMessage),
        templateLogContext(errorMessage, errorCode)
      ).catch((err) =>
        logObservabilityError(
          'Failed to log qPCR template error to database',
          err instanceof Error ? err : new Error(String(err)),
          { component: 'qpcr-experiments' },
        ),
      )
    }
    try {
      const id = parseInt(requireParam(c, 'id'))
      if (isNaN(id)) {
        logTemplateError(400, 'Invalid ID')
        return c.json({ error: 'Invalid ID' }, 400)
      }
      const format = c.req.query('format') as 'biorad' | 'quant_studio' | undefined
      const validFormat = format === 'biorad' || format === 'quant_studio'
      if (!validFormat) {
        logTemplateError(400, 'Query parameter format must be biorad or quant_studio')
        return c.json({ error: 'Query parameter format must be biorad or quant_studio' }, 400)
      }
      const exp = await database.select().from(qpcrExperiment).where(eq(qpcrExperiment.id, id)).get()
      if (!exp) {
        logTemplateError(404, 'Not found')
        return c.json({ error: 'Not found' }, 404)
      }
      const targets = await database
        .select()
        .from(qpcrExperimentTarget)
        .where(eq(qpcrExperimentTarget.qpcrExperimentId, id))
        .orderBy(asc(qpcrExperimentTarget.sortOrder))
      if (targets.length === 0) {
        const msg = 'Add at least one target to download template.'
        logTemplateError(400, msg, 'NO_TARGETS')
        return c.json({ error: msg, errorCode: 'NO_TARGETS' }, 400)
      }
      const wells = await database
        .select()
        .from(qpcrExperimentWell)
        .where(eq(qpcrExperimentWell.qpcrExperimentId, id))
      const wellsWithSource = await attachWellSources(database, wells)
      const wellMap = new Map<string, { well: typeof wells[0]; source: SpecimenSource | null }>()
      wellsWithSource.forEach(({ source, ...well }) => wellMap.set(well.wellPosition, { well, source }))

      const instrumentType = exp.instrumentType

      if (format === 'biorad') {
        const rows: CsvCellValue[][] = []
        for (const row of ROWS) {
          for (let col = 1; col <= COLS; col++) {
            const pos = `${row}${col.toString().padStart(2, '0')}`
            const entry = wellMap.get(pos)
            const well = entry?.well
            if (!well) continue
            const source = entry.source ?? null
            const sampleName = sampleNameForWell(well, source)
            const content = bioradContentForWell(well)
            const quantity = well.contentType === 'standard' && well.standardDensity != null ? String(well.standardDensity) : ''
            const wellA1 = wellPositionToA1(pos)
            for (const t of targets) {
              rows.push([wellA1, t.fluorophore, t.targetName, content, sampleName, quantity])
            }
          }
        }
        const csv = serializeCsv(
          ['Well', 'Fluorophore', 'Target Name', 'Content', 'Sample Name', 'Quantity'],
          rows,
          TEMPLATE_CSV_OPTIONS,
        )
        return new Response(csv, {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="qpcr-experiment-${id}-biorad-template.csv"`,
          },
        })
      }

      const meta = [
        '* Block Type = 96-Well',
        '* Experiment Type = Standard Curve',
        `* Instrument Type = ${instrumentType ?? ''}`,
        '* No. Of Wells = 96',
        '* Set Up Well Section Info =',
      ]
      const dataRows: CsvCellValue[][] = []
      for (const row of ROWS) {
        for (let col = 1; col <= COLS; col++) {
          const pos = `${row}${col.toString().padStart(2, '0')}`
          const entry = wellMap.get(pos)
          const well = entry?.well
          if (!well) continue
          const source = entry.source ?? null
          const sampleName = sampleNameForWell(well, source)
          const task = quantStudioTaskForWell(well)
          const quantity = well.contentType === 'standard' && well.standardDensity != null ? String(well.standardDensity) : ''
          const wellIdx = wellPositionToIndex(pos)
          const wellPos = wellPositionToA1(pos)
          for (const t of targets) {
            const reporter = t.reporter
            const quencher = (() => {
              const r = (reporter ?? '').trim()
              if (r.toLowerCase() === 'sybr') return 'None'
              return 'NFQ-MGB'
            })()
            dataRows.push([wellIdx, wellPos, sampleName, t.targetName, task, reporter, quencher, quantity])
          }
        }
      }
      const dataSection = serializeCsv(
        ['Well', 'Well Position', 'Sample Name', 'Target Name', 'Task', 'Reporter', 'Quencher', 'Quantity'],
        dataRows,
        { ...TEMPLATE_CSV_OPTIONS, delimiter: '\t' },
      )
      const tsv = [...meta, '', dataSection].join('\n')
      return new Response(tsv, {
        status: 200,
        headers: {
          'Content-Type': 'text/tab-separated-values; charset=utf-8',
          'Content-Disposition': `attachment; filename="qpcr-experiment-${id}-quantstudio-template.txt"`,
        },
      })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  return qpcr
}
