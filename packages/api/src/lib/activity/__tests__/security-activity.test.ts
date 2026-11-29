import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { asc, eq } from 'drizzle-orm'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database } from '../../../db/client'
import { activityEvents, activityEventTargets, errorLogs, sessions, users } from '../../../db/schema'
import { cleanupTestDatabase, setupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createAuthenticatedSession,
  createTestUser,
  setupPasswordRequirements,
  setupSessionSettings,
} from '../../../__tests__/helpers/auth-helpers'
import { setRequestDatabase } from '../../db-context'
import { handleRouteError } from '../../error-handler'
import { requestContextMiddleware } from '../../../middleware/request-context'
import { activityGuardMiddleware } from '../guard'
import { createAuthRoutes } from '../../../routes/auth'
import { createSetupRoutes } from '../../../routes/setup'
import { createErrorLogsRoutes } from '../../../routes/error-logs'

describe('Security, user, session, setup, and error-log Activity events (#173)', () => {
  let db: Database
  let sqlite: SQLiteDatabase
  let now: Date

  function createApp(): Hono {
    const app = new Hono()
    app.use('*', async (c, next) => {
      setRequestDatabase(c, db)
      await next()
    })
    app.use('*', requestContextMiddleware())
    app.use('*', activityGuardMiddleware())
    app.onError((err, c) => handleRouteError(err, c))
    app.route('/api/auth', createAuthRoutes(db, db, { now: () => now }))
    app.route('/api/setup', createSetupRoutes(db))
    app.route('/api/error-logs', createErrorLogsRoutes(db))
    return app
  }

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    now = new Date('2026-11-29T12:00:00.000Z')
    await setupPasswordRequirements(db, 8)
    await setupSessionSettings(db, 604800)
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  it('records login_succeeded, logout (and skips logout without session), and user_switched with admin-only security category', async () => {
    const alice = await createTestUser(db, {
      email: 'alice@lab.org',
      name: 'Alice Kim',
      password: 'AlicePassword123!',
      role: 'admin',
    })
    const bob = await createTestUser(db, {
      email: 'bob@lab.org',
      name: 'Bob Lee',
      password: 'BobPassword123!',
      role: 'member',
    })

    const app = createApp()

    // 1. Sign in as Alice
    const loginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.42',
        'User-Agent': 'SecretBrowser/99.0',
      },
      body: JSON.stringify({
        emailOrUsername: 'alice@lab.org',
        password: 'AlicePassword123!',
      }),
    })
    expect(loginRes.status).toBe(200)
    const setCookieHeader = loginRes.headers.get('set-cookie') ?? ''
    const sessionCookie = setCookieHeader.split(';')[0]
    expect(sessionCookie).toMatch(/^session_id=/)

    // 2. Switch user from Alice to Bob
    const switchRes = await app.request('/api/auth/switch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionCookie,
        'X-Forwarded-For': '203.0.113.42',
        'User-Agent': 'SecretBrowser/99.0',
      },
      body: JSON.stringify({
        userId: bob.id,
        password: 'BobPassword123!',
      }),
    })
    expect(switchRes.status).toBe(200)
    const bobCookie = (switchRes.headers.get('set-cookie') ?? '').split(';')[0]

    // 3. Logout Bob
    const logoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: bobCookie },
    })
    expect(logoutRes.status).toBe(200)

    // 4. Logout without an active session succeeds without recording a phantom event
    const anonymousLogoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
    })
    expect(anonymousLogoutRes.status).toBe(200)

    const events = await db
      .select()
      .from(activityEvents)
      .orderBy(asc(activityEvents.id))
      .all()

    expect(events.map((e) => e.action)).toEqual([
      'auth.login_succeeded',
      'auth.user_switched',
      'auth.logout',
    ])

    // All are admin-only security events
    for (const ev of events) {
      expect(ev.category).toBe('security')
      expect(ev.channel).toBe('web')
      expect(ev.outcome).toBe('succeeded')
      expect(ev.count).toBe(1)
    }

    expect(events[0]).toMatchObject({
      action: 'auth.login_succeeded',
      actorType: 'user',
      actorUserId: alice.id,
      actorName: 'Alice Kim',
      actorRole: 'admin',
      targetType: 'user',
      targetId: String(alice.id),
      targetLabel: 'Alice Kim',
      summary: { method: 'password' },
    })

    expect(events[1]).toMatchObject({
      action: 'auth.user_switched',
      actorType: 'user',
      actorUserId: alice.id,
      actorName: 'Alice Kim',
      actorRole: 'admin',
      targetType: 'user',
      targetId: String(bob.id),
      targetLabel: 'Bob Lee',
      summary: {
        fromUserId: alice.id,
        fromUserName: 'Alice Kim',
        toUserId: bob.id,
        toUserName: 'Bob Lee',
      },
    })

    expect(events[2]).toMatchObject({
      action: 'auth.logout',
      actorType: 'user',
      actorUserId: bob.id,
      actorName: 'Bob Lee',
      actorRole: 'member',
      targetType: 'user',
      targetId: String(bob.id),
      targetLabel: 'Bob Lee',
    })

    // No IP address or user agent stored anywhere
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain('203.0.113.42')
    expect(serialized).not.toContain('SecretBrowser')
  })

  it('groups 20 failed sign-in attempts on one account within a minute into one event with count 20 and separates next minute', async () => {
    const target = await createTestUser(db, {
      email: 'target@lab.org',
      name: 'Target User',
      password: 'CorrectPassword123!',
      role: 'member',
    })
    const app = createApp()

    for (let i = 0; i < 20; i++) {
      now = new Date(Date.UTC(2026, 10, 29, 12, 0, i * 2)) // 12:00:00 .. 12:00:38
      const res = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.7',
          'User-Agent': 'BruteTool/1.0',
        },
        body: JSON.stringify({
          emailOrUsername: 'target@lab.org',
          password: `WrongPassword_${i}`,
        }),
      })
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({
        error: 'Invalid credentials',
        errorCode: 'UNAUTHORIZED',
      })
    }

    const minuteOneEvents = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'auth.login_failed'))
      .all()

    expect(minuteOneEvents).toHaveLength(1)
    expect(minuteOneEvents[0]).toMatchObject({
      category: 'security',
      action: 'auth.login_failed',
      outcome: 'failed',
      actorType: 'anonymous',
      actorUserId: null,
      targetType: 'user',
      targetId: String(target.id),
      targetLabel: 'Target User',
      count: 20,
      summary: {
        reason: 'invalid_credentials',
        unknownAccount: false,
      },
    })

    // Next minute creates a new event row
    now = new Date(Date.UTC(2026, 10, 29, 12, 1, 5))
    const nextRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        emailOrUsername: 'target@lab.org',
        password: 'AnotherWrongPassword',
      }),
    })
    expect(nextRes.status).toBe(401)

    const allFailedEvents = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'auth.login_failed'))
      .orderBy(asc(activityEvents.id))
      .all()
    expect(allFailedEvents).toHaveLength(2)
    expect(allFailedEvents[0].count).toBe(20)
    expect(allFailedEvents[1].count).toBe(1)

    // No IP address, user agent, or attempted passwords
    const serialized = JSON.stringify(allFailedEvents)
    expect(serialized).not.toContain('198.51.100.7')
    expect(serialized).not.toContain('BruteTool')
    expect(serialized).not.toContain('WrongPassword_')
    expect(serialized).not.toContain('AnotherWrongPassword')
  })

  it('groups failed sign-ins on unknown accounts under one unknown-account event per minute with identical response to known accounts', async () => {
    await createTestUser(db, {
      email: 'known@lab.org',
      name: 'Known User',
      password: 'KnownPassword123!',
      role: 'member',
    })
    const app = createApp()

    const knownRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUsername: 'known@lab.org', password: 'WrongPassword!' }),
    })
    const knownBody = await knownRes.json()

    const unknownRes1 = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUsername: 'nobody1@lab.org', password: 'WrongPassword!' }),
    })
    const unknownBody1 = await unknownRes1.json()

    const unknownRes2 = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrUsername: 'accidental_pasted_secret_pw', password: 'x' }),
    })
    const unknownBody2 = await unknownRes2.json()

    // Response status and body are identical between known and unknown accounts
    expect(knownRes.status).toBe(401)
    expect(unknownRes1.status).toBe(knownRes.status)
    expect(unknownRes2.status).toBe(knownRes.status)
    expect(unknownBody1).toEqual(knownBody)
    expect(unknownBody2).toEqual(knownBody)

    const events = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'auth.login_failed'))
      .orderBy(asc(activityEvents.id))
      .all()

    expect(events).toHaveLength(2)
    // First event is for the known user
    expect(events[0].targetType).toBe('user')
    expect(events[0].count).toBe(1)
    // Second event groups BOTH unknown account attempts under one row with count 2
    expect(events[1]).toMatchObject({
      targetType: null,
      targetId: null,
      targetLabel: 'Unknown account',
      count: 2,
      summary: {
        reason: 'invalid_credentials',
        unknownAccount: true,
      },
    })

    // Neither the unknown email nor the accidentally pasted password string is stored
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain('nobody1@lab.org')
    expect(serialized).not.toContain('accidental_pasted_secret_pw')
  })

  it('records self-registration, user CRUD (with role change), approve, password change/reset, delete, restore, and session revoke', async () => {
    const admin = await createTestUser(db, {
      email: 'admin@lab.org',
      name: 'Admin User',
      password: 'AdminPassword123!',
      role: 'admin',
    })
    const { cookieHeader: adminCookie } = await createAuthenticatedSession(db, admin.id)
    const app = createApp()

    // 1. Self-register
    const selfRegRes = await app.request('/api/auth/self-register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'pending@lab.org',
        name: 'Pending User',
        password: 'PendingPassword123!',
      }),
    })
    expect(selfRegRes.status).toBe(201)
    const { user: pendingUser } = (await selfRegRes.json()) as { user: { id: number } }

    // 2. Approve user
    const approveRes = await app.request(`/api/auth/users/${pendingUser.id}/approve`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie },
    })
    expect(approveRes.status).toBe(200)

    // 3. Admin create user
    const createRes = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        email: 'newmember@lab.org',
        name: 'New Member',
        password: 'MemberPassword123!',
        role: 'member',
      }),
    })
    expect(createRes.status).toBe(201)
    const { user: createdUser } = (await createRes.json()) as { user: { id: number } }

    // 4. Admin update user (including role change)
    const updateRes = await app.request(`/api/auth/users/${createdUser.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Promoted Member',
        role: 'viewer',
      }),
    })
    expect(updateRes.status).toBe(200)

    // 5. Self profile update (PATCH /me)
    const { cookieHeader: memberCookie } = await createAuthenticatedSession(db, createdUser.id)
    const meUpdateRes = await app.request('/api/auth/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({ name: 'Self Renamed' }),
    })
    expect(meUpdateRes.status).toBe(200)

    // 6. Self password change (PATCH /me/password)
    const pwChangeRes = await app.request('/api/auth/me/password', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({
        currentPassword: 'MemberPassword123!',
        newPassword: 'BrandNewPassword456!',
      }),
    })
    expect(pwChangeRes.status).toBe(200)

    // 7. Admin password reset (PATCH /users/:id/password)
    const pwResetRes = await app.request(`/api/auth/users/${createdUser.id}/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ password: 'AdminResetPassword789!' }),
    })
    expect(pwResetRes.status).toBe(200)

    // 8. Admin revoke a specific session (DELETE /sessions/:id)
    const extraSession = await createAuthenticatedSession(db, pendingUser.id)
    const sessionRow = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, pendingUser.id))
      .get()
    expect(sessionRow).toBeDefined()
    expect(extraSession.cookieHeader).toBeTruthy()

    const revokeSessionRes = await app.request(`/api/auth/sessions/${sessionRow!.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    })
    expect(revokeSessionRes.status).toBe(200)

    // 9. Admin soft-delete user (DELETE /users/:id)
    const deleteRes = await app.request(`/api/auth/users/${createdUser.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    })
    expect(deleteRes.status).toBe(200)

    // 10. Admin restore user (POST /users/:id/restore)
    const restoreRes = await app.request(`/api/auth/users/${createdUser.id}/restore`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    })
    expect(restoreRes.status).toBe(200)

    const events = await db
      .select()
      .from(activityEvents)
      .orderBy(asc(activityEvents.id))
      .all()

    expect(events.map((e) => e.action)).toEqual([
      'auth.self_registered',
      'user.approved',
      'user.created',
      'user.updated',
      'user.updated',
      'user.password_changed',
      'user.password_reset',
      'session.revoked',
      'user.deleted',
      'user.restored',
    ])

    for (const ev of events) {
      expect(ev.category).toBe('security')
    }

    expect(events[0].summary).toEqual({ pendingApproval: true })
    expect(events[1].summary).toEqual({ role: 'member' })
    expect(events[2].summary).toEqual({ role: 'member', approved: true })
    expect(events[3].summary).toEqual({
      changes: {
        name: { from: 'New Member', to: 'Promoted Member' },
        role: { from: 'member', to: 'viewer' },
      },
    })
    expect(events[4].summary).toEqual({
      changes: {
        name: { from: 'Promoted Member', to: 'Self Renamed' },
      },
    })
    expect(events[5].summary).toEqual({ selfService: true })
    expect(events[6].summary).toEqual({ sessionsRevoked: 1 })
    expect(events[7]).toMatchObject({
      action: 'session.revoked',
      targetType: 'session',
      targetId: sessionRow!.id,
      summary: {
        targetUserId: pendingUser.id,
        targetUserName: 'Pending User',
        revokedCount: 1,
      },
    })
    expect(events[8]).toMatchObject({
      action: 'user.deleted',
      summary: {
        role: 'viewer',
        sessionsRevoked: 0,
        connectedAppsRevoked: 0,
        destructive: true,
      },
    })
    expect(events[9].summary).toEqual({ role: 'viewer' })

    // Verify no passwords or hashes leaked
    const allTargets = await db.select().from(activityEventTargets).all()
    const combined = JSON.stringify({ events, allTargets })
    for (const secret of [
      'PendingPassword123!',
      'MemberPassword123!',
      'BrandNewPassword456!',
      'AdminResetPassword789!',
      '$2a$',
      '$2b$',
    ]) {
      expect(combined).not.toContain(secret)
    }
  })

  it('records system.initialized as system actor and error_log.resolved / error_log.cleaned_up', async () => {
    const app = createApp()

    // Initialize system on a fresh empty-users DB
    const initRes = await app.request('/api/setup/initialize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        adminName: 'First Admin',
        adminEmail: 'first-admin@lab.org',
        adminPassword: 'SetupAdminPassword1!',
        storageTypes: [{ name: 'Freezer' }],
        specimenTypes: [{ name: 'Blood', containerTypes: ['cryovial_tube'] }],
        units: [
          { name: 'items', symbol: 'items', category: 'count' },
          { name: 'spots', symbol: 'spots', category: 'count' },
          { name: 'tubes', symbol: 'tubes', category: 'count' },
          { name: 'microliter', symbol: 'µL', category: 'volume' },
          { name: 'milliliter', symbol: 'mL', category: 'volume' },
        ],
        locations: [{ name: 'Freezer 1', storageTypeId: 'Freezer' }],
      }),
    })
    expect(initRes.status).toBe(200)

    const admin = await db.select().from(users).where(eq(users.id, 1)).get()
    expect(admin).toBeDefined()
    const { cookieHeader: adminCookie } = await createAuthenticatedSession(db, admin!.id)

    // Seed an error log row and resolve + cleanup
    const [errRow] = await db
      .insert(errorLogs)
      .values({
        timestamp: '2020-01-01 00:00:00',
        source: 'backend',
        level: 'error',
        message: 'Old test error',
        resolved: false,
      })
      .returning()

    const resolveRes = await app.request(`/api/error-logs/${errRow.id}/resolve`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie },
    })
    expect(resolveRes.status).toBe(200)

    const cleanupRes = await app.request('/api/error-logs/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ retentionDays: 30 }),
    })
    expect(cleanupRes.status).toBe(200)

    const events = await db
      .select()
      .from(activityEvents)
      .orderBy(asc(activityEvents.id))
      .all()

    expect(events.map((e) => e.action)).toEqual([
      'system.initialized',
      'error_log.resolved',
      'error_log.cleaned_up',
    ])

    expect(events[0]).toMatchObject({
      category: 'security',
      actorType: 'system',
      channel: 'system',
      summary: {
        adminName: 'First Admin',
        specimenTypesCount: 1,
        locationsCount: 1,
      },
    })
    expect(events[1]).toMatchObject({
      category: 'security',
      actorUserId: admin!.id,
      targetType: 'error_log',
      targetId: String(errRow.id),
      summary: { errorLogId: errRow.id, resolved: true },
    })
    expect(events[2]).toMatchObject({
      category: 'security',
      actorUserId: admin!.id,
      summary: { deletedCount: 1, retentionDays: 30 },
    })
    expect(JSON.stringify(events)).not.toContain('SetupAdminPassword1!')
  })

  it('keeps the signed-in actor on failed POST /auth/switch and skips no-op user updates (S7, S11)', async () => {
    const admin = await createTestUser(db, {
      email: 'switch-admin@lab.org',
      name: 'Admin Switcher',
      password: 'Password123!',
      role: 'admin',
    })
    const target = await createTestUser(db, {
      email: 'switch-target@lab.org',
      name: 'Target User',
      password: 'Password123!',
      role: 'member',
    })
    const { cookieHeader: adminCookie } = await createAuthenticatedSession(db, admin.id)

    const app = createApp()

    // S7: failed POST /api/auth/switch keeps the signed-in actor
    const failedSwitch = await app.request('/api/auth/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ userId: target.id, password: 'WrongPassword!' }),
    })
    expect(failedSwitch.status).toBe(401)

    const failedEvents = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'auth.login_failed'))
      .all()
    expect(failedEvents).toHaveLength(1)
    expect(failedEvents[0]).toMatchObject({
      actorType: 'user',
      actorUserId: admin.id,
      actorName: 'Admin Switcher',
      actorRole: 'admin',
      targetType: 'user',
      targetId: String(target.id),
      targetLabel: 'Target User',
      summary: { reason: 'invalid_password', unknownAccount: false },
    })

    // S11: no-op PATCH /api/auth/me and no-op PUT /api/auth/users/:id succeed and record no user.updated event
    const noopMe = await app.request('/api/auth/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Admin Switcher', email: 'switch-admin@lab.org' }),
    })
    expect(noopMe.status).toBe(200)

    const noopUser = await app.request(`/api/auth/users/${target.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Target User',
        email: 'switch-target@lab.org',
        role: 'member',
      }),
    })
    expect(noopUser.status).toBe(200)

    const userUpdatedEvents = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'user.updated'))
      .all()
    expect(userUpdatedEvents).toHaveLength(0)
  })
})
