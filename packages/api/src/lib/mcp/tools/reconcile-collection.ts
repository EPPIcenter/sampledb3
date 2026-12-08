import { z } from 'zod'
import { ValidationError } from '../../error-handler'
import { formatExportTimestamp } from '../../export/container-export'
import { createDownloadTransfer, readOwnedUploadTransfer } from '../../transfers/transfer-service'
import { reconcileCollectionScan } from '../reconcile-collection'
import { defineMcpTool, jsonToolResult } from '../types'

const DEFAULT_INLINE_LIMIT = 50
const MAX_INLINE_LIMIT = 100

const reconcileCollectionInputSchema = z.object({
  scanFileRef: z
    .string()
    .min(1)
    .describe(
      'Upload reference returned by upload_filter_file after uploading the plate-scanner CSV (accepts raw scanner exports as-is, including a leading plate_label: row, Position/Well, Tube ID/Barcode, Rack ID, and Date columns).',
    ),
  collectionName: z
    .string()
    .min(1)
    .describe(
      'Name of the micronix plate or cryovial box Collection to reconcile against (resolved case-insensitively; fails with closest matches if unknown).',
    ),
  collectionType: z
    .enum(['micronix_plate', 'cryovial_box'])
    .optional()
    .describe('Optional Collection type disambiguator.'),
  scannerConfigurationName: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional saved Scanner configuration name. Omit to auto-detect the header row and columns from the scanner CSV.',
    ),
  inlineLimit: z
    .number()
    .int()
    .min(1)
    .max(MAX_INLINE_LIMIT)
    .default(DEFAULT_INLINE_LIMIT)
    .describe(
      `Maximum entries returned inline per bucket (default ${DEFAULT_INLINE_LIMIT}, max ${MAX_INLINE_LIMIT}). When any bucket exceeds this cap, the full report is staged at downloadUrl.`,
    ),
})

const reconcileCollectionOutputSchema = z.object({
  collection: z.object({
    type: z.enum(['micronix_plate', 'cryovial_box']),
    name: z.string(),
    barcode: z.string().optional(),
    locationPath: z.string().optional(),
  }),
  scan: z.object({
    totalDataRows: z.number().int(),
    nonEmptyTubeRows: z.number().int(),
    detectedPlateLabel: z.string().optional(),
    detectedRackId: z.string().optional(),
    warnings: z.array(
      z.object({
        code: z.enum(['duplicate_position', 'duplicate_barcode', 'skipped_row']),
        rowNumber: z.number().int().optional(),
        position: z.string().optional(),
        barcode: z.string().optional(),
        message: z.string(),
      }),
    ),
  }),
  counts: z.object({
    matched: z.number().int(),
    missingFromScan: z.number().int(),
    notInDatabase: z.number().int(),
    placedElsewhere: z.number().int(),
    archivedInScan: z.number().int(),
    previouslyArchivedFromCollection: z.number().int(),
    expectedActiveOnCollection: z.number().int(),
    staticWellCount: z.number().int(),
  }),
  matched: z.array(
    z.object({
      position: z.string(),
      barcode: z.string(),
      containerId: z.number().int(),
    }),
  ),
  missingFromScan: z.array(
    z.object({
      containerId: z.number().int(),
      position: z.string().optional(),
      storedPosition: z.string().optional(),
      barcode: z.string().optional(),
      unplaced: z.boolean().optional(),
      scannedBarcodeAtPosition: z.string().optional(),
    }),
  ),
  notInDatabase: z.array(
    z.object({
      position: z.string(),
      barcode: z.string(),
      expectedBarcodeAtPosition: z.string().optional(),
    }),
  ),
  placedElsewhere: z.array(
    z.object({
      scannedPosition: z.string(),
      barcode: z.string(),
      containerId: z.number().int(),
      dbCollectionType: z.string(),
      dbCollectionName: z.string(),
      dbPosition: z.string().optional(),
      sameCollection: z.boolean(),
      expectedBarcodeAtPosition: z.string().optional(),
    }),
  ),
  archivedInScan: z.array(
    z.object({
      scannedPosition: z.string(),
      barcode: z.string(),
      containerId: z.number().int(),
      archivedAt: z.string(),
      archiveReason: z.string().optional(),
      lastCollectionName: z.string().optional(),
      lastPosition: z.string().optional(),
    }),
  ),
  previouslyArchivedFromCollection: z.array(
    z.object({
      containerId: z.number().int(),
      barcode: z.string().optional(),
      archivedAt: z.string(),
      archiveReason: z.string().optional(),
      lastPosition: z.string().optional(),
    }),
  ),
  truncated: z.boolean(),
  downloadUrl: z.string().optional(),
  fileName: z.string().optional(),
  expiresAt: z.string().optional(),
  expiresInSeconds: z.number().int().optional(),
})

function decodeUtf8ScanCsv(content: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    throw new ValidationError('Uploaded scan CSV must be valid UTF-8 text.')
  }
}

export const reconcileCollectionTool = defineMcpTool({
  name: 'reconcile_collection',
  title: 'Reconcile Collection Scan',
  description:
    'Compare an uploaded plate/box scanner CSV (from upload_filter_file) against SampleDB for a Collection. Accepts scanner exports as-is (including a leading plate_label: row, Position, Tube ID, Rack ID, Date, ignoring blank rows) and returns counts and entries for matched, missingFromScan, notInDatabase, placedElsewhere, archivedInScan, and previouslyArchivedFromCollection. Large results include a short-lived downloadUrl with the complete JSON report.',
  access: 'read',
  inputSchema: reconcileCollectionInputSchema,
  outputSchema: reconcileCollectionOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const now = ctx.now()
    const { transfer, content } = await readOwnedUploadTransfer(ctx.db, {
      id: args.scanFileRef.trim(),
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      stagingDir: ctx.stagingDir,
      now,
      requestId: ctx.requestId,
    })

    if (transfer.purpose !== 'export_filter' && transfer.purpose !== 'plate_scan') {
      throw new ValidationError(
        'scanFileRef must reference a file uploaded via upload_filter_file.',
      )
    }

    const csvText = decodeUtf8ScanCsv(content)
    const result = await reconcileCollectionScan(ctx.db, {
      csvText,
      collectionName: args.collectionName,
      collectionType: args.collectionType,
      scannerConfigurationName: args.scannerConfigurationName,
      userId: ctx.user.id,
    })

    const cap = Math.min(Math.max(1, args.inlineLimit), MAX_INLINE_LIMIT)
    const truncated =
      result.matched.length > cap ||
      result.missingFromScan.length > cap ||
      result.notInDatabase.length > cap ||
      result.placedElsewhere.length > cap ||
      result.archivedInScan.length > cap ||
      result.previouslyArchivedFromCollection.length > cap

    let downloadInfo:
      | { downloadUrl: string; fileName: string; expiresAt: string; expiresInSeconds: number }
      | undefined

    if (truncated && ctx.publicOrigin) {
      const safeName =
        result.collection.name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) ||
        'collection'
      const fileName = `reconcile_${safeName}_${formatExportTimestamp(now)}.json`
      const download = await createDownloadTransfer(ctx.db, {
        stagingDir: ctx.stagingDir,
        publicOrigin: ctx.publicOrigin,
        userId: ctx.user.id,
        connectedAppId: ctx.connection.id,
        purpose: 'reconcile_collection',
        fileName,
        contentType: 'application/json; charset=utf-8',
        content: JSON.stringify(result, null, 2),
        now,
        requestId: ctx.requestId,
      })
      downloadInfo = {
        downloadUrl: download.url,
        fileName: download.fileName,
        expiresAt: download.expiresAt,
        expiresInSeconds: download.expiresInSeconds,
      }
    }

    const payload: z.infer<typeof reconcileCollectionOutputSchema> = {
      collection: {
        type: result.collection.type,
        name: result.collection.name,
        ...(result.collection.barcode ? { barcode: result.collection.barcode } : {}),
        ...(result.collection.locationPath ? { locationPath: result.collection.locationPath } : {}),
      },
      scan: result.scan,
      counts: result.counts,
      matched: result.matched.slice(0, cap),
      missingFromScan: result.missingFromScan.slice(0, cap),
      notInDatabase: result.notInDatabase.slice(0, cap),
      placedElsewhere: result.placedElsewhere.slice(0, cap),
      archivedInScan: result.archivedInScan.slice(0, cap),
      previouslyArchivedFromCollection: result.previouslyArchivedFromCollection.slice(0, cap),
      truncated,
      ...(downloadInfo ?? {}),
    }

    return jsonToolResult(payload)
  },
})
