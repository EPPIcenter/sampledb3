import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import { eq } from 'drizzle-orm'
import type { Database } from '../../../db/client'
import { activityEvents, apiTokens } from '../../../db/schema'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import { createTestUser } from '../../../__tests__/helpers/auth-helpers'
import {
  INTEGRATION_READ_SCOPE,
  SERVICE_TOKEN_PREFIX,
  authenticateServiceToken,
  createServiceToken,
  hashServiceToken,
  listServiceTokens,
  revokeServiceToken,
  touchServiceTokenLastUsed,
} from '../api-tokens'
import { NotFoundError, ValidationError } from '../../error-handler'

describe('service tokens (api_tokens)', () => {
  let db: Database
  let sqlite: SQLiteDatabase

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
  })

  afterEach(() => cleanupTestDatabase(sqlite))

  it('mints a 256-bit random token, stores only its SHA-256 hash, and records an Activity event', async () => {
    const admin = await createTestUser(db, {
      email: 'admin@test.com',
      name: 'Admin',
      password: 'password123',
      role: 'admin',
    })

    const created = await createServiceToken(db, {
      name: 'commander-arwen',
      createdBy: admin.id,
      now: new Date('2026-11-29T12:00:00Z'),
    })

    expect(created.token.startsWith(SERVICE_TOKEN_PREFIX)).toBe(true)
    const secretPart = created.token.slice(SERVICE_TOKEN_PREFIX.length)
    // 32 random bytes base64url-encoded without padding is 43 characters (256 bits)
    expect(secretPart.length).toBeGreaterThanOrEqual(43)

    expect(created.record.name).toBe('commander-arwen')
    expect(created.record.scope).toBe(INTEGRATION_READ_SCOPE)
    expect(created.record.createdBy).toBe(admin.id)
    expect(created.record.active).toBe(true)
    expect(created.record.revokedAt).toBeNull()

    const stored = await db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.id, created.record.id))
      .get()
    expect(stored).toBeDefined()
    expect(stored!.tokenHash).toBe(hashServiceToken(created.token))
    expect(stored!.tokenHash).not.toBe(created.token)
    expect(stored!.tokenHash).toMatch(/^[0-9a-f]{64}$/)

    const events = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'api_token.created'))
    expect(events).toHaveLength(1)
    expect(events[0]!.category).toBe('security')
    expect(events[0]!.targetType).toBe('api_token')
    expect(events[0]!.targetId).toBe(created.record.id)
    expect(JSON.stringify(events[0]!.summary)).not.toContain(created.token)
  })

  it('lists tokens newest first without exposing hashes', async () => {
    const first = await createServiceToken(db, {
      name: 'first',
      now: new Date('2026-11-29T10:00:00Z'),
    })
    const second = await createServiceToken(db, {
      name: 'second',
      now: new Date('2026-11-29T11:00:00Z'),
    })

    const listed = await listServiceTokens(db, new Date('2026-11-29T12:00:00Z'))
    expect(listed.map((t) => t.id)).toEqual([second.record.id, first.record.id])
    expect('tokenHash' in listed[0]!).toBe(false)
  })

  it('authenticates active tokens and rejects unknown, revoked, expired, or wrong-scope tokens', async () => {
    const baseNow = new Date('2026-11-29T12:00:00Z')
    const active = await createServiceToken(db, { name: 'active', now: baseNow })
    const expiring = await createServiceToken(db, {
      name: 'expiring',
      expiresAt: Math.floor(baseNow.getTime() / 1000) + 60,
      now: baseNow,
    })
    const wrongScope = await createServiceToken(db, {
      name: 'other-scope',
      scope: 'other:scope',
      now: baseNow,
    })

    expect(
      await authenticateServiceToken(db, active.token, { now: baseNow }),
    ).toMatchObject({ ok: true, token: { id: active.record.id } })

    expect(
      await authenticateServiceToken(db, 'sdb_int_not-a-real-token', { now: baseNow }),
    ).toEqual({ ok: false, reason: 'invalid_api_token' })

    expect(
      await authenticateServiceToken(db, wrongScope.token, { now: baseNow }),
    ).toEqual({ ok: false, reason: 'token_scope' })

    // Still valid before expiry
    expect(
      (await authenticateServiceToken(db, expiring.token, { now: new Date('2026-11-29T12:00:30Z') }))
        .ok,
    ).toBe(true)
    // Rejected at/after expiry
    expect(
      await authenticateServiceToken(db, expiring.token, { now: new Date('2026-11-29T12:01:00Z') }),
    ).toEqual({ ok: false, reason: 'invalid_api_token' })

    // Revocation
    const revoked = await revokeServiceToken(db, active.record.id, {
      now: new Date('2026-11-29T12:05:00Z'),
    })
    expect(revoked.alreadyRevoked).toBe(false)
    expect(revoked.record.active).toBe(false)
    expect(revoked.record.revokedAt).toBe('2026-11-29 12:05:00')

    expect(
      await authenticateServiceToken(db, active.token, { now: new Date('2026-11-29T12:05:01Z') }),
    ).toEqual({ ok: false, reason: 'invalid_api_token' })

    // Second revoke is idempotent and does not write a duplicate Activity event
    const secondRevoke = await revokeServiceToken(db, active.record.id, {
      now: new Date('2026-11-29T12:06:00Z'),
    })
    expect(secondRevoke.alreadyRevoked).toBe(true)
    const revokeEvents = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'api_token.revoked'))
    expect(revokeEvents).toHaveLength(1)
  })

  it('throttles last_used_at updates to at most once per minute', async () => {
    const t0 = new Date('2026-11-29T12:00:00Z')
    const created = await createServiceToken(db, { name: 'throttled', now: t0 })

    expect(await touchServiceTokenLastUsed(db, created.record.id, null, t0)).toBe(true)
    const afterFirst = await db
      .select({ lastUsedAt: apiTokens.lastUsedAt })
      .from(apiTokens)
      .where(eq(apiTokens.id, created.record.id))
      .get()
    expect(afterFirst?.lastUsedAt).toBe('2026-11-29 12:00:00')

    // 30s later: skipped
    expect(
      await touchServiceTokenLastUsed(
        db,
        created.record.id,
        afterFirst!.lastUsedAt,
        new Date('2026-11-29T12:00:30Z'),
      ),
    ).toBe(false)

    // 61s later: updated
    expect(
      await touchServiceTokenLastUsed(
        db,
        created.record.id,
        afterFirst!.lastUsedAt,
        new Date('2026-11-29T12:01:01Z'),
      ),
    ).toBe(true)
    const afterSecond = await db
      .select({ lastUsedAt: apiTokens.lastUsedAt })
      .from(apiTokens)
      .where(eq(apiTokens.id, created.record.id))
      .get()
    expect(afterSecond?.lastUsedAt).toBe('2026-11-29 12:01:01')
  })

  it('rejects invalid inputs on create and unknown id on revoke', async () => {
    await expect(createServiceToken(db, { name: '   ' })).rejects.toThrow(ValidationError)
    await expect(
      createServiceToken(db, {
        name: 'past',
        expiresAt: Math.floor(Date.now() / 1000) - 10,
      }),
    ).rejects.toThrow(ValidationError)
    await expect(createServiceToken(db, { name: 'bad-user', createdBy: 9999 })).rejects.toThrow(
      ValidationError,
    )
    await expect(revokeServiceToken(db, 'missing-id')).rejects.toThrow(NotFoundError)
  })
})
