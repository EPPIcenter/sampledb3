import { z } from 'zod'
import { bulkCombinedImportSummarySchema, mapBulkImportTemplateCsv } from '@sampledb/contract'
import {
  executeBulkCombinedImport,
  resolveSubjectStudyShortCode,
} from '../../bulk-combined-import'
import { ValidationError } from '../../error-handler'
import {
  consumeUploadTransfer,
  readOwnedUploadTransfer,
} from '../../transfers/transfer-service'
import {
  bulkImportAtomicModeSchema,
  bulkImportContainerTypeSchema,
  collectionLocationInputSchema,
  collectionLocationsMatch,
  computeSha256Hex,
  decodeUtf8ImportCsv,
  parseStagedBulkImportMetadata,
  resolveCollectionLocationInputs,
} from '../bulk-import'
import { defineMcpTool, REQUIRE_USER_INTERACTION_META } from '../types'

export const importInputSchema = z.object({
  importId: z
    .string()
    .min(1)
    .describe(
      'The importId returned by start_import for an uploaded CSV that has already passed validate_import unchanged.',
    ),
  collectionLocations: z
    .array(collectionLocationInputSchema)
    .optional()
    .describe(
      'Location paths for any new Collections, matching the collectionLocations that passed validate_import.',
    ),
})

export const failedSubjectSchema = z.object({
  subjectName: z.string(),
  studyShortCode: z.string().optional(),
  rows: z.array(z.number().int()),
  reason: z.string(),
})

export const importOutputSchema = z.object({
  importId: z.string(),
  atomicMode: bulkImportAtomicModeSchema,
  containerType: bulkImportContainerTypeSchema,
  summary: bulkCombinedImportSummarySchema,
  failedSubjects: z.array(failedSubjectSchema),
  fileDeleted: z.boolean(),
})

export const importTool = defineMcpTool({
  name: 'import',
  title: 'Execute Bulk Import',
  description:
    'Register the Subjects, Specimens, Containers, and new Collections from a staged bulk import CSV that has passed validate_import unchanged by the same user. Refuses unvalidated, re-uploaded, cross-user, or changed-location imports. Deletes the staged file after a successful import.',
  access: 'write',
  inputSchema: importInputSchema,
  outputSchema: importOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  _meta: REQUIRE_USER_INTERACTION_META,
  handler: async (args, ctx) => {
    const now = ctx.now()
    const { transfer, content } = await readOwnedUploadTransfer(ctx.db, {
      id: args.importId.trim(),
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'bulk_import',
      stagingDir: ctx.stagingDir,
      now,
    })

    const actualSha256 = computeSha256Hex(content)
    if (!transfer.validatedContentSha256) {
      throw new ValidationError(
        'This import file has not passed validation. Run validate_import before calling import.',
      )
    }
    if (
      transfer.validatedContentSha256 !== actualSha256 ||
      transfer.contentSha256 !== actualSha256
    ) {
      throw new ValidationError(
        'This import file was replaced or modified after validation. Run validate_import again before calling import.',
      )
    }

    const stagedMeta = parseStagedBulkImportMetadata(transfer.metadata)
    if (stagedMeta.validatedByUserId !== ctx.user.id) {
      throw new ValidationError(
        'This import file was not validated by your user account. Run validate_import before calling import.',
      )
    }

    const resolvedLocations = await resolveCollectionLocationInputs(
      ctx.db,
      args.collectionLocations,
      { mode: 'throw' },
    )
    if (
      !collectionLocationsMatch(
        stagedMeta.validatedCollectionLocations,
        resolvedLocations.fingerprint,
      )
    ) {
      throw new ValidationError(
        'Collection locations do not match the last passed validation. Pass the validated collectionLocations or run validate_import again.',
      )
    }

    const csvText = decodeUtf8ImportCsv(content)
    const mapped = mapBulkImportTemplateCsv(csvText, {
      containerType: stagedMeta.containerType,
      defaultStudyShortCode: stagedMeta.defaultStudyShortCode,
      atomicMode: stagedMeta.atomicMode,
      collections: resolvedLocations.overrides,
    })
    if (!mapped.ok) {
      throw new ValidationError(
        mapped.errors[0]?.message ?? 'Uploaded CSV could not be mapped for import.',
      )
    }

    const result = await executeBulkCombinedImport(ctx.db, mapped.importRequest, ctx.user.id)

    const { fileDeleted } = await consumeUploadTransfer(ctx.db, {
      id: transfer.id,
      stagingDir: ctx.stagingDir,
      now,
    })

    const failedSubjects = (result.errors ?? []).map((err) => {
      const subj = mapped.validateRequest.subjects.at(err.index)
      const studyShortCode = subj
        ? resolveSubjectStudyShortCode(mapped.validateRequest.studyShortCode, subj)
        : undefined
      const rows = subj
        ? subj.specimens
            .map((spec) => spec.rowIndex)
            .filter((row): row is number => row !== undefined)
        : []
      return {
        subjectName: subj?.subjectName ?? `Subject #${err.index + 1}`,
        ...(studyShortCode !== undefined ? { studyShortCode } : {}),
        rows,
        reason: err.error,
      }
    })

    const payload: z.infer<typeof importOutputSchema> = {
      importId: transfer.id,
      atomicMode: stagedMeta.atomicMode,
      containerType: stagedMeta.containerType,
      summary: result.summary,
      failedSubjects,
      fileDeleted,
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    }
  },
})
