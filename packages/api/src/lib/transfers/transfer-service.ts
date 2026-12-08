import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { renameSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { and, eq, gt, inArray, isNull, lte } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { getMonorepoRoot, resolveOperationalDatabasePath } from '../../db/open'
import { connectedApps, oauthClients, transfers, users } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { toStoredTimestamp } from '../datetime'
import { ConflictError, ValidationError } from '../error-handler'
import { getActorContext, recordActivity, type ActorOverride, type ActorRole } from '../activity'
import { resolveMcpEffectiveRole } from '../mcp/auth'
import { logInfo, logWarn } from '../observability'

/** Download transfer links live 10 minutes. */
export const DOWNLOAD_TRANSFER_TTL_SECONDS = 10 * 60

/** Upload transfer links live 30 minutes (used by #154 and #156). */
export const UPLOAD_TRANSFER_TTL_SECONDS = 30 * 60

/** Default maximum size for a single uploaded transfer file (10 MiB). */
export const DEFAULT_TRANSFER_MAX_UPLOAD_BYTES = 10 * 1024 * 1024

/** Periodic sweep interval for expired transfer links and staged files (5 minutes). */
export const TRANSFER_CLEANUP_INTERVAL_MS = 5 * 60 * 1000

/** Random token entropy: 32 bytes = 256 bits. */
export const TRANSFER_TOKEN_BYTES = 32

const DEFAULT_ORPHAN_MIN_AGE_MS = 60 * 1000

export type TransferDirection = 'download' | 'upload'

export type TransferPurpose =
  | 'export_containers'
  | 'export_specimens'
  | 'export_inventory'
  | 'export_filter'
  | 'export_summary'
  | 'bulk_import'
  | 'bulk_import_failed_subjects'
  | 'plate_scan'
  | 'reconcile_collection'
  | 'query_results'

export interface TransferRecord {
  id: string
  direction: TransferDirection
  purpose: string
  userId: number
  connectedAppId: string
  fileName: string
  contentType: string
  storageKey: string
  sizeBytes: number | null
  contentSha256: string | null
  validatedContentSha256: string | null
  metadata: Record<string, unknown> | null
  expiresAt: number
  uploadedAt: string | null
  consumedAt: string | null
  createdAt: string
  userName?: string
  userRole?: 'admin' | 'member' | 'viewer'
  connectedAppName?: string
}

export interface CreateDownloadTransferInput {
  stagingDir: string
  publicOrigin: string
  userId: number
  connectedAppId: string
  purpose: TransferPurpose
  fileName: string
  contentType: string
  content: Buffer | Uint8Array | string
  metadata?: Record<string, unknown>
  ttlSeconds?: number
  now?: Date
  requestId?: string
}

export interface IssuedDownloadTransfer {
  id: string
  token: string
  url: string
  fileName: string
  contentType: string
  sizeBytes: number
  contentSha256: string
  expiresAt: string
  expiresInSeconds: number
}

export interface CreateUploadTransferInput {
  publicOrigin: string
  userId: number
  connectedAppId: string
  purpose: TransferPurpose
  fileName?: string
  contentType?: string
  metadata?: Record<string, unknown>
  ttlSeconds?: number
  now?: Date
  requestId?: string
}

export interface IssuedUploadTransfer {
  id: string
  token: string
  url: string
  purpose: TransferPurpose
  fileName: string
  contentType: string
  expiresAt: string
  expiresInSeconds: number
}

export interface SaveUploadedTransferFileInput {
  transfer: TransferRecord
  stagingDir: string
  content: Buffer | Uint8Array
  now?: Date
  requestId?: string
}

export type TransferRefusalReason =
  | 'bad_token'
  | 'expired'
  | 'consumed'
  | 'wrong_direction'
  | 'revoked_connection'
  | 'inactive_user'
  | 'too_large'
  | 'expired_or_consumed'
  | 'file_missing'
  | 'wrong_user'
  | 'not_found'
  | 'invalid_transfer'

/**
 * Record a refused transfer on stdout (`warn`) and as an admin-only `transfer.refused`
 * Activity event (replacing the prior `error_logs` warning per ADR 0004/0012/0013) without
 * ever recording the raw transfer token, transfer URL, or file contents.
 */
export async function recordTransferRefusal(
  database: Database,
  params: {
    transferId: string
    reason: TransferRefusalReason
    purpose?: string
    userId?: number
    actorName?: string
    actorRole?: ActorRole
    connectedAppId?: string
    connectedAppName?: string
    requestId?: string
    now?: Date
    url?: string
  },
): Promise<void> {
  logWarn('Transfer refused', {
    transferId: params.transferId,
    reason: params.reason,
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
    ...(params.requestId ? { requestId: params.requestId } : {}),
  })

  const currentActor = getActorContext()
  const isUnverifiedToken = params.reason === 'bad_token'
  const actor: ActorOverride = isUnverifiedToken
    ? {
        actorType: 'anonymous',
        userId: null,
        actorName: null,
        actorRole: null,
        channel: currentActor?.channel ?? 'transfer',
        connectedAppId: null,
        connectedAppName: null,
        ...(params.requestId ? { requestId: params.requestId } : {}),
      }
    : {
        channel: currentActor?.channel ?? (params.url === '/api/mcp' ? 'mcp' : 'transfer'),
        ...(currentActor?.userId === undefined && params.userId !== undefined
          ? {
              actorType: 'user',
              userId: params.userId,
              ...(params.actorName !== undefined ? { actorName: params.actorName } : {}),
              ...(params.actorRole !== undefined ? { actorRole: params.actorRole } : {}),
            }
          : currentActor === undefined
            ? { actorType: 'anonymous' }
            : {}),
        ...(params.connectedAppId !== undefined ? { connectedAppId: params.connectedAppId } : {}),
        ...(params.connectedAppName !== undefined ? { connectedAppName: params.connectedAppName } : {}),
        ...(params.requestId ? { requestId: params.requestId } : {}),
      }

  const targets: Array<{
    entityType: 'transfer' | 'connected_app' | 'user'
    entityId: string | number
    relation: 'primary' | 'affected'
  }> = [{ entityType: 'transfer', entityId: params.transferId, relation: 'primary' }]
  if (!isUnverifiedToken && params.connectedAppId) {
    targets.push({ entityType: 'connected_app', entityId: params.connectedAppId, relation: 'affected' })
  }
  if (!isUnverifiedToken && params.userId !== undefined) {
    targets.push({ entityType: 'user', entityId: params.userId, relation: 'affected' })
  }

  await recordActivity(database, {
    action: 'transfer.refused',
    outcome: 'denied',
    targetType: 'transfer',
    targetId: params.transferId,
    targetLabel: params.transferId,
    summary: {
      transferId: params.transferId,
      reason: params.reason,
      ...(params.purpose ? { purpose: params.purpose } : {}),
    },
    targets,
    ...(params.now ? { occurredAt: toStoredTimestamp(params.now) } : {}),
    actor,
  })
}

export interface SavedUploadedTransferFile {
  transferId: string
  sizeBytes: number
  contentSha256: string
  uploadedAt: string
  expiresAt: string
}

/**
 * Resolve the configured maximum upload size in bytes for transfer links.
 * Reads `TRANSFER_MAX_UPLOAD_BYTES` when set to a positive integer, otherwise defaults to 10 MiB.
 */
export function resolveTransferMaxUploadBytes(explicit?: number): number {
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit <= 0) {
      throw new ValidationError('maxUploadBytes must be a positive integer')
    }
    return explicit
  }
  const configured = process.env.TRANSFER_MAX_UPLOAD_BYTES?.trim()
  if (configured && /^\d+$/.test(configured)) {
    const parsed = Number.parseInt(configured, 10)
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed
    }
  }
  return DEFAULT_TRANSFER_MAX_UPLOAD_BYTES
}

/** Resolve an optional route `maxUploadBytes` override (number, function, or configured default). */
export function createMaxUploadBytesResolver(
  override?: number | (() => number),
): () => number {
  if (typeof override === 'function') return override
  if (override !== undefined) return () => resolveTransferMaxUploadBytes(override)
  return () => resolveTransferMaxUploadBytes()
}

/** SHA-256 hex digest of a raw transfer link token. Raw tokens are never stored in SQLite. */
export function hashTransferToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * Resolve the staging directory for transfer files.
 * Defaults to `<dirname(databaseFile)>/transfers` beside the operational SQLite file
 * (overridable via `TRANSFER_STAGING_DIR`; falls back to OS temp dir for `:memory:`).
 */
export function resolveTransferStagingDir(dbPath?: string): string {
  const configured = process.env.TRANSFER_STAGING_DIR?.trim()
  if (configured && !dbPath) {
    return isAbsolute(configured) ? configured : resolve(getMonorepoRoot(), configured)
  }
  const resolvedDb = resolveOperationalDatabasePath(dbPath)
  if (resolvedDb === ':memory:') {
    return join(tmpdir(), 'sampledb-transfers')
  }
  return join(dirname(resolvedDb), 'transfers')
}

/** Build the absolute URL for a transfer link from the configured public origin. */
export function buildTransferUrl(publicOrigin: string, transferId: string, token: string): string {
  return `${publicOrigin}/api/transfers/${encodeURIComponent(transferId)}/${encodeURIComponent(token)}`
}

/** Sanitize a download filename for safe use in a Content-Disposition header. */
export function sanitizeDownloadFileName(fileName: string): string {
  const stripped = fileName
    .replace(/[\r\n"\\]/g, '_')
    .replace(/[/]/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim()
  return stripped.length > 0 ? stripped : 'download'
}

function resolveSafeStagedPath(stagingDir: string, storageKey: string): string | null {
  if (!storageKey || basename(storageKey) !== storageKey || storageKey === '.' || storageKey === '..') {
    return null
  }
  return join(stagingDir, storageKey)
}

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  )
}

async function unlinkIfPresent(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath)
    return true
  } catch (error) {
    if (isEnoentError(error)) {
      return false
    }
    throw error
  }
}

/**
 * Stage an export file on disk in `stagingDir` and record a short-lived download transfer link
 * bound to `userId`, `connectedAppId`, and this single file.
 */
export async function createDownloadTransfer(
  database: Database,
  input: CreateDownloadTransferInput,
): Promise<IssuedDownloadTransfer> {
  const now = input.now ?? new Date()
  const ttlSeconds = input.ttlSeconds ?? DOWNLOAD_TRANSFER_TTL_SECONDS
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const expiresAtUnix = nowSeconds + ttlSeconds

  const id = `xfer_${randomBytes(16).toString('base64url')}`
  const token = randomBytes(TRANSFER_TOKEN_BYTES).toString('base64url')
  const tokenHash = hashTransferToken(token)
  const storageKey = `${id}.bin`
  const fileName = sanitizeDownloadFileName(input.fileName)

  const buffer =
    typeof input.content === 'string'
      ? Buffer.from(input.content, 'utf8')
      : Buffer.from(input.content)
  const contentSha256 = createHash('sha256').update(buffer).digest('hex')

  await mkdir(input.stagingDir, { recursive: true })
  const stagedPath = join(input.stagingDir, storageKey)
  await writeFile(stagedPath, buffer, { mode: 0o600 })

  try {
    await database.insert(transfers).values({
      id,
      tokenHash,
      direction: 'download',
      purpose: input.purpose,
      userId: input.userId,
      connectedAppId: input.connectedAppId,
      fileName,
      contentType: input.contentType,
      storageKey,
      sizeBytes: buffer.byteLength,
      contentSha256,
      validatedContentSha256: null,
      metadata: input.metadata ?? null,
      expiresAt: expiresAtUnix,
      uploadedAt: null,
      consumedAt: null,
      createdAt: toStoredTimestamp(now),
    })
  } catch (error) {
    await unlinkIfPresent(stagedPath).catch(() => {})
    throw error
  }

  logInfo('Transfer link issued', {
    kind: 'download',
    purpose: input.purpose,
    transferId: id,
    userId: input.userId,
    sizeBytes: buffer.byteLength,
    ...(input.requestId ? { requestId: input.requestId } : {}),
  })

  return {
    id,
    token,
    url: buildTransferUrl(input.publicOrigin, id, token),
    fileName,
    contentType: input.contentType,
    sizeBytes: buffer.byteLength,
    contentSha256,
    expiresAt: new Date(expiresAtUnix * 1000).toISOString(),
    expiresInSeconds: ttlSeconds,
  }
}

/**
 * Record a short-lived (30-minute) upload transfer link bound to `userId`, `connectedAppId`,
 * and one staged file slot. Uploading bytes happens separately via `PUT /api/transfers/:id/:token`.
 */
export async function createUploadTransfer(
  database: Database,
  input: CreateUploadTransferInput,
): Promise<IssuedUploadTransfer> {
  const now = input.now ?? new Date()
  const ttlSeconds = input.ttlSeconds ?? UPLOAD_TRANSFER_TTL_SECONDS
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const expiresAtUnix = nowSeconds + ttlSeconds

  const id = `xfer_${randomBytes(16).toString('base64url')}`
  const token = randomBytes(TRANSFER_TOKEN_BYTES).toString('base64url')
  const tokenHash = hashTransferToken(token)
  const storageKey = `${id}.bin`
  const fileName = sanitizeDownloadFileName(input.fileName ?? 'upload.csv')
  const contentType = input.contentType ?? 'text/csv; charset=utf-8'

  await database.insert(transfers).values({
    id,
    tokenHash,
    direction: 'upload',
    purpose: input.purpose,
    userId: input.userId,
    connectedAppId: input.connectedAppId,
    fileName,
    contentType,
    storageKey,
    sizeBytes: null,
    contentSha256: null,
    validatedContentSha256: null,
    metadata: input.metadata ?? null,
    expiresAt: expiresAtUnix,
    uploadedAt: null,
    consumedAt: null,
    createdAt: toStoredTimestamp(now),
  })

  logInfo('Transfer link issued', {
    kind: 'upload',
    purpose: input.purpose,
    transferId: id,
    userId: input.userId,
    ...(input.requestId ? { requestId: input.requestId } : {}),
  })

  return {
    id,
    token,
    url: buildTransferUrl(input.publicOrigin, id, token),
    purpose: input.purpose,
    fileName,
    contentType,
    expiresAt: new Date(expiresAtUnix * 1000).toISOString(),
    expiresInSeconds: ttlSeconds,
  }
}

/**
 * Write or atomically replace the staged file for an upload transfer, updating size, SHA-256,
 * and upload timestamp while clearing any prior `validatedContentSha256`.
 * Returns null if the transfer expired or was consumed before the write completed.
 */
export async function saveUploadedTransferFile(
  database: Database,
  input: SaveUploadedTransferFileInput,
): Promise<SavedUploadedTransferFile | null> {
  const now = input.now ?? new Date()
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const stagedPath = resolveSafeStagedPath(input.stagingDir, input.transfer.storageKey)
  if (!stagedPath) {
    return null
  }

  const buffer = Buffer.from(input.content)
  const contentSha256 = createHash('sha256').update(buffer).digest('hex')
  const uploadedAtStored = toStoredTimestamp(now)

  await mkdir(input.stagingDir, { recursive: true })
  const tmpPath = join(
    input.stagingDir,
    `${input.transfer.storageKey}.${randomBytes(8).toString('hex')}.tmp`,
  )
  await writeFile(tmpPath, buffer, { mode: 0o600 })

  try {
    const saved = await withWriteTransaction(database, (tx) => {
      const updated = tx
        .update(transfers)
        .set({
          sizeBytes: buffer.byteLength,
          contentSha256,
          validatedContentSha256: null,
          uploadedAt: uploadedAtStored,
        })
        .where(
          and(
            eq(transfers.id, input.transfer.id),
            eq(transfers.direction, 'upload'),
            isNull(transfers.consumedAt),
            gt(transfers.expiresAt, nowSeconds),
          ),
        )
        .returning({ id: transfers.id, expiresAt: transfers.expiresAt })
        .all()

      if (updated.length === 0) {
        return Promise.resolve(null)
      }

      // Synchronous atomic rename in the same tick as the SQLite UPDATE + COMMIT so no reader
      // or concurrent PUT can observe a hash that disagrees with disk bytes; if rename throws,
      // withWriteTransaction rolls back the DB update synchronously and finally removes tmpPath.
      renameSync(tmpPath, stagedPath)

      return Promise.resolve({
        transferId: input.transfer.id,
        sizeBytes: buffer.byteLength,
        contentSha256,
        uploadedAt: now.toISOString(),
        expiresAt: new Date(updated[0].expiresAt * 1000).toISOString(),
      })
    })

    if (saved) {
      logInfo('Transfer file uploaded', {
        kind: 'upload',
        purpose: input.transfer.purpose,
        transferId: input.transfer.id,
        userId: input.transfer.userId,
        sizeBytes: buffer.byteLength,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      })
    }

    return saved
  } finally {
    await unlinkIfPresent(tmpPath).catch(() => {})
  }
}

export interface LookupTransferParams {
  id: string
  token: string
  direction?: TransferDirection
  /** When provided, an expired transfer's staged file and row are immediately deleted on lookup. */
  stagingDir?: string
  now?: Date
  requestId?: string
}

/**
 * Look up an active transfer by `(id, token)`. Verifies token hash, transfer id binding,
 * optional direction, expiry, non-consumed status, active Connected app, and active/approved user.
 * Returns null if unknown, mismatched, expired, revoked, or inactive.
 */
export async function lookupTransferByIdAndToken(
  database: Database,
  params: LookupTransferParams,
): Promise<TransferRecord | null> {
  if (!params.id || !params.token) {
    if (params.id) {
      await recordTransferRefusal(database, {
        transferId: params.id,
        reason: 'bad_token',
        requestId: params.requestId,
      })
    }
    return null
  }

  const tokenHash = hashTransferToken(params.token)
  const now = params.now ?? new Date()
  const nowSeconds = Math.floor(now.getTime() / 1000)

  const row = await database
    .select({
      id: transfers.id,
      tokenHash: transfers.tokenHash,
      direction: transfers.direction,
      purpose: transfers.purpose,
      userId: transfers.userId,
      connectedAppId: transfers.connectedAppId,
      fileName: transfers.fileName,
      contentType: transfers.contentType,
      storageKey: transfers.storageKey,
      sizeBytes: transfers.sizeBytes,
      contentSha256: transfers.contentSha256,
      validatedContentSha256: transfers.validatedContentSha256,
      metadata: transfers.metadata,
      expiresAt: transfers.expiresAt,
      uploadedAt: transfers.uploadedAt,
      consumedAt: transfers.consumedAt,
      createdAt: transfers.createdAt,
      connectionRevokedAt: connectedApps.revokedAt,
      connectedAppName: oauthClients.name,
      userName: users.name,
      userRole: users.role,
      userDeletedAt: users.deletedAt,
      userApprovedAt: users.approvedAt,
    })
    .from(transfers)
    .innerJoin(connectedApps, eq(transfers.connectedAppId, connectedApps.id))
    .innerJoin(oauthClients, eq(connectedApps.clientId, oauthClients.id))
    .innerJoin(users, eq(transfers.userId, users.id))
    .where(eq(transfers.id, params.id))
    .get()

  if (!row) {
    await recordTransferRefusal(database, {
      transferId: params.id,
      reason: 'bad_token',
      requestId: params.requestId,
    })
    return null
  }

  const expectedHashBuf = Buffer.from(row.tokenHash, 'utf8')
  const actualHashBuf = Buffer.from(tokenHash, 'utf8')
  if (
    expectedHashBuf.length !== actualHashBuf.length ||
    !timingSafeEqual(expectedHashBuf, actualHashBuf)
  ) {
    await recordTransferRefusal(database, {
      transferId: params.id,
      reason: 'bad_token',
      requestId: params.requestId,
    })
    return null
  }

  const tokenVerifiedActor = {
    actorName: row.userName,
    actorRole: resolveMcpEffectiveRole(row.userRole),
  }

  if (row.expiresAt <= nowSeconds) {
    if (params.stagingDir) {
      await expireTransfer(database, row.id, params.stagingDir)
    }
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'expired',
      purpose: row.purpose,
      userId: row.userId,
      ...tokenVerifiedActor,
      connectedAppId: row.connectedAppId,
      connectedAppName: row.connectedAppName,
      requestId: params.requestId,
      now,
    })
    return null
  }

  if (row.consumedAt !== null) {
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'consumed',
      purpose: row.purpose,
      userId: row.userId,
      ...tokenVerifiedActor,
      connectedAppId: row.connectedAppId,
      connectedAppName: row.connectedAppName,
      requestId: params.requestId,
      now,
    })
    return null
  }
  if (params.direction && row.direction !== params.direction) {
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'wrong_direction',
      purpose: row.purpose,
      userId: row.userId,
      ...tokenVerifiedActor,
      connectedAppId: row.connectedAppId,
      connectedAppName: row.connectedAppName,
      requestId: params.requestId,
      now,
    })
    return null
  }
  if (row.connectionRevokedAt !== null) {
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'revoked_connection',
      purpose: row.purpose,
      userId: row.userId,
      ...tokenVerifiedActor,
      connectedAppId: row.connectedAppId,
      connectedAppName: row.connectedAppName,
      requestId: params.requestId,
      now,
    })
    return null
  }
  if (row.userDeletedAt !== null || row.userApprovedAt === null) {
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'inactive_user',
      purpose: row.purpose,
      userId: row.userId,
      ...tokenVerifiedActor,
      connectedAppId: row.connectedAppId,
      connectedAppName: row.connectedAppName,
      requestId: params.requestId,
      now,
    })
    return null
  }

  return {
    id: row.id,
    direction: row.direction as TransferDirection,
    purpose: row.purpose,
    userId: row.userId,
    connectedAppId: row.connectedAppId,
    fileName: row.fileName,
    contentType: row.contentType,
    storageKey: row.storageKey,
    sizeBytes: row.sizeBytes,
    contentSha256: row.contentSha256,
    validatedContentSha256: row.validatedContentSha256,
    metadata: row.metadata ?? null,
    expiresAt: row.expiresAt,
    uploadedAt: row.uploadedAt,
    consumedAt: row.consumedAt,
    createdAt: row.createdAt,
    userName: row.userName,
    userRole: row.userRole as TransferRecord['userRole'],
    connectedAppName: row.connectedAppName,
  }
}

export interface LookupOwnedUploadTransferParams {
  id: string
  userId: number
  connectedAppId: string
  purpose?: TransferPurpose
  /** When provided, an expired transfer owned by this caller is immediately deleted on lookup. */
  stagingDir?: string
  now?: Date
  requestId?: string
}

export type OwnedUploadTransferLookupResult =
  | { status: 'ok'; transfer: TransferRecord }
  | { status: 'not_uploaded'; transfer: TransferRecord }
  | { status: 'consumed' }
  | { status: 'expired' }
  | { status: 'invalid' }

/**
 * Look up an upload transfer by its public reference (`id`), verifying ownership by
 * `(userId, connectedAppId)`, upload direction, optional `purpose`, active connection/user,
 * expiry, and whether a file has been uploaded. Ownership is checked before expiry so
 * another user/connection cannot probe or expire someone else's transfer.
 */
export async function lookupOwnedUploadTransfer(
  database: Database,
  params: LookupOwnedUploadTransferParams,
): Promise<OwnedUploadTransferLookupResult> {
  if (!params.id) return { status: 'invalid' }

  const now = params.now ?? new Date()
  const nowSeconds = Math.floor(now.getTime() / 1000)

  const row = await database
    .select({
      id: transfers.id,
      direction: transfers.direction,
      purpose: transfers.purpose,
      userId: transfers.userId,
      connectedAppId: transfers.connectedAppId,
      fileName: transfers.fileName,
      contentType: transfers.contentType,
      storageKey: transfers.storageKey,
      sizeBytes: transfers.sizeBytes,
      contentSha256: transfers.contentSha256,
      validatedContentSha256: transfers.validatedContentSha256,
      metadata: transfers.metadata,
      expiresAt: transfers.expiresAt,
      uploadedAt: transfers.uploadedAt,
      consumedAt: transfers.consumedAt,
      createdAt: transfers.createdAt,
      connectionRevokedAt: connectedApps.revokedAt,
      connectedAppName: oauthClients.name,
      userName: users.name,
      userRole: users.role,
      userDeletedAt: users.deletedAt,
      userApprovedAt: users.approvedAt,
    })
    .from(transfers)
    .innerJoin(connectedApps, eq(transfers.connectedAppId, connectedApps.id))
    .innerJoin(oauthClients, eq(connectedApps.clientId, oauthClients.id))
    .innerJoin(users, eq(transfers.userId, users.id))
    .where(eq(transfers.id, params.id))
    .get()

  if (!row) {
    await recordTransferRefusal(database, {
      transferId: params.id,
      reason: 'not_found',
      userId: params.userId,
      connectedAppId: params.connectedAppId,
      requestId: params.requestId,
      now,
      url: '/api/mcp',
    })
    return { status: 'invalid' }
  }

  // Verify ownership, direction, purpose, and active account/connection before expiry.
  if (row.userId !== params.userId || row.connectedAppId !== params.connectedAppId) {
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'wrong_user',
      purpose: row.purpose,
      userId: params.userId,
      connectedAppId: params.connectedAppId,
      requestId: params.requestId,
      now,
      url: '/api/mcp',
    })
    return { status: 'invalid' }
  }

  if (
    row.direction !== 'upload' ||
    (params.purpose !== undefined && row.purpose !== params.purpose) ||
    row.connectionRevokedAt !== null ||
    row.userDeletedAt !== null ||
    row.userApprovedAt === null
  ) {
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'invalid_transfer',
      purpose: row.purpose,
      userId: params.userId,
      connectedAppId: row.connectedAppId,
      connectedAppName: row.connectedAppName,
      requestId: params.requestId,
      now,
      url: '/api/mcp',
    })
    return { status: 'invalid' }
  }

  if (row.consumedAt !== null) {
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'consumed',
      purpose: row.purpose,
      userId: params.userId,
      connectedAppId: row.connectedAppId,
      connectedAppName: row.connectedAppName,
      requestId: params.requestId,
      now,
      url: '/api/mcp',
    })
    return { status: 'consumed' }
  }

  if (row.expiresAt <= nowSeconds) {
    if (params.stagingDir) {
      await expireTransfer(database, row.id, params.stagingDir)
    }
    await recordTransferRefusal(database, {
      transferId: row.id,
      reason: 'expired',
      purpose: row.purpose,
      userId: params.userId,
      connectedAppId: row.connectedAppId,
      connectedAppName: row.connectedAppName,
      requestId: params.requestId,
      now,
      url: '/api/mcp',
    })
    return { status: 'expired' }
  }

  const transfer: TransferRecord = {
    id: row.id,
    direction: 'upload',
    purpose: row.purpose,
    userId: row.userId,
    connectedAppId: row.connectedAppId,
    fileName: row.fileName,
    contentType: row.contentType,
    storageKey: row.storageKey,
    sizeBytes: row.sizeBytes,
    contentSha256: row.contentSha256,
    validatedContentSha256: row.validatedContentSha256,
    metadata: row.metadata ?? null,
    expiresAt: row.expiresAt,
    uploadedAt: row.uploadedAt,
    consumedAt: row.consumedAt,
    createdAt: row.createdAt,
    userName: row.userName,
    userRole: row.userRole as TransferRecord['userRole'],
    connectedAppName: row.connectedAppName,
  }

  if (row.uploadedAt === null) {
    return { status: 'not_uploaded', transfer }
  }

  return { status: 'ok', transfer }
}

/**
 * Look up an owned upload transfer and read its staged file bytes from `stagingDir`.
 * Throws `ValidationError` if the reference is invalid, belongs to another user/connection,
 * has expired, or has not yet received an upload.
 */
export async function readOwnedUploadTransfer(
  database: Database,
  params: Omit<LookupOwnedUploadTransferParams, 'stagingDir'> & { stagingDir: string },
): Promise<{ transfer: TransferRecord; content: Buffer }> {
  const lookup = await lookupOwnedUploadTransfer(database, params)
  if (lookup.status === 'invalid') {
    throw new ValidationError(
      'Uploaded file reference is invalid or does not belong to this connection.',
    )
  }
  if (lookup.status === 'consumed') {
    throw new ConflictError(
      params.purpose === 'bulk_import'
        ? 'This import has already been completed or is currently in progress.'
        : 'This upload transfer has already been consumed.',
    )
  }
  if (lookup.status === 'expired') {
    throw new ValidationError(
      'Uploaded file reference has expired. Request a new upload link and upload the file again.',
    )
  }
  if (lookup.status === 'not_uploaded') {
    throw new ValidationError(
      'No file has been uploaded for this reference yet. Upload the file to the uploadUrl first.',
    )
  }

  const content = await readStagedTransferFile(params.stagingDir, lookup.transfer.storageKey)
  if (!content) {
    throw new ValidationError(
      'Uploaded file is no longer available on disk. Request a new upload link and upload the file again.',
    )
  }

  return { transfer: lookup.transfer, content }
}

/** Read a staged transfer file from `stagingDir`, returning null if missing. */
export async function readStagedTransferFile(
  stagingDir: string,
  storageKey: string,
): Promise<Buffer | null> {
  const stagedPath = resolveSafeStagedPath(stagingDir, storageKey)
  if (!stagedPath) return null
  try {
    return await readFile(stagedPath)
  } catch (error) {
    if (isEnoentError(error)) {
      return null
    }
    throw error
  }
}

export interface RecordUploadTransferValidationInput {
  id: string
  expectedContentSha256: string
  validatedContentSha256: string | null
  metadata: Record<string, unknown> | null
}

/**
 * Record (or clear) the validated content SHA-256 and metadata on an upload transfer,
 * conditional on `content_sha256` still matching `expectedContentSha256` and not being consumed.
 * Returns true if the row was updated, false if the file changed or was consumed concurrently.
 */
export async function recordUploadTransferValidation(
  database: Database,
  input: RecordUploadTransferValidationInput,
): Promise<boolean> {
  return withWriteTransaction(database, async (tx) => {
    const updated = await tx
      .update(transfers)
      .set({
        validatedContentSha256: input.validatedContentSha256,
        metadata: input.metadata,
      })
      .where(
        and(
          eq(transfers.id, input.id),
          eq(transfers.direction, 'upload'),
          eq(transfers.contentSha256, input.expectedContentSha256),
          isNull(transfers.consumedAt),
        ),
      )
      .returning({ id: transfers.id })
    return updated.length > 0
  })
}

export interface ClaimValidatedUploadTransferInput {
  id: string
  expectedContentSha256: string
  expectedValidatedContentSha256: string
  now?: Date
}

export type ClaimValidatedUploadTransferResult =
  | { status: 'claimed'; storageKey: string }
  | { status: 'already_consumed' }
  | { status: 'changed' }

/**
 * Atomically claim a validated upload transfer by setting `consumed_at` and clearing
 * `validated_content_sha256` only if the row is still unconsumed, unexpired, and matches
 * both `expectedContentSha256` and `expectedValidatedContentSha256`.
 * Safe to call inside an outer `withWriteTransaction` (runs in a savepoint and rolls back if the outer tx fails).
 */
export async function claimValidatedUploadTransfer(
  database: Database,
  input: ClaimValidatedUploadTransferInput,
): Promise<ClaimValidatedUploadTransferResult> {
  const now = input.now ?? new Date()
  const nowSeconds = Math.floor(now.getTime() / 1000)

  return withWriteTransaction(database, async (tx) => {
    const claimed = await tx
      .update(transfers)
      .set({
        consumedAt: toStoredTimestamp(now),
        validatedContentSha256: null,
      })
      .where(
        and(
          eq(transfers.id, input.id),
          eq(transfers.direction, 'upload'),
          isNull(transfers.consumedAt),
          gt(transfers.expiresAt, nowSeconds),
          eq(transfers.contentSha256, input.expectedContentSha256),
          eq(transfers.validatedContentSha256, input.expectedValidatedContentSha256),
        ),
      )
      .returning({ storageKey: transfers.storageKey })

    if (claimed.length > 0) {
      return { status: 'claimed', storageKey: claimed[0].storageKey }
    }

    const current = await tx
      .select({ consumedAt: transfers.consumedAt })
      .from(transfers)
      .where(eq(transfers.id, input.id))
      .get()

    if (current?.consumedAt !== null && current !== undefined) {
      return { status: 'already_consumed' }
    }

    return { status: 'changed' }
  })
}

/** Delete a staged transfer file from `stagingDir` after its DB row has been consumed. */
export async function deleteStagedTransferFile(
  stagingDir: string,
  storageKey: string,
): Promise<boolean> {
  const stagedPath = resolveSafeStagedPath(stagingDir, storageKey)
  return stagedPath ? unlinkIfPresent(stagedPath) : false
}

export interface ConsumeUploadTransferInput {
  id: string
  stagingDir: string
  now?: Date
}

/**
 * Mark an upload transfer as consumed and delete its staged file from `stagingDir`.
 */
export async function consumeUploadTransfer(
  database: Database,
  input: ConsumeUploadTransferInput,
): Promise<{ fileDeleted: boolean }> {
  const now = input.now ?? new Date()
  const storageKey = await withWriteTransaction(database, async (tx) => {
    const updated = await tx
      .update(transfers)
      .set({
        consumedAt: toStoredTimestamp(now),
        validatedContentSha256: null,
      })
      .where(and(eq(transfers.id, input.id), isNull(transfers.consumedAt)))
      .returning({ storageKey: transfers.storageKey })

    return updated[0]?.storageKey ?? null
  })

  if (!storageKey) {
    return { fileDeleted: false }
  }

  const stagedPath = resolveSafeStagedPath(input.stagingDir, storageKey)
  const fileDeleted = stagedPath ? await unlinkIfPresent(stagedPath) : false

  return { fileDeleted }
}

/** Delete one transfer's staged file from disk and remove its row from `transfers`. */
export async function expireTransfer(
  database: Database,
  transferId: string,
  stagingDir: string,
): Promise<boolean> {
  const row = await database
    .select({ id: transfers.id, storageKey: transfers.storageKey })
    .from(transfers)
    .where(eq(transfers.id, transferId))
    .get()

  if (!row) return false

  const stagedPath = resolveSafeStagedPath(stagingDir, row.storageKey)
  if (stagedPath) {
    await unlinkIfPresent(stagedPath)
  }

  await database.delete(transfers).where(eq(transfers.id, row.id))
  return true
}

export interface PruneTransfersOptions {
  now?: Date
  removeOrphans?: boolean
  /** Minimum age (ms) for removing files without a DB row; pass 0 on startup. */
  minOrphanAgeMs?: number
}

export interface PruneTransfersResult {
  prunedRows: number
  deletedFiles: number
  deletedOrphans: number
}

/**
 * Remove expired transfer rows and their staged files from disk, and sweep orphaned files
 * left in `stagingDir` without a live row in `transfers`.
 */
export async function pruneExpiredTransfers(
  database: Database,
  stagingDir: string,
  options: PruneTransfersOptions = {},
): Promise<PruneTransfersResult> {
  const now = options.now ?? new Date()
  const nowSeconds = Math.floor(now.getTime() / 1000)

  const expiredRows = await database
    .select({ id: transfers.id, storageKey: transfers.storageKey })
    .from(transfers)
    .where(lte(transfers.expiresAt, nowSeconds))

  let deletedFiles = 0
  for (const row of expiredRows) {
    const stagedPath = resolveSafeStagedPath(stagingDir, row.storageKey)
    if (stagedPath && (await unlinkIfPresent(stagedPath))) {
      deletedFiles++
    }
  }

  if (expiredRows.length > 0) {
    const expiredIds = expiredRows.map((row) => row.id)
    await database.delete(transfers).where(inArray(transfers.id, expiredIds))
  }

  let deletedOrphans = 0
  if (options.removeOrphans !== false) {
    let entries: string[] = []
    try {
      entries = await readdir(stagingDir)
    } catch (error) {
      if (!isEnoentError(error)) {
        throw error
      }
    }

    if (entries.length > 0) {
      const activeRows = await database
        .select({ storageKey: transfers.storageKey })
        .from(transfers)
      const activeKeys = new Set(activeRows.map((r) => r.storageKey))
      const minAgeMs = options.minOrphanAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS
      const cutoffMs = now.getTime() - minAgeMs

      for (const name of entries) {
        if (activeKeys.has(name)) continue
        const fullPath = join(stagingDir, name)
        try {
          const info = await stat(fullPath)
          if (!info.isFile()) continue
          if (minAgeMs > 0 && info.mtimeMs > cutoffMs) continue
          if (await unlinkIfPresent(fullPath)) {
            deletedOrphans++
          }
        } catch (error) {
          if (!isEnoentError(error)) {
            throw error
          }
        }
      }
    }
  }

  const result: PruneTransfersResult = {
    prunedRows: expiredRows.length,
    deletedFiles,
    deletedOrphans,
  }
  if (result.prunedRows > 0 || result.deletedFiles > 0 || result.deletedOrphans > 0) {
    logInfo('Expired transfers pruned', { ...result })
  }
  return result
}
