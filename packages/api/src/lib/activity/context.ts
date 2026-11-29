/**
 * Per-request / per-tool-call ActorContext stored in AsyncLocalStorage,
 * following the pattern in `packages/api/src/db/write-transaction.ts`.
 *
 * Set at the four entry boundaries (request middleware, auth middleware, MCP tool calls,
 * and transfer routes) plus `runAsSystem` for background / CLI / setup work.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ActivityChannel, ActorRole, ActorType } from './types'

export type { ActivityChannel, ActorRole, ActorType }

export interface ActorContext {
  actorType: ActorType
  userId?: number
  actorName?: string
  actorRole?: ActorRole
  channel: ActivityChannel
  connectedAppId?: string
  connectedAppName?: string
  requestId?: string
  /** Set to true when recordActivity() or a committed withActivityScope() writes an event. */
  recordedActivity: boolean
  /** Optional reason when a mixed-scope route (e.g. personal preference write) opts out of the test guard. */
  activityGuardExemptReason?: string
}

export interface ActorContextInit {
  actorType: ActorType
  userId?: number
  actorName?: string
  actorRole?: ActorRole
  channel: ActivityChannel
  connectedAppId?: string
  connectedAppName?: string
  requestId?: string
  recordedActivity?: boolean
  activityGuardExemptReason?: string
}

const actorContextStorage = new AsyncLocalStorage<ActorContext>()

/** Read the active ActorContext for the current async execution context, if any. */
export function getActorContext(): ActorContext | undefined {
  return actorContextStorage.getStore()
}

/** Run `fn` with a fresh ActorContext bound in AsyncLocalStorage. */
export function runWithActorContext<T>(init: ActorContextInit, fn: () => T): T {
  const store: ActorContext = {
    actorType: init.actorType,
    channel: init.channel,
    ...(init.userId !== undefined ? { userId: init.userId } : {}),
    ...(init.actorName !== undefined ? { actorName: init.actorName } : {}),
    ...(init.actorRole !== undefined ? { actorRole: init.actorRole } : {}),
    ...(init.connectedAppId !== undefined ? { connectedAppId: init.connectedAppId } : {}),
    ...(init.connectedAppName !== undefined ? { connectedAppName: init.connectedAppName } : {}),
    ...(init.requestId !== undefined ? { requestId: init.requestId } : {}),
    recordedActivity: init.recordedActivity ?? false,
    ...(init.activityGuardExemptReason !== undefined
      ? { activityGuardExemptReason: init.activityGuardExemptReason }
      : {}),
  }
  return actorContextStorage.run(store, fn)
}

/**
 * Update fields on the active ActorContext in place (used when auth middleware or transfer
 * token lookup resolves the acting user inside an existing request context).
 * Returns true if an active context was updated, false if none was bound.
 */
export function updateActorContext(
  patch: Partial<Omit<ActorContext, 'recordedActivity' | 'activityGuardExemptReason'>>,
): boolean {
  const current = actorContextStorage.getStore()
  if (!current) {
    return false
  }
  if (patch.actorType !== undefined) current.actorType = patch.actorType
  if (patch.userId !== undefined) current.userId = patch.userId
  if (patch.actorName !== undefined) current.actorName = patch.actorName
  if (patch.actorRole !== undefined) current.actorRole = patch.actorRole
  if (patch.channel !== undefined) current.channel = patch.channel
  if (patch.connectedAppId !== undefined) current.connectedAppId = patch.connectedAppId
  if (patch.connectedAppName !== undefined) current.connectedAppName = patch.connectedAppName
  if (patch.requestId !== undefined) current.requestId = patch.requestId
  return true
}

/** Mark the active ActorContext as having recorded an Activity event. */
export function markActivityRecorded(): void {
  const current = actorContextStorage.getStore()
  if (current) {
    current.recordedActivity = true
  }
}

/**
 * Mark the active request as exempt from the test-mode activity guard (for mixed routes
 * such as `PUT /api/settings/:key` when handling a personal preference write).
 */
export function exemptCurrentRequestFromActivityGuard(reason: string): void {
  const current = actorContextStorage.getStore()
  if (current) {
    current.activityGuardExemptReason = reason
  }
}

/**
 * Run work outside a user request (setup, pruning, demo seed) as `{ actorType: 'system', channel: 'system' }`.
 */
export function runAsSystem<T>(
  fn: () => T,
  options?: { requestId?: string; actorName?: string },
): T {
  return runWithActorContext(
    {
      actorType: 'system',
      channel: 'system',
      ...(options?.actorName !== undefined ? { actorName: options.actorName } : {}),
      ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
    },
    fn,
  )
}
