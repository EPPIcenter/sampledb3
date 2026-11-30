/**
 * Core domain types and constants for SampleDB Activity events (#166, #169).
 */

export const ACTIVITY_CATEGORIES = [
  'data',
  'import',
  'move',
  'delete',
  'reference',
  'security',
  'settings',
  'connected_app',
] as const

export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number]

export const ACTIVITY_OUTCOMES = ['succeeded', 'partial', 'failed', 'denied'] as const

export type ActivityOutcome = (typeof ACTIVITY_OUTCOMES)[number]

export const ACTOR_TYPES = ['user', 'system', 'anonymous'] as const

export type ActorType = (typeof ACTOR_TYPES)[number]

export const ACTOR_ROLES = ['admin', 'member', 'viewer'] as const

export type ActorRole = (typeof ACTOR_ROLES)[number]

export const ACTIVITY_CHANNELS = ['web', 'mcp', 'transfer', 'system'] as const

export type ActivityChannel = (typeof ACTIVITY_CHANNELS)[number]

export const ACTIVITY_ENTITY_TYPES = [
  'container',
  'specimen',
  'subject',
  'study',
  'micronix_plate',
  'cryovial_box',
  'box',
  'bag',
  'sheet',
  'location',
  'control_definition',
  'control_batch',
  'derivation',
  'qpcr_experiment',
  'reagent',
  'specimen_type',
  'storage_type',
  'strain',
  'tag',
  'unit',
  'user',
  'session',
  'setting',
  'connected_app',
  'api_token',
  'transfer',
  'activity_event',
  'error_log',
] as const

export type ActivityEntityType = (typeof ACTIVITY_ENTITY_TYPES)[number]

export const ACTIVITY_TARGET_RELATIONS = [
  'primary',
  'created',
  'updated',
  'moved',
  'deleted',
  'merged_from',
  'merged_into',
  'parent',
  'child',
  'source_collection',
  'target_collection',
  'source_location',
  'target_location',
  'study',
  'subject',
  'specimen',
  'container',
  'affected',
] as const

export type ActivityTargetRelation = (typeof ACTIVITY_TARGET_RELATIONS)[number]

export interface ActivityTarget {
  entityType: ActivityEntityType
  entityId: string | number
  relation: ActivityTargetRelation
}

export interface ActorOverride {
  actorType?: ActorType
  userId?: number | null
  actorName?: string | null
  actorRole?: ActorRole | null
  channel?: ActivityChannel
  connectedAppId?: string | null
  connectedAppName?: string | null
  requestId?: string | null
}

/** Maximum UTF-8 byte length of a serialized Activity event `summary` JSON payload. */
export const MAX_SUMMARY_BYTES = 4096

/** Batch size for chunked inserts into `activity_event_targets`. */
export const TARGET_INSERT_CHUNK_SIZE = 500

/** Maximum descendant target links for large destructive delete cascades (exact counts stay in summary). */
export const MAX_DELETE_CASCADE_TARGETS = 500

/** Maximum character length for free-text values stored inside edit summaries. */
export const MAX_FREE_TEXT_PREVIEW_LENGTH = 200

/**
 * Truncate free-text fields (comment, description, notes, protocol) kept in edit summaries
 * to at most `maxLength` characters (default 200).
 */
export function truncateFreeText(
  value: string | null | undefined,
  maxLength: number = MAX_FREE_TEXT_PREVIEW_LENGTH,
): string | null | undefined {
  if (value == null) return value
  if (value.length <= maxLength) return value
  if (maxLength <= 3) return value.slice(0, maxLength)
  return `${value.slice(0, maxLength - 3)}...`
}
