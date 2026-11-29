/**
 * Activity event recorder and composable scope (`recordActivity` / `withActivityScope`).
 *
 * Writes into `activity_events` and `activity_event_targets` using the caller's `tx` handle
 * so data changes and their Activity event commit or roll back atomically.
 * Nested calls inside `withActivityScope` fold their target links into the outer scope
 * instead of writing duplicate events.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Database } from '../../db/client'
import { activityEvents, activityEventTargets } from '../../db/schema'
import { onTransactionCommit, withWriteTransaction } from '../../db/write-transaction'
import { utcNow } from '../datetime'
import { insertedRow } from '../inserted-row'
import { logWarn } from '../observability'
import { getActivityActionDefinition } from './actions'
import { getActorContext, markActivityRecorded } from './context'
import {
  MAX_SUMMARY_BYTES,
  TARGET_INSERT_CHUNK_SIZE,
  type ActivityCategory,
  type ActivityChannel,
  type ActivityEntityType,
  type ActivityOutcome,
  type ActivityTarget,
  type ActorOverride,
  type ActorRole,
  type ActorType,
} from './types'

export class UnregisteredActivityActionError extends Error {
  constructor(readonly action: string) {
    super(`Unregistered activity action: "${action}". Register it in lib/activity/actions.ts.`)
    this.name = 'UnregisteredActivityActionError'
  }
}

export class ActivitySummaryTooLargeError extends Error {
  constructor(
    readonly action: string,
    readonly byteLength: number,
    readonly maxBytes: number = MAX_SUMMARY_BYTES,
  ) {
    super(
      `Activity summary for "${action}" is ${byteLength} bytes, exceeding the ${maxBytes}-byte cap.`,
    )
    this.name = 'ActivitySummaryTooLargeError'
  }
}

export interface ActivityEventSpec {
  action: string
  /** Optional: defaults to the canonical category registered for `action`. */
  category?: ActivityCategory
  /** Defaults to `'succeeded'`. */
  outcome?: ActivityOutcome
  targetType?: ActivityEntityType | null
  targetId?: string | number | null
  targetLabel?: string | null
  summary?: Record<string, unknown> | null
  targets?: readonly ActivityTarget[]
  /** Defaults to `1`. Only > 1 for grouped failed sign-ins. */
  count?: number
  /** Defaults to `utcNow()`. */
  occurredAt?: string
  /** Explicit actor override (e.g. auth login/switch where actor changes mid-request). */
  actor?: ActorOverride
  /**
   * When true (default), calling `recordActivity` inside an active `withActivityScope`
   * folds its targets into the outer scope instead of inserting a separate event row.
   * Set to `false` to emit an independent event even inside a scope.
   */
  suppressInsideScope?: boolean
}

export interface RecordedActivityResult {
  /** Inserted `activity_events.id`, or `null` when folded into an outer `withActivityScope`. */
  eventId: number | null
  /** True when targets were folded into an outer scope instead of inserting a new event row. */
  foldedIntoScope: boolean
}

export interface ActivityScope {
  addTarget(target: ActivityTarget): void
  addTargets(targets: readonly ActivityTarget[]): void
  setTarget(target: {
    targetType?: ActivityEntityType | null
    targetId?: string | number | null
    targetLabel?: string | null
  }): void
  setOutcome(outcome: ActivityOutcome): void
  setSummary(summary: Record<string, unknown> | null): void
  setCount(count: number): void
  /** Mark this scope so it emits no event when `fn` resolves. */
  skip(): void
  /**
   * Run a sub-step whose contributed targets are only committed into the scope if `stepFn`
   * resolves. If `stepFn` throws, any targets contributed during that step are discarded
   * (useful for `per_subject` partial imports).
   */
  runAtomicStep<R>(stepFn: () => Promise<R>): Promise<R>
}

interface InternalScopeState {
  targets: ActivityTarget[]
  skipped: boolean
}

const activeScopeStorage = new AsyncLocalStorage<InternalScopeState>()

/** Return true when executing inside an active `withActivityScope` callback. */
export function isInsideActivityScope(): boolean {
  return activeScopeStorage.getStore() !== undefined
}

function normalizeTargetId(id: string | number | null | undefined): string | null {
  if (id === null || id === undefined) return null
  return String(id)
}

function deduplicateTargets(
  targets: readonly ActivityTarget[],
  primaryType: ActivityEntityType | null | undefined,
  primaryId: string | null,
): Array<{ entityType: ActivityEntityType; entityId: string; relation: ActivityTarget['relation'] }> {
  const seen = new Set<string>()
  const result: Array<{
    entityType: ActivityEntityType
    entityId: string
    relation: ActivityTarget['relation']
  }> = []
  let hasPrimaryEntityLink = false

  for (const target of targets) {
    const entityId = String(target.entityId)
    if (primaryType && primaryId !== null && target.entityType === primaryType && entityId === primaryId) {
      hasPrimaryEntityLink = true
    }
    const key = `${target.entityType}\0${entityId}\0${target.relation}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({
      entityType: target.entityType,
      entityId,
      relation: target.relation,
    })
  }

  if (primaryType && primaryId !== null && !hasPrimaryEntityLink) {
    result.push({
      entityType: primaryType,
      entityId: primaryId,
      relation: 'primary',
    })
  }

  return result
}

function truncateStringByBytes(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  if (maxChars <= 3) return value.slice(0, maxChars)
  return `${value.slice(0, maxChars - 3)}...`
}

function shrinkValue(value: unknown, maxStringChars: number, maxArrayItems: number, depth: number): unknown {
  if (typeof value === 'string') {
    return truncateStringByBytes(value, maxStringChars)
  }
  if (Array.isArray(value)) {
    if (depth >= 2) return value.slice(0, Math.min(3, maxArrayItems)).map((v) => shrinkValue(v, maxStringChars, 3, depth + 1))
    return value.slice(0, maxArrayItems).map((v) => shrinkValue(v, maxStringChars, maxArrayItems, depth + 1))
  }
  if (value !== null && typeof value === 'object') {
    if (depth >= 3) return '[truncated]'
    const out: Record<string, unknown> = {}
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 30)
    for (const [k, v] of entries) {
      out[k] = shrinkValue(v, maxStringChars, maxArrayItems, depth + 1)
    }
    return out
  }
  return value
}

/**
 * Trim a summary object until its UTF-8 JSON representation fits within `maxBytes`,
 * always keeping valid JSON and `_truncated: true`.
 */
function truncateSummaryToLimit(
  summary: Record<string, unknown>,
  maxBytes: number,
): Record<string, unknown> {
  // Pass 1: moderate shrink of long strings and large arrays
  const pass1: Record<string, unknown> = {
    ...(shrinkValue(summary, 160, 10, 0) as Record<string, unknown>),
    _truncated: true,
  }
  if (Buffer.byteLength(JSON.stringify(pass1), 'utf8') <= maxBytes) {
    return pass1
  }

  // Pass 2: aggressive shrink
  const pass2: Record<string, unknown> = {
    ...(shrinkValue(summary, 48, 3, 0) as Record<string, unknown>),
    _truncated: true,
  }
  if (Buffer.byteLength(JSON.stringify(pass2), 'utf8') <= maxBytes) {
    return pass2
  }

  // Pass 3: keep top-level primitives (numbers/booleans first, then short strings) up to budget
  const result: Record<string, unknown> = { _truncated: true }
  const entries = Object.entries(summary)
  const prioritized = [
    ...entries.filter(([, v]) => typeof v === 'number' || typeof v === 'boolean'),
    ...entries.filter(([, v]) => typeof v === 'string'),
  ]
  for (const [key, value] of prioritized) {
    const candidateValue =
      typeof value === 'string' ? truncateStringByBytes(value, 64) : value
    const candidate = { ...result, [key]: candidateValue }
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      result[key] = candidateValue
    }
  }
  return result
}

function validateAndBoundSummary(
  action: string,
  rawSummary: Record<string, unknown> | null | undefined,
  requestId: string | null,
): Record<string, unknown> | null {
  const def = getActivityActionDefinition(action)
  if (!def) {
    throw new UnregisteredActivityActionError(action)
  }

  const parsed = def.summarySchema.parse(rawSummary ?? {})
  if (rawSummary == null && Object.keys(parsed).length === 0) {
    return null
  }

  const serialized = JSON.stringify(parsed)
  const byteLength = Buffer.byteLength(serialized, 'utf8')
  if (byteLength <= MAX_SUMMARY_BYTES) {
    return parsed
  }

  if (process.env.NODE_ENV === 'test') {
    throw new ActivitySummaryTooLargeError(action, byteLength, MAX_SUMMARY_BYTES)
  }

  logWarn('Activity event summary exceeded 4 KB limit and was truncated', {
    action,
    byteLength,
    maxBytes: MAX_SUMMARY_BYTES,
    ...(requestId ? { requestId } : {}),
  })
  return truncateSummaryToLimit(parsed, MAX_SUMMARY_BYTES)
}

function resolveActorFields(override?: ActorOverride): {
  actorType: ActorType
  actorUserId: number | null
  actorName: string | null
  actorRole: ActorRole | null
  channel: ActivityChannel
  connectedAppId: string | null
  connectedAppName: string | null
  requestId: string | null
} {
  const current = getActorContext()
  const actorType: ActorType = override?.actorType ?? current?.actorType ?? 'system'
  const channel: ActivityChannel = override?.channel ?? current?.channel ?? 'system'
  const actorUserId =
    override?.userId !== undefined ? override.userId : (current?.userId ?? null)
  const actorName =
    override?.actorName !== undefined ? override.actorName : (current?.actorName ?? null)
  const actorRole =
    override?.actorRole !== undefined ? override.actorRole : (current?.actorRole ?? null)
  const connectedAppId =
    override?.connectedAppId !== undefined
      ? override.connectedAppId
      : (current?.connectedAppId ?? null)
  const connectedAppName =
    override?.connectedAppName !== undefined
      ? override.connectedAppName
      : (current?.connectedAppName ?? null)
  const requestId =
    override?.requestId !== undefined ? override.requestId : (current?.requestId ?? null)

  return {
    actorType,
    actorUserId,
    actorName,
    actorRole,
    channel,
    connectedAppId,
    connectedAppName,
    requestId,
  }
}

async function insertActivityEventAndTargets(
  tx: Database,
  spec: ActivityEventSpec,
): Promise<number> {
  const def = getActivityActionDefinition(spec.action)
  if (!def) {
    throw new UnregisteredActivityActionError(spec.action)
  }

  const actor = resolveActorFields(spec.actor)
  const summary = validateAndBoundSummary(spec.action, spec.summary, actor.requestId)
  const targetId = normalizeTargetId(spec.targetId)
  const targets = deduplicateTargets(spec.targets ?? [], spec.targetType, targetId)
  const count = spec.count ?? 1
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`Activity event count must be a positive integer, got ${count}`)
  }

  const eventId = await withWriteTransaction(tx, async (writeTx) => {
    const inserted = await writeTx
      .insert(activityEvents)
      .values({
        occurredAt: spec.occurredAt ?? utcNow(),
        category: spec.category ?? def.category,
        action: spec.action,
        outcome: spec.outcome ?? 'succeeded',
        actorType: actor.actorType,
        actorUserId: actor.actorUserId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        channel: actor.channel,
        connectedAppId: actor.connectedAppId,
        connectedAppName: actor.connectedAppName,
        targetType: spec.targetType ?? null,
        targetId,
        targetLabel: spec.targetLabel ?? null,
        requestId: actor.requestId,
        summary,
        count,
      })
      .returning({ id: activityEvents.id })

    const row = insertedRow(inserted, 'Activity event')

    for (let i = 0; i < targets.length; i += TARGET_INSERT_CHUNK_SIZE) {
      const chunk = targets.slice(i, i + TARGET_INSERT_CHUNK_SIZE)
      await writeTx
        .insert(activityEventTargets)
        .values(
          chunk.map((target) => ({
            eventId: row.id,
            entityType: target.entityType,
            entityId: target.entityId,
            relation: target.relation,
          })),
        )
        .onConflictDoNothing()
    }

    onTransactionCommit(markActivityRecorded)
    return row.id
  })

  return eventId
}

/**
 * Record one Activity event and its target links inside `tx`.
 *
 * When called inside an open `withActivityScope` (and `spec.suppressInsideScope !== false`),
 * validates the action and summary and contributes the targets to the outer scope instead of
 * writing a separate event row.
 */
export async function recordActivity(
  tx: Database,
  spec: ActivityEventSpec,
): Promise<RecordedActivityResult> {
  const outerScope = activeScopeStorage.getStore()
  if (outerScope && spec.suppressInsideScope !== false) {
    // Still validate action & summary so nested helpers cannot silently drift.
    const actor = resolveActorFields(spec.actor)
    validateAndBoundSummary(spec.action, spec.summary, actor.requestId)

    const targetId = normalizeTargetId(spec.targetId)
    const contributed = deduplicateTargets(spec.targets ?? [], spec.targetType, targetId)
    outerScope.targets.push(...contributed)
    return { eventId: null, foldedIntoScope: true }
  }

  const eventId = await insertActivityEventAndTargets(tx, spec)
  return { eventId, foldedIntoScope: false }
}

/**
 * Group a multi-step write (such as a bulk import, derivation, or control batch) into a single
 * Activity event. Nested `recordActivity` calls inside `fn` contribute their targets to this
 * scope instead of emitting separate events.
 *
 * If `fn` throws or calls `scope.skip()`, no event is written.
 */
export async function withActivityScope<T>(
  tx: Database,
  init: ActivityEventSpec,
  fn: (scope: ActivityScope) => Promise<T>,
): Promise<T> {
  const def = getActivityActionDefinition(init.action)
  if (!def) {
    throw new UnregisteredActivityActionError(init.action)
  }

  const outerScope = activeScopeStorage.getStore()
  const foldIntoOuter = Boolean(outerScope && init.suppressInsideScope !== false)

  const state: InternalScopeState = {
    targets: [...(init.targets ?? [])],
    skipped: false,
  }
  let targetType = init.targetType
  let targetId = init.targetId
  let targetLabel = init.targetLabel
  let outcome = init.outcome
  let summary = init.summary
  let count = init.count

  const scope: ActivityScope = {
    addTarget(target) {
      state.targets.push(target)
    },
    addTargets(targets) {
      state.targets.push(...targets)
    },
    setTarget(next) {
      if (next.targetType !== undefined) targetType = next.targetType
      if (next.targetId !== undefined) targetId = next.targetId
      if (next.targetLabel !== undefined) targetLabel = next.targetLabel
    },
    setOutcome(next) {
      outcome = next
    },
    setSummary(next) {
      summary = next
    },
    setCount(next) {
      count = next
    },
    skip() {
      state.skipped = true
    },
    async runAtomicStep<R>(stepFn: () => Promise<R>): Promise<R> {
      const stepState: InternalScopeState = { targets: [], skipped: false }
      const stepResult = await activeScopeStorage.run(stepState, stepFn)
      state.targets.push(...stepState.targets)
      return stepResult
    },
  }

  const result = await activeScopeStorage.run(state, () => fn(scope))
  if (state.skipped) {
    return result
  }

  const finalSpec: ActivityEventSpec = {
    ...init,
    targetType,
    targetId,
    targetLabel,
    outcome,
    summary,
    count,
    targets: state.targets,
  }

  if (foldIntoOuter && outerScope) {
    const actor = resolveActorFields(finalSpec.actor)
    validateAndBoundSummary(finalSpec.action, finalSpec.summary, actor.requestId)
    const normalizedId = normalizeTargetId(finalSpec.targetId)
    outerScope.targets.push(...deduplicateTargets(state.targets, finalSpec.targetType, normalizedId))
    return result
  }

  await insertActivityEventAndTargets(tx, finalSpec)
  return result
}
