/**
 * Per-action Zod summary schema registry for Activity events (#166, #169).
 *
 * Every recorded action must be registered here with its canonical category and a strict
 * Zod summary schema. `.strict()` ensures privacy-banned fields (barcode lists, Subject
 * name lists, raw CSV payloads, secrets) cannot sneak into `activity_events.summary`.
 *
 * Later tickets (#170, #172, #173) may extend this registry as they wire domain events.
 */
import { z } from 'zod'
import { archiveReasonSchema } from '@sampledb/contract'
import type { ActivityCategory } from './types'

export interface ActivityActionDefinition {
  category: ActivityCategory
  summarySchema: z.ZodType<Record<string, unknown>>
  /**
   * Required list of free-text dot-paths inside `summary` eligible for admin redaction (S3).
   * Pass `[]` when an action carries no free text so new actions cannot omit this declaration.
   */
  freeTextFields: readonly string[]
}

const scalarValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])

export const fieldChangeSchema = z
  .object({
    from: scalarValueSchema.optional(),
    to: scalarValueSchema.optional(),
  })
  .strict()

export type FieldChange = z.infer<typeof fieldChangeSchema>

export const collectionRefSchema = z
  .object({
    type: z.string().min(1),
    id: z.number().int().positive().optional(),
    name: z.string().min(1),
  })
  .strict()

export type CollectionRef = z.infer<typeof collectionRefSchema>

const emptySummarySchema = z.object({}).strict()

const nonNegInt = z.number().int().nonnegative()

const archivedContainerTypeSchema = z.enum(['micronix_tube', 'cryovial_tube', 'paper', 'static_well'])

export const ACTIVITY_ACTION_REGISTRY = {
  // ---------------------------------------------------------------------------
  // #170 — Imports, moves, and Location events
  // ---------------------------------------------------------------------------
  'import.bulk_combined': {
    category: 'import',
    freeTextFields: [],
    summarySchema: z
      .object({
        atomicMode: z.enum(['full_file', 'per_subject']),
        containerType: z.string().min(1).optional(),
        studyShortCodes: z.array(z.string().min(1)).optional(),
        studyShortCodesTotal: nonNegInt.optional(),
        studyShortCodesTruncated: z.boolean().optional(),
        subjectsCreated: nonNegInt,
        subjectsReused: nonNegInt.optional(),
        specimensCreated: nonNegInt,
        specimensReused: nonNegInt.optional(),
        containersCreated: nonNegInt,
        collectionsCreated: z.array(collectionRefSchema).optional(),
        collectionsCreatedTotal: nonNegInt.optional(),
        collectionsCreatedTruncated: z.boolean().optional(),
        failedSubjectsCount: nonNegInt.optional(),
        skippedSubjectsCount: nonNegInt.optional(),
        fileName: z.string().min(1).optional(),
        transferId: z.string().min(1).optional(),
      })
      .strict(),
  },
  'import.specimens_bulk': {
    category: 'import',
    freeTextFields: [],
    summarySchema: z
      .object({
        studyShortCodes: z.array(z.string().min(1)).optional(),
        studyShortCodesTotal: nonNegInt.optional(),
        studyShortCodesTruncated: z.boolean().optional(),
        containerType: z.string().min(1).optional(),
        specimensCreated: nonNegInt,
        specimensReused: nonNegInt.optional(),
        containersCreated: nonNegInt,
        collectionsCreated: z.array(collectionRefSchema).optional(),
        collectionsCreatedTotal: nonNegInt.optional(),
        collectionsCreatedTruncated: z.boolean().optional(),
        fileName: z.string().min(1).optional(),
      })
      .strict(),
  },
  'import.subjects_bulk': {
    category: 'import',
    freeTextFields: [],
    summarySchema: z
      .object({
        studyShortCodes: z.array(z.string().min(1)).optional(),
        studyShortCodesTotal: nonNegInt.optional(),
        studyShortCodesTruncated: z.boolean().optional(),
        subjectsCreated: nonNegInt,
        subjectsSkipped: nonNegInt.optional(),
        fileName: z.string().min(1).optional(),
      })
      .strict(),
  },
  'import.subjects_with_specimens': {
    category: 'import',
    freeTextFields: [],
    summarySchema: z
      .object({
        studyShortCodes: z.array(z.string().min(1)).optional(),
        studyShortCodesTotal: nonNegInt.optional(),
        studyShortCodesTruncated: z.boolean().optional(),
        containerType: z.string().min(1).optional(),
        subjectsCreated: nonNegInt,
        subjectsReused: nonNegInt.optional(),
        specimensCreated: nonNegInt,
        specimensReused: nonNegInt.optional(),
        containersCreated: nonNegInt,
        collectionsCreated: z.array(collectionRefSchema).optional(),
        collectionsCreatedTotal: nonNegInt.optional(),
        collectionsCreatedTruncated: z.boolean().optional(),
      })
      .strict(),
  },
  'import.derivations_csv': {
    category: 'import',
    freeTextFields: [],
    summarySchema: z
      .object({
        derivationsCreated: nonNegInt,
        specimensCreated: nonNegInt.optional(),
        containersCreated: nonNegInt.optional(),
        failedRowsCount: nonNegInt.optional(),
        fileName: z.string().min(1).optional(),
      })
      .strict(),
  },
  'control_batch.created_with_specimens': {
    category: 'import',
    freeTextFields: [],
    summarySchema: z
      .object({
        batchCount: nonNegInt.optional(),
        containerType: z.string().min(1).optional(),
        specimensCreated: nonNegInt,
        containersCreated: nonNegInt,
        collectionsCreated: z.array(collectionRefSchema).optional(),
        collectionsCreatedTotal: nonNegInt.optional(),
        collectionsCreatedTruncated: z.boolean().optional(),
        controlDefinitionName: z.string().min(1).optional(),
        fileName: z.string().min(1).optional(),
      })
      .strict(),
  },
  'scan_move.executed': {
    category: 'move',
    freeTextFields: [],
    summarySchema: z
      .object({
        collectionType: z.enum(['micronix_plate', 'cryovial_box']),
        atomicMode: z.enum(['all_or_nothing', 'best_effort']).optional(),
        movedCount: nonNegInt,
        errorCount: nonNegInt.optional(),
        sourceCollections: z.array(collectionRefSchema).optional(),
        sourceCollectionsTotal: nonNegInt.optional(),
        sourceCollectionsTruncated: z.boolean().optional(),
        targetCollections: z.array(collectionRefSchema).optional(),
        targetCollectionsTotal: nonNegInt.optional(),
        targetCollectionsTruncated: z.boolean().optional(),
        containerMoves: z
          .array(
            z
              .object({
                containerId: z.number().int().positive(),
                barcode: z.string().min(1),
                fromCollection: z.string().nullable(),
                fromPosition: z.string().nullable(),
                toCollection: z.string().min(1),
                toPosition: z.string().min(1),
              })
              .strict(),
          )
          .optional(),
        containerMovesTruncated: z.boolean().optional(),
      })
      .strict(),
  },
  'paper.moved': {
    category: 'move',
    freeTextFields: [],
    summarySchema: z
      .object({
        collectionType: z.literal('sheet'),
        atomicMode: z.enum(['all_or_nothing', 'best_effort']).optional(),
        movedCount: nonNegInt,
        errorCount: nonNegInt.optional(),
        sourceCollections: z.array(collectionRefSchema).optional(),
        sourceCollectionsTotal: nonNegInt.optional(),
        sourceCollectionsTruncated: z.boolean().optional(),
        targetCollections: z.array(collectionRefSchema).optional(),
        targetCollectionsTotal: nonNegInt.optional(),
        targetCollectionsTruncated: z.boolean().optional(),
      })
      .strict(),
  },
  'collection.moved': {
    category: 'move',
    freeTextFields: [],
    summarySchema: z
      .object({
        collectionType: z.string().min(1).optional(),
        movedCount: nonNegInt,
        errorCount: nonNegInt.optional(),
        fromLocationPath: z.string().nullable().optional(),
        toLocationPath: z.string().nullable().optional(),
        collections: z.array(collectionRefSchema).optional(),
        collectionsTotal: nonNegInt.optional(),
        collectionsTruncated: z.boolean().optional(),
      })
      .strict(),
  },
  'sheet.moved': {
    category: 'move',
    freeTextFields: [],
    summarySchema: z
      .object({
        movedCount: nonNegInt,
        targetCollectionType: z.enum(['box', 'bag']),
        targetCollectionName: z.string().min(1).optional(),
        sourceCollections: z.array(collectionRefSchema).optional(),
        sourceCollectionsTotal: nonNegInt.optional(),
        sourceCollectionsTruncated: z.boolean().optional(),
      })
      .strict(),
  },
  'container.archived': {
    category: 'move',
    freeTextFields: [],
    // One Container (from its detail page), or a bulk archive: counts and capped source Collections,
    // never a list of barcodes or sublabels (ADR 0015).
    summarySchema: z.union([
      z
        .object({
          containerType: archivedContainerTypeSchema,
          reason: archiveReasonSchema.optional(),
          remainingQuantity: fieldChangeSchema.optional(),
          sourceCollection: collectionRefSchema.optional(),
          sourcePosition: z.string().min(1).optional(),
        })
        .strict(),
      z
        .object({
          archivedCount: z.number().int().positive(),
          selection: z.enum(['containers', 'collection', 'barcodes']),
          scope: z.enum(['all', 'unplaced']).optional(),
          containerTypes: z.array(archivedContainerTypeSchema).max(4),
          reason: archiveReasonSchema.optional(),
          zeroedCount: nonNegInt.optional(),
          skippedCount: nonNegInt.optional(),
          sourceCollections: z.array(collectionRefSchema).optional(),
          sourceCollectionsTotal: nonNegInt.optional(),
          sourceCollectionsTruncated: z.boolean().optional(),
        })
        .strict(),
    ]),
  },
  'container.restored': {
    category: 'move',
    freeTextFields: [],
    summarySchema: z
      .object({
        containerType: z.enum(['micronix_tube', 'cryovial_tube', 'paper', 'static_well']),
        targetCollection: collectionRefSchema,
        targetPosition: z.string().min(1).optional(),
        remainingQuantity: fieldChangeSchema.optional(),
      })
      .strict(),
  },
  'location.created': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        path: z.string().min(1).optional(),
        storageType: z.string().nullable().optional(),
        canContainCollections: z.boolean().optional(),
        isExternal: z.boolean().optional(),
        parentPath: z.string().nullable().optional(),
        createdCount: nonNegInt.optional(),
      })
      .strict(),
  },
  'location.updated': {
    category: 'data',
    freeTextFields: ['changes.description'],
    summarySchema: z
      .object({
        path: z.string().min(1).optional(),
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'location.deleted': {
    category: 'delete',
    freeTextFields: [],
    summarySchema: z
      .object({
        path: z.string().min(1).optional(),
        storageType: z.string().nullable().optional(),
      })
      .strict(),
  },

  // ---------------------------------------------------------------------------
  // #172 — Core data edits, deletes, reference data, and redaction
  // ---------------------------------------------------------------------------
  'study.created': {
    category: 'data',
    freeTextFields: ['description'],
    summarySchema: z
      .object({
        shortCode: z.string().min(1),
        title: z.string().min(1).optional(),
        isLongitudinal: z.boolean().optional(),
        leadPerson: z.string().min(1).optional(),
        description: z.string().nullable().optional(),
      })
      .strict(),
  },
  'study.updated': {
    category: 'data',
    freeTextFields: ['changes.description'],
    summarySchema: z
      .object({
        shortCode: z.string().min(1).optional(),
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'study.deleted': {
    category: 'delete',
    freeTextFields: [],
    summarySchema: z
      .object({
        shortCode: z.string().min(1),
        isTutorial: z.boolean().optional(),
        subjectsDeleted: nonNegInt,
        specimensDeleted: nonNegInt,
        containersDeleted: nonNegInt,
        targetsTruncated: z.boolean().optional(),
        destructive: z.boolean().optional(),
      })
      .strict(),
  },
  'subject.created': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        studyShortCode: z.string().min(1).optional(),
      })
      .strict(),
  },
  'subject.updated': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        studyShortCode: z.string().min(1).optional(),
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'subject.merged': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        studyShortCode: z.string().min(1).optional(),
        sourceSubjectName: z.string().min(1),
        targetSubjectName: z.string().min(1),
        specimensMoved: nonNegInt.optional(),
        specimensMerged: nonNegInt.optional(),
        containersMoved: nonNegInt.optional(),
      })
      .strict(),
  },
  'specimen.registered': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        specimenType: z.string().min(1).optional(),
        containerType: z.string().min(1).optional(),
        containersCreated: nonNegInt,
        specimenReused: z.boolean().optional(),
        studyShortCode: z.string().min(1).optional(),
        controlBatchName: z.string().min(1).optional(),
        collectionName: z.string().min(1).optional(),
      })
      .strict(),
  },
  'container.updated': {
    category: 'data',
    freeTextFields: ['changes.comment'],
    summarySchema: z
      .object({
        containerType: z.string().min(1).optional(),
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'container.tag_added': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        tagName: z.string().min(1),
        tagId: z.number().int().positive().optional(),
      })
      .strict(),
  },
  'container.tag_removed': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        tagName: z.string().min(1),
        tagId: z.number().int().positive().optional(),
      })
      .strict(),
  },
  'collection.created': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        collectionType: z.string().min(1),
        locationPath: z.string().nullable().optional(),
      })
      .strict(),
  },
  'collection.updated': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        collectionType: z.string().min(1),
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'collection.deleted_with_contents': {
    category: 'delete',
    freeTextFields: [],
    summarySchema: z
      .object({
        collectionType: z.string().min(1),
        containersDeleted: nonNegInt,
        specimensDeleted: nonNegInt,
        subjectsDeleted: nonNegInt.optional(),
        sheetsDeleted: nonNegInt.optional(),
        targetsTruncated: z.boolean().optional(),
        destructive: z.boolean().optional(),
      })
      .strict(),
  },
  'collection.deleted_empty': {
    category: 'delete',
    freeTextFields: [],
    summarySchema: z
      .object({
        collectionType: z.string().min(1).optional(),
        emptyCollectionsDeleted: nonNegInt,
        collectionNames: z.array(z.string().min(1)).optional(),
        collectionNamesTruncated: z.boolean().optional(),
        targetsTruncated: z.boolean().optional(),
        destructive: z.boolean().optional(),
      })
      .strict(),
  },
  'derivation.created': {
    category: 'data',
    freeTextFields: ['protocol', 'notes'],
    summarySchema: z
      .object({
        derivationType: z.string().min(1),
        parentContainerLabel: z.string().min(1).optional(),
        childContainerLabel: z.string().min(1).optional(),
        specimenType: z.string().min(1).optional(),
        protocol: z.string().nullable().optional(),
        notes: z.string().nullable().optional(),
      })
      .strict(),
  },
  'derivation.updated': {
    category: 'data',
    freeTextFields: ['changes.protocol', 'changes.notes', 'changes.properties'],
    summarySchema: z
      .object({
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'derivation.deleted': {
    category: 'delete',
    freeTextFields: [],
    summarySchema: z
      .object({
        derivationType: z.string().min(1).optional(),
        parentContainerId: z.number().int().positive().optional(),
        childContainerId: z.number().int().positive().optional(),
        destructive: z.boolean().optional(),
      })
      .strict(),
  },
  'control_definition.created': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        controlType: z.string().min(1),
        createdCount: nonNegInt.optional(),
      })
      .strict(),
  },
  'control_definition.updated': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        controlType: z.string().min(1).optional(),
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'control_batch.created': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        controlDefinitionName: z.string().min(1).optional(),
        productionDate: z.string().nullable().optional(),
      })
      .strict(),
  },
  'control_batch.updated': {
    category: 'data',
    freeTextFields: ['changes.properties'],
    summarySchema: z
      .object({
        controlDefinitionName: z.string().min(1).optional(),
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'control_batch.deleted': {
    category: 'delete',
    freeTextFields: [],
    summarySchema: z
      .object({
        controlDefinitionName: z.string().min(1).optional(),
        specimensDeleted: nonNegInt,
        containersDeleted: nonNegInt,
        targetsTruncated: z.boolean().optional(),
        destructive: z.boolean().optional(),
      })
      .strict(),
  },
  'control_batch.specimen_deleted': {
    category: 'delete',
    freeTextFields: [],
    summarySchema: z
      .object({
        controlBatchName: z.string().min(1).optional(),
        containersDeleted: nonNegInt,
        targetsTruncated: z.boolean().optional(),
        destructive: z.boolean().optional(),
      })
      .strict(),
  },
  'qpcr_experiment.created': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        templateFormat: z.string().min(1).optional(),
        status: z.string().min(1).optional(),
        targetCount: nonNegInt.optional(),
      })
      .strict(),
  },
  'qpcr_experiment.updated': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'qpcr_experiment.deleted': {
    category: 'delete',
    freeTextFields: [],
    summarySchema: z
      .object({
        status: z.string().min(1).optional(),
        runsDeleted: nonNegInt.optional(),
        wellsDeleted: nonNegInt.optional(),
      })
      .strict(),
  },
  'qpcr_experiment.plate_saved': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        wellCount: nonNegInt,
      })
      .strict(),
  },
  'qpcr_experiment.wells_updated': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        updatedCount: nonNegInt,
        clearedCount: nonNegInt.optional(),
      })
      .strict(),
  },
  'qpcr_experiment.results_uploaded': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        instrumentType: z.string().min(1).optional(),
        fileName: z.string().min(1).optional(),
        runCount: nonNegInt.optional(),
        wellResultCount: nonNegInt.optional(),
      })
      .strict(),
  },
  'reagent.created': {
    category: 'data',
    freeTextFields: [],
    summarySchema: z
      .object({
        reagentType: z.string().min(1),
        vendor: z.string().nullable().optional(),
      })
      .strict(),
  },
  'reagent.updated': {
    category: 'data',
    freeTextFields: ['changes.properties'],
    summarySchema: z
      .object({
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'reference_data.created': {
    category: 'reference',
    freeTextFields: ['description'],
    summarySchema: z
      .object({
        entityType: z.string().min(1),
        name: z.string().min(1),
        symbol: z.string().min(1).optional(),
        category: z.string().min(1).optional(),
        description: z.string().nullable().optional(),
      })
      .strict(),
  },
  'reference_data.updated': {
    category: 'reference',
    freeTextFields: ['changes.description'],
    summarySchema: z
      .object({
        entityType: z.string().min(1),
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'reference_data.deleted': {
    category: 'reference',
    freeTextFields: [],
    summarySchema: z
      .object({
        entityType: z.string().min(1),
        name: z.string().min(1),
        symbol: z.string().min(1).optional(),
        destructive: z.boolean().optional(),
      })
      .strict(),
  },
  'specimen_type.container_type_added': {
    category: 'reference',
    freeTextFields: [],
    summarySchema: z
      .object({
        specimenTypeName: z.string().min(1).optional(),
        containerType: z.string().min(1),
      })
      .strict(),
  },
  'specimen_type.container_type_removed': {
    category: 'reference',
    freeTextFields: [],
    summarySchema: z
      .object({
        specimenTypeName: z.string().min(1).optional(),
        containerType: z.string().min(1),
      })
      .strict(),
  },
  'activity.redacted': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        redactedEventId: z.number().int().positive(),
        redactedAction: z.string().min(1),
        redactedFields: z.array(z.string().min(1)).optional(),
      })
      .strict(),
  },

  // ---------------------------------------------------------------------------
  // #173 — Security, settings, Connected apps, and system events
  // ---------------------------------------------------------------------------
  'auth.login_succeeded': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        method: z.string().min(1).optional(),
      })
      .strict(),
  },
  'auth.login_failed': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        reason: z.string().min(1),
        unknownAccount: z.boolean().optional(),
      })
      .strict(),
  },
  'auth.logout': {
    category: 'security',
    freeTextFields: [],
    summarySchema: emptySummarySchema,
  },
  'auth.user_switched': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        fromUserId: z.number().int().positive(),
        fromUserName: z.string().min(1).optional(),
        toUserId: z.number().int().positive(),
        toUserName: z.string().min(1).optional(),
      })
      .strict(),
  },
  'auth.self_registered': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        pendingApproval: z.boolean().optional(),
      })
      .strict(),
  },
  'user.created': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        role: z.enum(['admin', 'member', 'viewer']),
        approved: z.boolean().optional(),
      })
      .strict(),
  },
  'user.approved': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        role: z.enum(['admin', 'member', 'viewer']).optional(),
      })
      .strict(),
  },
  'user.updated': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        changes: z.record(z.string(), fieldChangeSchema),
      })
      .strict(),
  },
  'user.password_changed': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        selfService: z.boolean().optional(),
      })
      .strict(),
  },
  'user.password_reset': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        sessionsRevoked: nonNegInt.optional(),
      })
      .strict(),
  },
  'user.deleted': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        role: z.enum(['admin', 'member', 'viewer']).optional(),
        sessionsRevoked: nonNegInt.optional(),
        connectedAppsRevoked: nonNegInt.optional(),
        destructive: z.boolean().optional(),
      })
      .strict(),
  },
  'user.restored': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        role: z.enum(['admin', 'member', 'viewer']).optional(),
      })
      .strict(),
  },
  'session.revoked': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        targetUserId: z.number().int().positive().optional(),
        targetUserName: z.string().min(1).optional(),
        revokedCount: nonNegInt.optional(),
      })
      .strict(),
  },
  'setting.updated': {
    category: 'settings',
    freeTextFields: [],
    summarySchema: z
      .object({
        key: z.string().min(1),
        scope: z.enum(['system', 'shared']).optional(),
        changes: z.record(z.string(), fieldChangeSchema).optional(),
        before: z.unknown().optional(),
        after: z.unknown().optional(),
      })
      .strict(),
  },
  'container_type_unit.added': {
    category: 'settings',
    freeTextFields: [],
    summarySchema: z
      .object({
        containerType: z.string().min(1),
        unitId: z.number().int().positive(),
        unitSymbol: z.string().min(1).optional(),
      })
      .strict(),
  },
  'container_type_unit.removed': {
    category: 'settings',
    freeTextFields: [],
    summarySchema: z
      .object({
        containerType: z.string().min(1),
        unitId: z.number().int().positive(),
        unitSymbol: z.string().min(1).optional(),
      })
      .strict(),
  },
  'connected_app.authorized': {
    category: 'connected_app',
    freeTextFields: [],
    summarySchema: z
      .object({
        clientId: z.string().min(1),
        clientName: z.string().min(1),
        scope: z.string().min(1).optional(),
      })
      .strict(),
  },
  'connected_app.authorization_denied': {
    category: 'connected_app',
    freeTextFields: [],
    summarySchema: z
      .object({
        clientId: z.string().min(1),
        clientName: z.string().min(1),
      })
      .strict(),
  },
  'connected_app.revoked': {
    category: 'connected_app',
    freeTextFields: [],
    summarySchema: z
      .object({
        clientId: z.string().min(1).optional(),
        clientName: z.string().min(1).optional(),
        revokedBy: z.enum(['self', 'admin', 'reuse_detection']),
      })
      .strict(),
  },
  'connected_app.revoked_all': {
    category: 'connected_app',
    freeTextFields: [],
    summarySchema: z
      .object({
        count: nonNegInt,
        revokedBy: z.enum(['self', 'admin', 'password_reset', 'user_deleted']),
      })
      .strict(),
  },
  'connected_app.refresh_reused': {
    category: 'connected_app',
    freeTextFields: [],
    summarySchema: z
      .object({
        clientId: z.string().min(1).optional(),
        clientName: z.string().min(1).optional(),
        reason: z.string().min(1).optional(),
      })
      .strict(),
  },
  'transfer.refused': {
    category: 'connected_app',
    freeTextFields: [],
    summarySchema: z
      .object({
        transferId: z.string().min(1),
        reason: z.string().min(1),
        purpose: z.string().min(1).optional(),
      })
      .strict(),
  },
  'system.initialized': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        adminName: z.string().min(1).optional(),
        specimenTypesCount: nonNegInt.optional(),
        locationsCount: nonNegInt.optional(),
      })
      .strict(),
  },
  'error_log.resolved': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        errorLogId: z.number().int().positive(),
        resolved: z.boolean(),
      })
      .strict(),
  },
  'error_log.cleaned_up': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        deletedCount: nonNegInt,
        retentionDays: nonNegInt.optional(),
      })
      .strict(),
  },
  'api_token.created': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        name: z.string().min(1),
        scope: z.string().min(1),
        expiresAt: z.number().int().positive().optional(),
      })
      .strict(),
  },
  'api_token.revoked': {
    category: 'security',
    freeTextFields: [],
    summarySchema: z
      .object({
        name: z.string().min(1),
        scope: z.string().min(1).optional(),
      })
      .strict(),
  },
} as const satisfies Record<string, ActivityActionDefinition>

export type ActivityAction = keyof typeof ACTIVITY_ACTION_REGISTRY

export function isRegisteredActivityAction(action: string): action is ActivityAction {
  return Object.prototype.hasOwnProperty.call(ACTIVITY_ACTION_REGISTRY, action)
}

export function getActivityActionDefinition(action: string): ActivityActionDefinition | undefined {
  if (!isRegisteredActivityAction(action)) {
    return undefined
  }
  return ACTIVITY_ACTION_REGISTRY[action]
}
