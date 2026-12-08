import { z } from 'zod'
import { archiveReasonSchema } from '@sampledb/contract'
import {
  ACTIVITY_ACTOR_TYPES,
  ACTIVITY_CHANNELS,
  ACTIVITY_OUTCOMES,
  PUBLIC_ACTIVITY_CATEGORIES,
  containerLastPlacementWireSchema,
} from '@sampledb/contract/wire'
import { listActivityEvents } from '../../activity/query'
import { loadContainerReadViewsByIds, type ContainerReadView } from '../../container-read-view'
import { lastPlacementOf } from '../../container-wire-mapper'
import { formatUserAttributionName } from '../../user-attribution'
import { resolveContainerByBarcode } from '../name-resolvers'
import { defineMcpTool, jsonToolResult } from '../types'

const DEFAULT_ACTIVITY_LIMIT = 25
const MAX_ACTIVITY_LIMIT = 50

const getContainerInputSchema = z.object({
  barcode: z
    .string()
    .trim()
    .min(1, 'Container barcode is required')
    .describe(
      'Tube barcode (micronix or cryovial, case-insensitive). Unknown barcodes fail with closest matches.',
    ),
  activityLimit: z
    .number()
    .int()
    .min(1)
    .max(MAX_ACTIVITY_LIMIT)
    .default(DEFAULT_ACTIVITY_LIMIT)
    .describe(
      `Maximum number of Activity events to return (default ${DEFAULT_ACTIVITY_LIMIT}, max ${MAX_ACTIVITY_LIMIT}).`,
    ),
})

const previousPositionSchema = z.object({
  collectionType: z.string().optional(),
  collectionName: z.string().optional(),
  position: z.string().optional(),
  locationPath: z.string().optional(),
  recordedAt: z.string().optional(),
  source: z.enum(['archive_snapshot', 'activity']),
  action: z.string().optional(),
})

const activityEventSchema = z.object({
  id: z.number(),
  occurredAt: z.string(),
  category: z.enum(PUBLIC_ACTIVITY_CATEGORIES),
  action: z.string(),
  outcome: z.enum(ACTIVITY_OUTCOMES),
  actor: z.object({
    type: z.enum(ACTIVITY_ACTOR_TYPES),
    name: z.string().optional(),
    deactivated: z.boolean().optional(),
  }),
  channel: z.enum(ACTIVITY_CHANNELS),
  connectedAppName: z.string().optional(),
  target: z
    .object({
      type: z.string().optional(),
      label: z.string().optional(),
    })
    .optional(),
  summary: z.record(z.string(), z.unknown()).optional(),
  redactedAt: z.string().optional(),
  count: z.number(),
})

const containerDetailSchema = z.object({
  id: z.number(),
  containerType: z.enum(['micronix_tube', 'cryovial_tube', 'paper', 'static_well', 'unknown']),
  barcode: z.string().optional(),
  custodyStatus: z.enum(['on_site', 'off_site', 'archived']),
  quantityStatus: z.enum(['in_use', 'exhausted', 'unknown']),
  totalQuantity: z.number().optional(),
  remainingQuantity: z.number().optional(),
  unit: z
    .object({
      symbol: z.string(),
      name: z.string(),
    })
    .optional(),
  comment: z.string().optional(),
  tags: z.array(z.string()),
  created: z.string().optional(),
  lastUpdated: z.string().optional(),
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
  placement: z
    .object({
      collectionType: z.string(),
      collectionName: z.string(),
      collectionBarcode: z.string().optional(),
      position: z.string().optional(),
      locationPath: z.string().optional(),
      offSite: z.boolean(),
    })
    .optional(),
  archive: z
    .object({
      archivedAt: z.string(),
      archiveReason: archiveReasonSchema.optional(),
      archivedBy: z.string().optional(),
      lastPlacement: containerLastPlacementWireSchema.optional(),
    })
    .optional(),
  specimen: z
    .object({
      id: z.number(),
      specimenType: z.string().optional(),
      collectionDate: z.string().optional(),
      created: z.string().optional(),
      lastUpdated: z.string().optional(),
      createdBy: z.string().optional(),
      updatedBy: z.string().optional(),
    })
    .optional(),
  source: z.record(z.string(), z.unknown()).optional(),
})

const getContainerOutputSchema = z.object({
  barcode: z.string(),
  deleted: z.boolean(),
  container: containerDetailSchema.optional(),
  additionalMatches: z.array(containerDetailSchema).optional(),
  previousPositions: z.array(previousPositionSchema),
  activity: z.array(activityEventSchema),
  activityTotal: z.number().int(),
  activityTruncated: z.boolean(),
  trackingStartedAt: z.string().optional(),
})

type ContainerDetailPayload = z.infer<typeof containerDetailSchema>
type PreviousPositionPayload = z.infer<typeof previousPositionSchema>

function deriveQuantityStatus(remaining: number | null | undefined): 'in_use' | 'exhausted' | 'unknown' {
  if (remaining == null) return 'unknown'
  return remaining > 0 ? 'in_use' : 'exhausted'
}

function buildContainerDetail(view: ContainerReadView): ContainerDetailPayload {
  const c = view.container
  const isArchived = c.archivedAt != null
  const isOffSite = !isArchived && view.location?.effectiveIsExternal === true
  const custodyStatus = isArchived ? 'archived' : isOffSite ? 'off_site' : 'on_site'

  const barcode =
    view.micronixTube?.barcode ?? view.cryovialTube?.barcode ?? undefined
  const createdBy = formatUserAttributionName(view.createdByUser)
  const updatedBy = formatUserAttributionName(view.updatedByUser)
  const archivedBy = formatUserAttributionName(view.archivedByUser)
  const lastPlacement = lastPlacementOf(c)

  const collectionBarcode =
    view.collection && 'barcode' in view.collection && typeof view.collection.barcode === 'string'
      ? view.collection.barcode
      : undefined

  const placement =
    !isArchived && view.placement.collection
      ? {
          collectionType: view.placement.collection.type,
          collectionName: view.placement.collection.name,
          ...(collectionBarcode ? { collectionBarcode } : {}),
          ...(view.placement.collection.position
            ? { position: view.placement.collection.position }
            : {}),
          ...(view.placement.locationPath ? { locationPath: view.placement.locationPath } : {}),
          offSite: isOffSite,
        }
      : undefined

  const archive = isArchived
    ? {
        archivedAt: c.archivedAt!,
        ...(c.archiveReason ? { archiveReason: c.archiveReason as z.infer<typeof archiveReasonSchema> } : {}),
        ...(archivedBy ? { archivedBy } : {}),
        ...(lastPlacement ? { lastPlacement } : {}),
      }
    : undefined

  const specimenCreatedBy = formatUserAttributionName(view.specimen?.createdByUser)
  const specimenUpdatedBy = formatUserAttributionName(view.specimen?.updatedByUser)
  const specimenPayload = view.specimen
    ? {
        id: view.specimen.id,
        ...(view.specimen.specimenType?.name ? { specimenType: view.specimen.specimenType.name } : {}),
        ...(view.specimen.collectionDate ? { collectionDate: view.specimen.collectionDate } : {}),
        ...(view.specimen.created ? { created: view.specimen.created } : {}),
        ...(view.specimen.lastUpdated ? { lastUpdated: view.specimen.lastUpdated } : {}),
        ...(specimenCreatedBy ? { createdBy: specimenCreatedBy } : {}),
        ...(specimenUpdatedBy ? { updatedBy: specimenUpdatedBy } : {}),
      }
    : undefined

  const sourcePayload = view.source ? (view.source as unknown as Record<string, unknown>) : undefined

  return {
    id: c.id,
    containerType: view.containerType,
    ...(barcode ? { barcode } : {}),
    custodyStatus,
    quantityStatus: deriveQuantityStatus(c.remainingQuantity),
    ...(c.totalQuantity != null ? { totalQuantity: c.totalQuantity } : {}),
    ...(c.remainingQuantity != null ? { remainingQuantity: c.remainingQuantity } : {}),
    ...(view.unit ? { unit: { symbol: view.unit.symbol, name: view.unit.name } } : {}),
    ...(c.comment ? { comment: c.comment } : {}),
    tags: [...view.tags.map((t) => t.name)].sort((a, b) => a.localeCompare(b)),
    ...(c.created ? { created: c.created } : {}),
    ...(c.lastUpdated ? { lastUpdated: c.lastUpdated } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(updatedBy ? { updatedBy } : {}),
    ...(placement ? { placement } : {}),
    ...(archive ? { archive } : {}),
    ...(specimenPayload ? { specimen: specimenPayload } : {}),
    ...(sourcePayload ? { source: sourcePayload } : {}),
  }
}

function extractPreviousPositions(
  views: readonly ContainerReadView[],
  events: ReadonlyArray<{
    occurredAt: string
    action: string
    count?: number | null
    targetType?: string | null
    targetId?: number | null
    summary?: Record<string, unknown>
  }>,
): PreviousPositionPayload[] {
  const previous: PreviousPositionPayload[] = []
  const seen = new Set<string>()
  const pushUnique = (entry: PreviousPositionPayload) => {
    const key = [
      entry.source,
      entry.action ?? '',
      entry.collectionType ?? '',
      entry.collectionName ?? '',
      entry.position ?? '',
      entry.locationPath ?? '',
      entry.recordedAt ?? '',
    ].join('|')
    if (seen.has(key)) return
    seen.add(key)
    previous.push(entry)
  }

  for (const view of views) {
    const lp = lastPlacementOf(view.container)
    if (lp && (lp.collectionName || lp.position || lp.locationPath)) {
      pushUnique({
        collectionType: lp.collectionType,
        ...(lp.collectionName ? { collectionName: lp.collectionName } : {}),
        ...(lp.position ? { position: lp.position } : {}),
        ...(lp.locationPath ? { locationPath: lp.locationPath } : {}),
        ...(view.container.archivedAt ? { recordedAt: view.container.archivedAt } : {}),
        source: 'archive_snapshot',
      })
    }
  }

  const containerIds = new Set(views.map((v) => v.container.id))
  const containerBarcodesLower = new Set(
    views
      .map((v) => (v.micronixTube?.barcode ?? v.cryovialTube?.barcode)?.trim().toLowerCase())
      .filter((b): b is string => b !== undefined),
  )

  for (const event of events) {
    const summary = event.summary
    if (!summary) continue

    // 1. Per-container move details (recorded by MCP apply_changes)
    if (Array.isArray(summary.containerMoves) && containerIds.size > 0) {
      let matchedPerContainer = false
      for (const entry of summary.containerMoves) {
        if (typeof entry !== 'object' || entry === null) continue
        const m = entry as Record<string, unknown>
        const idMatches = typeof m.containerId === 'number' && containerIds.has(m.containerId)
        const barcodeMatches =
          typeof m.barcode === 'string' &&
          containerBarcodesLower.has(m.barcode.trim().toLowerCase())
        if (!idMatches && !barcodeMatches) continue
        matchedPerContainer = true
        const fromCollection =
          typeof m.fromCollection === 'string' && m.fromCollection.length > 0
            ? m.fromCollection
            : undefined
        const fromPosition =
          typeof m.fromPosition === 'string' && m.fromPosition.length > 0
            ? m.fromPosition
            : undefined
        if (fromCollection || fromPosition) {
          pushUnique({
            ...(typeof summary.collectionType === 'string'
              ? { collectionType: summary.collectionType }
              : {}),
            ...(fromCollection ? { collectionName: fromCollection } : {}),
            ...(fromPosition ? { position: fromPosition } : {}),
            recordedAt: event.occurredAt,
            source: 'activity',
            action: event.action,
          })
        }
      }
      if (matchedPerContainer) continue
    }

    // 2. Single-container event fields (only attribute top-level from* fields when the event targets this Container or has count=1)
    const isSingleContainerEvent =
      event.count === 1 ||
      (event.targetType === 'container' &&
        event.targetId != null &&
        containerIds.has(event.targetId))

    if (!isSingleContainerEvent) continue

    const fromCollectionName =
      typeof summary.fromCollectionName === 'string'
        ? summary.fromCollectionName
        : typeof summary.lastCollectionName === 'string'
          ? summary.lastCollectionName
          : undefined
    const fromPosition =
      typeof summary.fromPosition === 'string'
        ? summary.fromPosition
        : typeof summary.lastPosition === 'string'
          ? summary.lastPosition
          : undefined
    const fromCollectionType =
      typeof summary.fromCollectionType === 'string' ? summary.fromCollectionType : undefined
    const fromLocationPath =
      typeof summary.fromLocationPath === 'string' ? summary.fromLocationPath : undefined

    if (fromCollectionName || fromPosition) {
      pushUnique({
        ...(fromCollectionType ? { collectionType: fromCollectionType } : {}),
        ...(fromCollectionName ? { collectionName: fromCollectionName } : {}),
        ...(fromPosition ? { position: fromPosition } : {}),
        ...(fromLocationPath ? { locationPath: fromLocationPath } : {}),
        recordedAt: event.occurredAt,
        source: 'activity',
        action: event.action,
      })
      continue
    }

    const sourceCollections = Array.isArray(summary.sourceCollections)
      ? summary.sourceCollections
      : Array.isArray(summary.fromCollections)
        ? summary.fromCollections
        : []
    if (sourceCollections.length === 1) {
      const ref = sourceCollections[0]
      if (typeof ref === 'object' && ref !== null) {
        const r = ref as Record<string, unknown>
        if (typeof r.name === 'string' && r.name.length > 0) {
          pushUnique({
            ...(typeof r.type === 'string' ? { collectionType: r.type } : {}),
            collectionName: r.name,
            recordedAt: event.occurredAt,
            source: 'activity',
            action: event.action,
          })
        }
      }
    }
  }

  return previous
}

export const getContainerTool = defineMcpTool({
  name: 'get_container',
  title: 'Get Container Details and History',
  description:
    'Look up a Container by micronix or cryovial tube barcode and return its Specimen, Source (Study/Subject or Control batch/Control definition), current placement (Collection, Grid position, Location path, Custody status), archive details and last-known placement snapshot, previous positions, and public Activity history. Unknown barcodes fail with closest matches.',
  access: 'read',
  inputSchema: getContainerInputSchema,
  outputSchema: getContainerOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const resolved = await resolveContainerByBarcode(ctx.db, args.barcode)
    const activityLimit = Math.min(Math.max(1, args.activityLimit), MAX_ACTIVITY_LIMIT)

    const views: ContainerReadView[] = []
    if (resolved.kind === 'live') {
      const viewMap = await loadContainerReadViewsByIds(ctx.db, resolved.containerIds)
      for (const id of resolved.containerIds) {
        const view = viewMap.get(id)
        if (view) views.push(view)
      }
    }

    const activityResult = await listActivityEvents(ctx.db, {
      allowAdminCategories: false,
      page: 1,
      limit: activityLimit,
      maxLimit: MAX_ACTIVITY_LIMIT,
      ...(resolved.kind === 'live'
        ? {
            targetGroups: [
              resolved.containerIds.map((id) => ({
                entityType: 'container' as const,
                entityId: String(id),
              })),
            ],
          }
        : {
            exactTargetLabels: [{ entityTypes: ['container'], label: resolved.barcode }],
          }),
    })

    const mappedActivity = activityResult.events.map((e) => ({
      id: e.id,
      occurredAt: e.occurredAt,
      category: e.category as (typeof PUBLIC_ACTIVITY_CATEGORIES)[number],
      action: e.action,
      outcome: e.outcome,
      actor: {
        type: e.actor.type,
        ...(e.actor.name ? { name: e.actor.name } : {}),
        ...(e.actor.deactivated ? { deactivated: true } : {}),
      },
      channel: e.channel,
      ...(e.connectedApp?.name ? { connectedAppName: e.connectedApp.name } : {}),
      ...(e.target && (e.target.type || e.target.label)
        ? {
            target: {
              ...(e.target.type ? { type: e.target.type } : {}),
              ...(e.target.label ? { label: e.target.label } : {}),
            },
          }
        : {}),
      ...(e.summary ? { summary: e.summary } : {}),
      ...(e.redactedAt ? { redactedAt: e.redactedAt } : {}),
      count: e.count,
    }))

    const details = views.map(buildContainerDetail)
    const previousPositions = extractPreviousPositions(
      views,
      activityResult.events.map((e) => ({
        occurredAt: e.occurredAt,
        action: e.action,
        count: e.count,
        targetType: e.target?.type ?? null,
        targetId: e.target?.id != null ? Number(e.target.id) : null,
        summary: e.summary,
      })),
    )

    const payload: z.infer<typeof getContainerOutputSchema> = {
      barcode: resolved.barcode,
      deleted: resolved.kind === 'historical',
      ...(details[0] ? { container: details[0] } : {}),
      ...(details.length > 1 ? { additionalMatches: details.slice(1) } : {}),
      previousPositions,
      activity: mappedActivity,
      activityTotal: activityResult.pagination.total,
      activityTruncated: activityResult.pagination.hasMore,
      ...(activityResult.trackingStartedAt
        ? { trackingStartedAt: activityResult.trackingStartedAt }
        : {}),
    }

    return jsonToolResult(payload)
  },
})
