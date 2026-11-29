import { z } from 'zod'
import {
  bulkCombinedValidateSummarySchema,
  bulkImportProblemKindSchema,
  mapBulkImportTemplateCsv,
} from '@sampledb/contract'
import {
  emptyBulkCombinedValidateSummary,
  resolveSubjectStudyShortCode,
  validateBulkCombinedRequest,
} from '../../bulk-combined-import'
import { findMissingBulkImportCollections } from '../../collections/collection-resolve'
import { ValidationError } from '../../error-handler'
import {
  readOwnedUploadTransfer,
  recordUploadTransferValidation,
} from '../../transfers/transfer-service'
import {
  bulkImportAtomicModeSchema,
  bulkImportContainerTypeSchema,
  collectionLocationInputSchema,
  computeSha256Hex,
  decodeUtf8ImportCsv,
  failedSubjectSchema,
  formatMissingCollectionsOutput,
  groupValidationProblems,
  indexFirstRowByCollectionKey,
  isMissingCollectionAlreadyMissingLocation,
  MAX_PROBLEMS_LIMIT,
  missingCollectionOutputSchema,
  parseStagedBulkImportMetadata,
  resolveCollectionLocationInputs,
  resolveStoredCollectionLocations,
  serializeStagedBulkImportMetadata,
  validationProblemGroupSchema,
  type FailedSubjectEntry,
  type RawValidationProblem,
} from '../bulk-import'
import { defineMcpTool } from '../types'

export const validateImportInputSchema = z.object({
  importId: z
    .string()
    .min(1)
    .describe('The importId returned by start_import after uploading the CSV to uploadUrl.'),
  collectionLocations: z
    .array(collectionLocationInputSchema)
    .optional()
    .describe(
      'Location path for each Collection referenced by the CSV that does not exist yet. Every Location must exist and have canContainCollections=true.',
    ),
  problemKind: bulkImportProblemKindSchema
    .optional()
    .describe(
      'Optional problem kind to filter and page through the remaining rows of one problem group.',
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Starting index within the problem group when paging (default 0).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PROBLEMS_LIMIT)
    .optional()
    .describe(
      `Maximum problems to return per group (default 5 for all groups, 25 when problemKind is set; max ${MAX_PROBLEMS_LIMIT}).`,
    ),
})

export const validateImportOutputSchema = z.object({
  importId: z.string(),
  valid: z.boolean(),
  canImport: z.boolean(),
  atomicMode: bulkImportAtomicModeSchema,
  containerType: bulkImportContainerTypeSchema,
  contentSha256: z.string(),
  rowCount: z.number().int(),
  totalProblems: z.number().int(),
  problemGroups: z.array(validationProblemGroupSchema),
  skippedSubjects: z
    .array(failedSubjectSchema)
    .describe(
      'In per_subject mode, Subjects that failed validation and would be skipped if import proceeds, with their row numbers and reasons.',
    ),
  missingCollections: z.array(missingCollectionOutputSchema),
  summary: bulkCombinedValidateSummarySchema,
})

export const validateImportTool = defineMcpTool({
  name: 'validate_import',
  title: 'Validate Bulk Import',
  description:
    'Validate an uploaded bulk import template CSV without writing operational records. Maps the CSV with the shared template mapper, reports missing Collections, resolves any supplied collectionLocations, groups problems by kind with counts and first rows (supporting problemKind + offset/limit to page the rest of one kind), lists skippedSubjects with reasons in per_subject mode, and returns the create/reuse summary including new Subject names. Records the validated file hash on the staged import when ready to import.',
  access: 'write',
  inputSchema: validateImportInputSchema,
  outputSchema: validateImportOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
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
    if (!transfer.contentSha256 || transfer.contentSha256 !== actualSha256) {
      throw new ValidationError(
        'Uploaded import file changed during validation. Re-upload or run validate_import again.',
      )
    }

    const stagedMeta = parseStagedBulkImportMetadata(transfer.metadata)
    const csvText = decodeUtf8ImportCsv(content)
    const isPagingCall =
      args.problemKind !== undefined || args.offset !== undefined || args.limit !== undefined

    const firstRowByKey = indexFirstRowByCollectionKey(csvText, stagedMeta.containerType)
    const resolvedLocations =
      isPagingCall &&
      args.collectionLocations === undefined &&
      transfer.validatedContentSha256 === actualSha256 &&
      stagedMeta.validatedCollectionLocations !== undefined
        ? resolveStoredCollectionLocations(ctx.db, stagedMeta.validatedCollectionLocations)
        : await resolveCollectionLocationInputs(ctx.db, args.collectionLocations, {
            mode: 'collect_problems',
            firstRowByKey,
          })

    const mapped = mapBulkImportTemplateCsv(csvText, {
      containerType: stagedMeta.containerType,
      defaultStudyShortCode: stagedMeta.defaultStudyShortCode,
      atomicMode: stagedMeta.atomicMode,
      collections: resolvedLocations.overrides,
    })

    const missingRefs =
      stagedMeta.containerType === 'none' || mapped.collections.length === 0
        ? []
        : await findMissingBulkImportCollections(ctx.db, mapped.collections)
    const missingCollections = formatMissingCollectionsOutput(
      missingRefs,
      resolvedLocations.resolvedPathByKey,
    )

    const allProblems: RawValidationProblem[] = [...resolvedLocations.locationNotFoundProblems]
    const skippedSubjects: FailedSubjectEntry[] = []
    let summary = emptyBulkCombinedValidateSummary()

    if (!mapped.ok) {
      for (const err of mapped.errors) {
        allProblems.push({
          kind: err.kind,
          ...(err.rowIndex !== undefined ? { row: err.rowIndex } : {}),
          ...(err.column !== undefined ? { column: err.column } : {}),
          ...(err.value !== undefined ? { value: err.value } : {}),
          message: err.message,
        })
      }
    }

    const validateRequest = mapped.ok ? mapped.validateRequest : mapped.partialValidateRequest
    if (validateRequest && validateRequest.subjects.length > 0) {
      const serverResult = await validateBulkCombinedRequest(ctx.db, validateRequest)
      if (mapped.ok) {
        summary = serverResult.summary
      }

      const reasonsBySubjectIndex = new Map<number, string[]>()
      for (const err of serverResult.errors) {
        if (
          isMissingCollectionAlreadyMissingLocation(
            stagedMeta.containerType,
            err,
            resolvedLocations.locationNotFoundKeys,
          )
        ) {
          continue
        }
        allProblems.push({
          kind: err.kind,
          ...(err.rowIndex !== undefined ? { row: err.rowIndex } : {}),
          ...(err.column !== undefined ? { column: err.column } : {}),
          ...(err.value !== undefined ? { value: err.value } : {}),
          ...(err.suggestions && err.suggestions.length > 0 ? { suggestions: err.suggestions } : {}),
          message: err.message,
        })

        if (stagedMeta.atomicMode === 'per_subject' && mapped.ok) {
          let reasons = reasonsBySubjectIndex.get(err.subjectIndex)
          if (!reasons) {
            reasons = []
            reasonsBySubjectIndex.set(err.subjectIndex, reasons)
          }
          if (!reasons.includes(err.message)) {
            reasons.push(err.message)
          }
        }
      }

      if (stagedMeta.atomicMode === 'per_subject' && mapped.ok && reasonsBySubjectIndex.size > 0) {
        const sortedIndices = [...reasonsBySubjectIndex.keys()].sort((a, b) => a - b)
        for (const subjectIndex of sortedIndices) {
          const subj = validateRequest.subjects.at(subjectIndex)
          const studyShortCode = subj
            ? resolveSubjectStudyShortCode(validateRequest.studyShortCode, subj)
            : undefined
          const rows = subj
            ? subj.specimens
                .map((spec) => spec.rowIndex)
                .filter((row): row is number => row !== undefined)
            : []
          skippedSubjects.push({
            subjectName: subj?.subjectName ?? `Subject #${subjectIndex + 1}`,
            ...(studyShortCode !== undefined ? { studyShortCode } : {}),
            rows,
            reason: reasonsBySubjectIndex.get(subjectIndex)!.join('; '),
          })
        }
      }
    }

    const valid = allProblems.length === 0
    const passingSubjectsCount = summary.subjectsCreated + summary.subjectsUpdated
    const canImport =
      stagedMeta.atomicMode === 'full_file'
        ? valid
        : mapped.ok &&
          resolvedLocations.locationNotFoundProblems.length === 0 &&
          passingSubjectsCount > 0

    // Record (or clear) the validation stamp on full validation calls only; paging calls must
    // leave the recorded validation untouched.
    if (!isPagingCall) {
      const nextMeta = canImport
        ? serializeStagedBulkImportMetadata({
            containerType: stagedMeta.containerType,
            atomicMode: stagedMeta.atomicMode,
            defaultStudyShortCode: stagedMeta.defaultStudyShortCode,
            validatedByUserId: ctx.user.id,
            validatedCollectionLocations: resolvedLocations.fingerprint,
          })
        : serializeStagedBulkImportMetadata({
            containerType: stagedMeta.containerType,
            atomicMode: stagedMeta.atomicMode,
            defaultStudyShortCode: stagedMeta.defaultStudyShortCode,
          })

      const stamped = await recordUploadTransferValidation(ctx.db, {
        id: transfer.id,
        expectedContentSha256: actualSha256,
        validatedContentSha256: canImport ? actualSha256 : null,
        metadata: nextMeta,
      })

      if (!stamped) {
        throw new ValidationError(
          'Uploaded import file was replaced or consumed while validating. Run validate_import again.',
        )
      }
    }

    const { totalProblems, problemGroups } = groupValidationProblems(allProblems, {
      problemKind: args.problemKind,
      offset: args.offset,
      limit: args.limit,
    })

    const payload: z.infer<typeof validateImportOutputSchema> = {
      importId: transfer.id,
      valid,
      canImport,
      atomicMode: stagedMeta.atomicMode,
      containerType: stagedMeta.containerType,
      contentSha256: actualSha256,
      rowCount: mapped.fileRows.length,
      totalProblems,
      problemGroups,
      skippedSubjects,
      missingCollections,
      summary,
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    }
  },
})
