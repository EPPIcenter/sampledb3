import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { and, eq, inArray, lte } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { getMonorepoRoot, resolveOperationalDatabasePath } from '../../db/open'
import { connectedApps, transfers, users } from '../../db/schema'
import { toStoredTimestamp } from '../datetime'

/** Download transfer links live 10 minutes. */
export const DOWNLOAD_TRANSFER_TTL_SECONDS = 10 * 60

/** Upload transfer links live 30 minutes (used by #154 and #156). */
export const UPLOAD_TRANSFER_TTL_SECONDS = 30 * 60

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
  | 'bulk_import'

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

export interface LookupTransferParams {
  id: string
  token: string
  direction?: TransferDirection
  /** When provided, an expired transfer's staged file and row are immediately deleted on lookup. */
  stagingDir?: string
  now?: Date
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
  if (!params.id || !params.token) return null

  const tokenHash = hashTransferToken(params.token)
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
      userDeletedAt: users.deletedAt,
      userApprovedAt: users.approvedAt,
    })
    .from(transfers)
    .innerJoin(connectedApps, eq(transfers.connectedAppId, connectedApps.id))
    .innerJoin(users, eq(transfers.userId, users.id))
    .where(and(eq(transfers.id, params.id), eq(transfers.tokenHash, tokenHash)))
    .get()

  if (!row) return null

  if (row.expiresAt <= nowSeconds) {
    if (params.stagingDir) {
      await expireTransfer(database, row.id, params.stagingDir)
    }
    return null
  }

  if (row.consumedAt !== null) return null
  if (params.direction && row.direction !== params.direction) return null
  if (row.connectionRevokedAt !== null) return null
  if (row.userDeletedAt !== null || row.userApprovedAt === null) return null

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
  }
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

  return {
    prunedRows: expiredRows.length,
    deletedFiles,
    deletedOrphans,
  }
}
