import { z } from 'zod'
import { archiveReasonSchema } from '../container-custody'
import { userAttributionWireSchema } from '../wire/container-wire'

/** Maximum plate-map rows accepted by one `POST /api/integrations/v1/containers/resolve` request. */
export const MAX_RESOLVE_ROWS = 1536

/** Maximum candidate Containers listed for one ambiguous resolve row. */
export const MAX_RESOLVE_CANDIDATES = 20

/** Maximum ids per entity kind accepted by one `POST /api/integrations/v1/provenance/lookup` request. */
export const MAX_PROVENANCE_IDS_PER_KIND = 1000

export const integrationEntityIdSchema = z.number().int().positive()
export const integrationRoleSchema = z.enum(['admin', 'member', 'viewer'])
export const integrationUserStatusSchema = z.enum(['active', 'pending_approval', 'deleted'])
export const sqliteTimestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'Expected UTC timestamp in YYYY-MM-DD HH:MM:SS format')
export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected calendar date in YYYY-MM-DD format')
export const nonEmptyStringSchema = z.string().min(1)

export type IntegrationRole = z.infer<typeof integrationRoleSchema>
export type IntegrationUserStatus = z.infer<typeof integrationUserStatusSchema>

/**
 * Stable machine-readable `reason` codes returned alongside `errorCode` on `/api/integrations/v1`
 * responses where integration clients need to branch on specific outcomes (ADR 0014).
 */
export const integrationErrorReasonSchema = z.enum([
  'missing_api_token',
  'invalid_api_token',
  'token_scope',
  'invalid_credentials',
  'pending_approval',
  'missing_acting_user',
  'invalid_acting_user',
  'acting_user_inactive',
  'user_not_found',
  'route_not_found',
])

export type IntegrationErrorReason = z.infer<typeof integrationErrorReasonSchema>

export const integrationErrorBodySchema = z.object({
  error: z.string(),
  errorCode: z.string(),
  reason: integrationErrorReasonSchema.optional(),
  details: z.unknown().optional(),
  retryAfter: z.number().int().nonnegative().optional(),
  actingUserId: integrationEntityIdSchema.optional(),
})

export type IntegrationErrorBody = z.infer<typeof integrationErrorBodySchema>

// ---------------------------------------------------------------------------
// Auth verify & User lookup
// ---------------------------------------------------------------------------

export const integrationUserSchema = z
  .object({
    id: integrationEntityIdSchema,
    email: z.string(),
    username: z.string().optional(),
    name: z.string(),
    role: integrationRoleSchema,
    status: integrationUserStatusSchema,
    active: z.boolean(),
    approvedAt: sqliteTimestampSchema.optional(),
    deletedAt: sqliteTimestampSchema.optional(),
  })
  .strict()

export type IntegrationUser = z.infer<typeof integrationUserSchema>

export const authVerifyRequestSchema = z
  .object({
    emailOrUsername: nonEmptyStringSchema,
    password: nonEmptyStringSchema,
  })
  .strict()

export type AuthVerifyRequest = z.infer<typeof authVerifyRequestSchema>

export const authVerifyResponseSchema = z
  .object({
    user: integrationUserSchema,
  })
  .strict()

export type AuthVerifyResponse = z.infer<typeof authVerifyResponseSchema>

export const userGetResponseSchema = z
  .object({
    user: integrationUserSchema,
  })
  .strict()

export type UserGetResponse = z.infer<typeof userGetResponseSchema>

// ---------------------------------------------------------------------------
// Omit-on-wire Container, Specimen, and Source DTOs (ADR 0005, ADR 0007, ADR 0009)
// ---------------------------------------------------------------------------

const integrationSheetPlacementWireSchema = z
  .object({
    type: z.literal('sheet'),
    id: integrationEntityIdSchema,
    name: z.string(),
  })
  .strict()

const integrationMicronixPlatePlacementWireSchema = z
  .object({
    type: z.literal('micronix_plate'),
    id: integrationEntityIdSchema,
    name: z.string(),
    position: z.string().optional(),
  })
  .strict()

const integrationCryovialBoxPlacementWireSchema = z
  .object({
    type: z.literal('cryovial_box'),
    id: integrationEntityIdSchema,
    name: z.string(),
    position: z.string().optional(),
  })
  .strict()

const integrationTagWireSchema = z
  .object({
    id: integrationEntityIdSchema,
    name: z.string(),
  })
  .strict()

const integrationUnitWireSchema = z
  .object({
    id: integrationEntityIdSchema,
    symbol: z.string(),
    name: z.string(),
    category: z.string().optional(),
  })
  .passthrough()

const integrationLocationWireSchema = z
  .object({
    id: integrationEntityIdSchema,
    name: z.string(),
    path: z.string().optional(),
    /** True when the Location's root is an External Location, so the Container is off-site. */
    effectiveIsExternal: z.boolean().optional(),
  })
  .passthrough()

/** Last-known placement of an Archived container; a snapshot with no foreign key (ADR 0015). */
const integrationContainerLastPlacementWireSchema = z
  .object({
    collectionType: z.enum(['micronix_plate', 'cryovial_box', 'sheet']),
    collectionId: integrationEntityIdSchema.optional(),
    collectionName: z.string().optional(),
    position: z.string().optional(),
    locationPath: z.string().optional(),
  })
  .strict()

const sharedIntegrationContainerFields = {
  id: integrationEntityIdSchema,
  specimenId: integrationEntityIdSchema.optional(),
  comment: z.string().optional(),
  remainingQuantity: z.number().optional(),
  totalQuantity: z.number().optional(),
  unitId: integrationEntityIdSchema.optional(),
  locationPath: z.string().optional(),
  created: z.string().optional(),
  lastUpdated: z.string().optional(),
  createdByUser: userAttributionWireSchema.optional(),
  updatedByUser: userAttributionWireSchema.optional(),
  /** Set only on an Archived container, which has no collection or location (ADR 0015). */
  archivedAt: z.string().optional(),
  archiveReason: archiveReasonSchema.optional(),
  archivedByUser: userAttributionWireSchema.optional(),
  lastPlacement: integrationContainerLastPlacementWireSchema.optional(),
  tags: z.array(integrationTagWireSchema).optional(),
  unit: integrationUnitWireSchema.optional(),
  location: integrationLocationWireSchema.optional(),
}

export const integrationContainerWireSchema = z.discriminatedUnion('containerType', [
  z
    .object({
      ...sharedIntegrationContainerFields,
      containerType: z.literal('micronix_tube'),
      barcode: z.string(),
      collection: integrationMicronixPlatePlacementWireSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...sharedIntegrationContainerFields,
      containerType: z.literal('cryovial_tube'),
      barcode: z.string().optional(),
      collection: integrationCryovialBoxPlacementWireSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...sharedIntegrationContainerFields,
      containerType: z.literal('paper'),
      sublabel: z.string().optional(),
      collection: integrationSheetPlacementWireSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...sharedIntegrationContainerFields,
      containerType: z.literal('static_well'),
      collection: integrationMicronixPlatePlacementWireSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...sharedIntegrationContainerFields,
      containerType: z.literal('unknown'),
    })
    .strict(),
])

export type IntegrationContainerWire = z.infer<typeof integrationContainerWireSchema>

export const integrationSpecimenSummaryWireSchema = z
  .object({
    id: integrationEntityIdSchema,
    studySubjectId: integrationEntityIdSchema.optional(),
    controlBatchId: integrationEntityIdSchema.optional(),
    specimenTypeId: integrationEntityIdSchema,
    collectionDate: z.string().optional(),
    created: z.string(),
    lastUpdated: z.string(),
    createdByUser: userAttributionWireSchema.optional(),
    updatedByUser: userAttributionWireSchema.optional(),
    specimenType: z
      .object({
        id: integrationEntityIdSchema,
        name: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type IntegrationSpecimenSummaryWire = z.infer<typeof integrationSpecimenSummaryWireSchema>

export const subjectSourceWireSchema = z
  .object({
    type: z.literal('subject'),
    id: integrationEntityIdSchema,
    name: z.string(),
    study: z
      .object({
        id: integrationEntityIdSchema,
        title: z.string(),
        code: z.string(),
        leadPerson: z.string().optional(),
      })
      .strict(),
  })
  .strict()

export const controlTypeWireSchema = z.enum([
  'blood',
  'plasma_positive',
  'plasma_negative',
  'antibody',
  'extraction',
  'negative',
])

export const controlStrainShareWireSchema = z
  .object({
    strainId: integrationEntityIdSchema,
    name: z.string(),
    percentage: z.number().min(0).max(100).optional(),
  })
  .strict()

export type ControlStrainShareWire = z.infer<typeof controlStrainShareWireSchema>

export const controlSourceWireSchema = z
  .object({
    type: z.literal('control'),
    id: integrationEntityIdSchema,
    name: z.string(),
    controlType: controlTypeWireSchema,
    productionDate: z.string().optional(),
    definitionName: z.string().optional(),
    definition: z
      .object({
        id: integrationEntityIdSchema,
        name: z.string(),
      })
      .strict()
      .optional(),
    targetDensity: z.number().optional(),
    targetDensityUnit: z.string().optional(),
    targetDensityUnitId: integrationEntityIdSchema.optional(),
    strainComposition: z.string().optional(),
    strains: z.array(controlStrainShareWireSchema).min(1).optional(),
    propertiesError: nonEmptyStringSchema.optional(),
  })
  .strict()

export type ControlSourceWire = z.infer<typeof controlSourceWireSchema>

export const specimenSourceWireSchema = z.discriminatedUnion('type', [
  subjectSourceWireSchema,
  controlSourceWireSchema,
])

export type SpecimenSourceWire = z.infer<typeof specimenSourceWireSchema>

// ---------------------------------------------------------------------------
// POST /api/integrations/v1/containers/resolve
// ---------------------------------------------------------------------------

export const resolveIdentifierSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('barcode'),
      barcode: nonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('paper'),
      sheetId: integrationEntityIdSchema,
      sublabel: nonEmptyStringSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('position'),
      collectionName: nonEmptyStringSchema,
      collectionType: z.enum(['micronix_plate', 'cryovial_box']).optional(),
      position: nonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('container_id'),
      containerId: integrationEntityIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('subject'),
      studyShortCode: nonEmptyStringSchema,
      subjectName: nonEmptyStringSchema,
      specimenTypeName: nonEmptyStringSchema.optional(),
      collectionDate: isoDateSchema.optional(),
    })
    .strict(),
])

export type ResolveIdentifier = z.infer<typeof resolveIdentifierSchema>

export const resolveRowInputSchema = z
  .object({
    rowKey: nonEmptyStringSchema,
    identifier: resolveIdentifierSchema,
  })
  .strict()

export type ResolveRowInput = z.infer<typeof resolveRowInputSchema>

export const containersResolveRequestSchema = z
  .object({
    includeQpcr: z.boolean().optional(),
    rows: z.array(resolveRowInputSchema).min(1).max(MAX_RESOLVE_ROWS),
  })
  .strict()

export type ContainersResolveRequest = z.infer<typeof containersResolveRequestSchema>

export const qpcrWellResultWireSchema = z
  .object({
    targetName: nonEmptyStringSchema,
    cq: z.number().optional(),
    quantity: z.number().optional(),
    ampStatus: nonEmptyStringSchema.optional(),
  })
  .strict()

export type QpcrWellResultWire = z.infer<typeof qpcrWellResultWireSchema>

export const latestQpcrWireSchema = z
  .object({
    matchedBy: z.enum(['container', 'specimen']),
    qpcrExperimentId: integrationEntityIdSchema,
    qpcrRunId: integrationEntityIdSchema,
    qpcrRunCreated: z.string(),
    wellPosition: nonEmptyStringSchema,
    results: z.array(qpcrWellResultWireSchema).min(1),
  })
  .strict()

export type LatestQpcrWire = z.infer<typeof latestQpcrWireSchema>

export const resolvedContainerWireSchema = z
  .object({
    container: integrationContainerWireSchema,
    specimen: integrationSpecimenSummaryWireSchema,
    source: specimenSourceWireSchema.optional(),
    latestQpcr: latestQpcrWireSchema.optional(),
  })
  .strict()

export type ResolvedContainerWire = z.infer<typeof resolvedContainerWireSchema>

export const resolveIssueCodeSchema = z.enum([
  'not_found',
  'ambiguous',
  'invalid_position',
  'duplicate_container',
  'container_exhausted',
  'container_archived',
  'no_qpcr_result',
])

export type ResolveIssueCode = z.infer<typeof resolveIssueCodeSchema>

export const resolveIssueSchema = z
  .object({
    code: resolveIssueCodeSchema,
    message: z.string(),
    rowIndex: z.number().int().nonnegative(),
    field: z.string().optional(),
    storageContainerId: integrationEntityIdSchema.optional(),
  })
  .strict()

export type ResolveIssue = z.infer<typeof resolveIssueSchema>

export const resolveRowResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      rowKey: nonEmptyStringSchema,
      status: z.literal('resolved'),
      match: resolvedContainerWireSchema,
      issues: z.array(resolveIssueSchema).optional(),
    })
    .strict(),
  z
    .object({
      rowKey: nonEmptyStringSchema,
      status: z.literal('not_found'),
      issues: z.array(resolveIssueSchema).optional(),
    })
    .strict(),
  z
    .object({
      rowKey: nonEmptyStringSchema,
      status: z.literal('ambiguous'),
      candidates: z.array(resolvedContainerWireSchema).min(2).max(MAX_RESOLVE_CANDIDATES),
      totalCandidates: z.number().int().min(2),
      issues: z.array(resolveIssueSchema).optional(),
    })
    .strict(),
])

export type ResolveRowResult = z.infer<typeof resolveRowResultSchema>

export const resolveSummarySchema = z
  .object({
    total: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    notFound: z.number().int().nonnegative(),
    ambiguous: z.number().int().nonnegative(),
    subjectSpecimens: z.number().int().nonnegative(),
    controlSpecimens: z.number().int().nonnegative(),
    warnings: z.number().int().nonnegative(),
  })
  .strict()

export type ResolveSummary = z.infer<typeof resolveSummarySchema>

export const containersResolveResponseSchema = z
  .object({
    valid: z.boolean(),
    rows: z.array(resolveRowResultSchema),
    summary: resolveSummarySchema,
  })
  .strict()

export type ContainersResolveResponse = z.infer<typeof containersResolveResponseSchema>

// ---------------------------------------------------------------------------
// POST /api/integrations/v1/provenance/lookup
// ---------------------------------------------------------------------------

const provenanceIdListSchema = z.array(integrationEntityIdSchema).max(MAX_PROVENANCE_IDS_PER_KIND)

export const provenanceLookupRequestSchema = z
  .object({
    studyIds: provenanceIdListSchema.optional(),
    studySubjectIds: provenanceIdListSchema.optional(),
    specimenIds: provenanceIdListSchema.optional(),
    containerIds: provenanceIdListSchema.optional(),
  })
  .strict()

export type ProvenanceLookupRequest = z.infer<typeof provenanceLookupRequestSchema>

export const provenanceStudySchema = z
  .object({
    id: integrationEntityIdSchema,
    shortCode: nonEmptyStringSchema,
    title: z.string(),
    leadPerson: z.string().optional(),
  })
  .strict()

export type ProvenanceStudy = z.infer<typeof provenanceStudySchema>

export const provenanceStudySubjectSchema = z
  .object({
    id: integrationEntityIdSchema,
    studyId: integrationEntityIdSchema,
    studyShortCode: nonEmptyStringSchema,
    studyTitle: z.string(),
    name: z.string(),
    containerIds: z.array(integrationEntityIdSchema),
  })
  .strict()

export type ProvenanceStudySubject = z.infer<typeof provenanceStudySubjectSchema>

export const provenanceSpecimenSchema = z
  .object({
    id: integrationEntityIdSchema,
    specimenTypeId: integrationEntityIdSchema,
    specimenTypeName: z.string(),
    collectionDate: z.string().optional(),
    studySubjectId: integrationEntityIdSchema.optional(),
    studyId: integrationEntityIdSchema.optional(),
    controlBatchId: integrationEntityIdSchema.optional(),
    source: specimenSourceWireSchema.optional(),
    containerIds: z.array(integrationEntityIdSchema),
  })
  .strict()

export type ProvenanceSpecimen = z.infer<typeof provenanceSpecimenSchema>

export const provenanceContainerSchema = z
  .object({
    id: integrationEntityIdSchema,
    specimenId: integrationEntityIdSchema,
    studySubjectId: integrationEntityIdSchema.optional(),
    studyId: integrationEntityIdSchema.optional(),
    controlBatchId: integrationEntityIdSchema.optional(),
    container: integrationContainerWireSchema,
    specimen: integrationSpecimenSummaryWireSchema,
    source: specimenSourceWireSchema.optional(),
  })
  .strict()

export type ProvenanceContainer = z.infer<typeof provenanceContainerSchema>

export const provenanceLookupResponseSchema = z
  .object({
    studies: z.array(provenanceStudySchema),
    studySubjects: z.array(provenanceStudySubjectSchema),
    specimens: z.array(provenanceSpecimenSchema),
    containers: z.array(provenanceContainerSchema),
  })
  .strict()

export type ProvenanceLookupResponse = z.infer<typeof provenanceLookupResponseSchema>
