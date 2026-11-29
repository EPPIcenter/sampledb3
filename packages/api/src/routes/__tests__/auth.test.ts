import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createTestClient, loginAndGetCookie, authenticatedRequest, extractSessionId, createAuthenticatedClientWrapper } from '../../__tests__/helpers/test-client'
import { Hono } from 'hono'
import { createAuthRoutes } from '../auth'
import { activityGuardMiddleware } from '../../lib/activity/guard'
import { handleRouteError } from '../../lib/error-handler'
import { utcNow } from '../../lib/datetime'
import { setupTestDatabase, cleanupTestDatabase } from '../../__tests__/helpers/db-setup'
import { users, sessions, errorLogs, settings } from '../../db/schema'
import { eq } from 'drizzle-orm'
import bcrypt from 'bcryptjs'
import { BCRYPT_COST, hashSessionToken } from '../../lib/auth/auth-service'
import type { Database } from '../../db/client'
import {
  createTestUser,
  setupPasswordRequirements,
  setupSessionSettings,
} from '../../__tests__/helpers/auth-helpers'
import type { ErrorResponse, UserResponse, ValidationErrorResponse, SuccessResponse } from '../../__tests__/helpers/test-types'

describe('Auth API', () => {
  let app: Hono
  let testDb: Database
  let sqlite: any
  let adminCookieHeader: string

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    testDb = setup.db
    sqlite = setup.sqlite

    // Setup required settings for auth to work
    await setupPasswordRequirements(testDb, 8)
    await setupSessionSettings(testDb, 604800) // 7 days

    // Create an admin user for registration tests
    await createTestUser(testDb, {
      email: 'admin@test.com',
      name: 'Admin User',
      password: 'password123',
      role: 'admin',
    })

    // Pass testDb as both database and settingsDb for tests
    const authRoutes = createAuthRoutes(testDb, testDb)
    app = new Hono()
    app.use('*', (c, next) => {
      c.set('db', testDb)
      return next()
    })
    app.use('*', activityGuardMiddleware())
    app.onError((err, c) => handleRouteError(err, c))
    app.route('/api/auth', authRoutes)

    // Login as admin to get cookie for registration tests
    adminCookieHeader = await loginAndGetCookie(app, 'admin@test.com', 'password123')
  })

  afterEach(() => {
    if (sqlite) {
      cleanupTestDatabase(sqlite)
    }
  })

  describe('POST /api/auth/register', () => {
    it('should register a new user', async () => {
      const res = await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'test@example.com',
          name: 'Test User',
          password: 'password123',
          role: 'member',
        },
      })

      expect(res.status).toBe(201)
      const data = await res.json() as UserResponse
      expect(data.user).toBeDefined()
      expect(data.user.email).toBe('test@example.com')
      expect(data.user.name).toBe('Test User')
      expect(data.user).not.toHaveProperty('passwordHash')
    })

    it('should reject invalid email', async () => {
      const res = await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'invalid-email',
          name: 'Test User',
          password: 'password123',
        },
      })

      expect(res.status).toBe(400)
    })

    it('should reject short password', async () => {
      const res = await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'test@example.com',
          name: 'Test User',
          password: 'short',
        },
      })

      expect(res.status).toBe(400)
    })

    it('should reject duplicate email', async () => {
      // Register first user
      await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'duplicate@example.com',
          name: 'User 1',
          password: 'password123',
        },
      })

      // Try to register with same email
      const res = await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'duplicate@example.com',
          name: 'User 2',
          password: 'password123',
        },
      })

      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/auth/login', () => {
    beforeEach(async () => {
      // Create a test user (approved so they can log in)
      const createdAt = utcNow()
      const passwordHash = await bcrypt.hash('password123', BCRYPT_COST)
      await testDb.insert(users).values({
        email: 'login@example.com',
        name: 'Login Test User',
        passwordHash,
        role: 'member',
        createdAt,
        approvedAt: createdAt,
      })
    })

    it('should login with valid email credentials', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth.login.$post({
        json: {
          emailOrUsername: 'login@example.com',
          password: 'password123',
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user).toBeDefined()
      expect(data.user.email).toBe('login@example.com')

      // Check for session cookie
      const cookies = res.headers.get('set-cookie')
      expect(cookies).toContain('session_id')
    })

    it('should reject invalid email', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth.login.$post({
        json: {
          emailOrUsername: 'nonexistent@example.com',
          password: 'password123',
        },
      })

      expect(res.status).toBe(401)
    })

    it('should reject invalid password', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth.login.$post({
        json: {
          emailOrUsername: 'login@example.com',
          password: 'wrongpassword',
        },
      })

      expect(res.status).toBe(401)
    })
  })

  describe('POST /api/auth/login rejects unapproved user', () => {
    it('should reject login when account is pending approval', async () => {
      await createTestUser(testDb, {
        email: 'pending@example.com',
        name: 'Pending User',
        password: 'password123',
        approvedAt: null,
      })

      const client = createTestClient(app)
      const res = await client.api.auth.login.$post({
        json: {
          emailOrUsername: 'pending@example.com',
          password: 'password123',
        },
      })

      expect(res.status).toBe(401)
      const data = await res.json() as ErrorResponse
      expect(data.error).toBe('Account pending approval')
    })
  })

  describe('POST /api/auth/switch', () => {
    const switchTo = (json: { userId: number; password: string }) =>
      authenticatedRequest(app, '/api/auth/switch', { method: 'POST', cookie: adminCookieHeader, json })

    it('answers a missing user and a wrong password the same way', async () => {
      const target = await createTestUser(testDb, { email: 'target@test.com', name: 'Target', password: 'password123' })

      const missing = await switchTo({ userId: 99999, password: 'guess' })
      const wrong = await switchTo({ userId: target.id, password: 'guess' })

      expect(missing.status).toBe(401)
      expect(wrong.status).toBe(401)
      expect(await missing.json()).toEqual(await wrong.json())
    })

    it('reports pending approval only after the password is correct', async () => {
      const pending = await createTestUser(testDb, {
        email: 'pending-switch@test.com',
        name: 'Pending',
        password: 'password123',
        approvedAt: null,
      })

      const wrong = (await (await switchTo({ userId: pending.id, password: 'guess' })).json()) as ErrorResponse
      const right = (await (await switchTo({ userId: pending.id, password: 'password123' })).json()) as ErrorResponse

      expect(wrong.error).toBe('Invalid password')
      expect(right.error).toBe('Account pending approval')
    })
  })

  describe('POST /api/auth/self-register', () => {
    it('should create user with approvedAt null', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth['self-register'].$post({
        json: {
          email: 'selfreg@example.com',
          name: 'Self Reg User',
          password: 'password123',
        },
      })

      expect(res.status).toBe(201)
      const data = await res.json() as UserResponse
      expect(data.user).toBeDefined()
      expect(data.user.email).toBe('selfreg@example.com')
      expect(data.user.name).toBe('Self Reg User')
      expect(data.user).not.toHaveProperty('passwordHash')

      const dbUser = await testDb.select().from(users).where(eq(users.email, 'selfreg@example.com')).get()
      expect(dbUser?.approvedAt).toBeNull()
    })

    it('should reject duplicate email', async () => {
      await createTestUser(testDb, {
        email: 'exists@example.com',
        name: 'Existing User',
        password: 'password123',
      })

      const client = createTestClient(app)
      const res = await client.api.auth['self-register'].$post({
        json: {
          email: 'exists@example.com',
          name: 'Another User',
          password: 'password123',
        },
      })

      expect(res.status).toBe(400)
      const data = await res.json() as ErrorResponse
      expect(data.error).toContain('Email already in use')
    })

    it('should validate password length', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth['self-register'].$post({
        json: {
          email: 'shortpw@example.com',
          name: 'Short PW User',
          password: 'short',
        },
      })

      expect(res.status).toBe(400)
    })
  })

  describe('PATCH /api/auth/users/:id/approve', () => {
    it('should approve pending user', async () => {
      const pendingUser = await createTestUser(testDb, {
        email: 'pending@example.com',
        name: 'Pending User',
        password: 'password123',
        approvedAt: null,
      })

      const res = await authenticatedRequest(app, `/api/auth/users/${pendingUser.id}/approve`, {
        method: 'PATCH',
        cookie: adminCookieHeader,
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user.approvedAt).toBeDefined()

      const dbUser = await testDb.select().from(users).where(eq(users.id, pendingUser.id)).get()
      expect(dbUser?.approvedAt).not.toBeNull()

      const loginRes = await createTestClient(app).api.auth.login.$post({
        json: { emailOrUsername: 'pending@example.com', password: 'password123' },
      })
      expect(loginRes.status).toBe(200)
    })

    it('should reject when not admin', async () => {
      const member = await createTestUser(testDb, {
        email: 'member@example.com',
        name: 'Member User',
        password: 'password123',
        role: 'member',
      })
      const memberCookie = await loginAndGetCookie(app, 'member@example.com', 'password123')

      const pendingUser = await createTestUser(testDb, {
        email: 'pending2@example.com',
        name: 'Pending 2',
        password: 'password123',
        approvedAt: null,
      })

      const res = await authenticatedRequest(app, `/api/auth/users/${pendingUser.id}/approve`, {
        method: 'PATCH',
        cookie: memberCookie,
      })

      expect(res.status).toBe(403)
    })
  })

  describe('POST /api/auth/login with username', () => {
    beforeEach(async () => {
      // Create a test user with username
      await createTestUser(testDb, {
        email: 'user@example.com',
        name: 'Username User',
        username: 'testuser',
        password: 'password123',
      })
    })

    it('should login with username', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth.login.$post({
        json: {
          emailOrUsername: 'testuser',
          password: 'password123',
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user).toBeDefined()
      expect(data.user.email).toBe('user@example.com')
      expect(data.user.username).toBe('testuser')

      // Check for session cookie
      const cookies = res.headers.get('set-cookie')
      expect(cookies).toContain('session_id')
    })

    it('matches an email before a username that equals it', async () => {
      await testDb.insert(users).values({
        email: 'squatter@example.com',
        name: 'Squatter',
        username: 'victim@example.com',
        passwordHash: await bcrypt.hash('squatter123', BCRYPT_COST),
        role: 'member',
        createdAt: utcNow(),
        approvedAt: utcNow(),
      })
      await createTestUser(testDb, { email: 'victim@example.com', name: 'Victim', password: 'password123' })

      const res = await createTestClient(app).api.auth.login.$post({
        json: { emailOrUsername: 'victim@example.com', password: 'password123' },
      })
      expect(res.status).toBe(200)
    })

    it('rejects a username containing "@"', async () => {
      const res = await createTestClient(app).api.auth['self-register'].$post({
        json: { email: 'new@example.com', name: 'New', username: 'other@example.com', password: 'password123' },
      })
      expect(res.status).toBe(400)
    })

    it('should reject invalid username', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth.login.$post({
        json: {
          emailOrUsername: 'nonexistentuser',
          password: 'password123',
        },
      })

      expect(res.status).toBe(401)
    })

    it('should reject login with username when user has no username', async () => {
      // Create user without username
      await createTestUser(testDb, {
        email: 'nousername@example.com',
        name: 'No Username User',
        username: null,
        password: 'password123',
      })

      const client = createTestClient(app)
      const res = await client.api.auth.login.$post({
        json: {
          emailOrUsername: 'nousername@example.com', // Should use email, not username
          password: 'password123',
        },
      })

      // Should work with email
      expect(res.status).toBe(200)
    })
  })

  describe('POST /api/auth/register with username', () => {
    it('should register a new user with username', async () => {
      const res = await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'newuser@example.com',
          name: 'New User',
          username: 'newuser',
          password: 'password123',
          role: 'member',
        },
      })

      expect(res.status).toBe(201)
      const data = await res.json() as UserResponse
      expect(data.user).toBeDefined()
      expect(data.user.email).toBe('newuser@example.com')
      expect(data.user.username).toBe('newuser')
    })

    it('should register a user without username (username optional)', async () => {
      const res = await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'nousername@example.com',
          name: 'No Username',
          password: 'password123',
          role: 'member',
        },
      })

      expect(res.status).toBe(201)
      const data = await res.json() as UserResponse
      expect(data.user).toBeDefined()
      expect(data.user.username).toBeUndefined()
    })

    it('should reject duplicate username during registration', async () => {
      // Register first user with username
      await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'first@example.com',
          name: 'First User',
          username: 'duplicate',
          password: 'password123',
        },
      })

      // Try to register with same username
      const res = await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: {
          email: 'second@example.com',
          name: 'Second User',
          username: 'duplicate',
          password: 'password123',
        },
      })

      expect(res.status).toBe(400)
      const data = await res.json() as ErrorResponse
      expect(data.error).toContain('Username already in use')
    })
  })

  describe('PATCH /api/auth/me - Profile Update', () => {
    let testUser: any
    let cookieHeader: string

    beforeEach(async () => {
      // Create and authenticate a test user
      testUser = await createTestUser(testDb, {
        email: 'profile@example.com',
        name: 'Profile User',
        username: 'profileuser',
        password: 'password123',
      })

      // Login to get a session cookie
      cookieHeader = await loginAndGetCookie(app, 'profile@example.com', 'password123')
    })

    it('should update name only', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          name: 'Updated Name',
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user.name).toBe('Updated Name')
      expect(data.user.email).toBe('profile@example.com')
      expect(data.user.username).toBe('profileuser')
    })

    it('should update email only', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          email: 'newemail@example.com',
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user.email).toBe('newemail@example.com')
      expect(data.user.name).toBe('Profile User')
    })

    it('should update username only', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          username: 'newusername',
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user.username).toBe('newusername')
    })

    it('should update multiple fields at once', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          name: 'New Name',
          email: 'newemail@example.com',
          username: 'newusername',
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user.name).toBe('New Name')
      expect(data.user.email).toBe('newemail@example.com')
      expect(data.user.username).toBe('newusername')
    })

    it('should clear username (set to null)', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          username: null,
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user.username).toBeUndefined()
    })

    it('should reject duplicate email', async () => {
      // Create another user
      await createTestUser(testDb, {
        email: 'other@example.com',
        name: 'Other User',
        password: 'password123',
      })

      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          email: 'other@example.com',
        },
      })

      expect(res.status).toBe(400)
      const data = await res.json() as ErrorResponse
      expect(data.error).toContain('Email already in use')
    })

    it('should reject duplicate username', async () => {
      // Create another user with username
      await createTestUser(testDb, {
        email: 'other@example.com',
        name: 'Other User',
        username: 'otheruser',
        password: 'password123',
      })

      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          username: 'otheruser',
        },
      })

      expect(res.status).toBe(400)
      const data = await res.json() as ErrorResponse
      expect(data.error).toContain('Username already in use')
    })

    it('should reject invalid email format', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          email: 'invalid-email',
        },
      })

      expect(res.status).toBe(400)
    })

    it('should reject empty name', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          name: '',
        },
      })

      expect(res.status).toBe(400)
    })

    it('should require authentication (401 without session)', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth.me.$patch({
        json: {
          name: 'New Name',
        },
      })

      expect(res.status).toBe(401)
    })

    it('should return updated user data with username', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          username: 'updateduser',
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user).toHaveProperty('id')
      expect(data.user).toHaveProperty('email')
      expect(data.user).toHaveProperty('username')
      expect(data.user).toHaveProperty('name')
      expect(data.user).toHaveProperty('role')
      expect(data.user.username).toBe('updateduser')
    })
  })

  describe('PATCH /api/auth/me/password - Password Change', () => {
    let testUser: any
    let cookieHeader: string

    beforeEach(async () => {
      // Create and authenticate a test user
      testUser = await createTestUser(testDb, {
        email: 'password@example.com',
        name: 'Password User',
        password: 'oldpassword123',
      })

      // Login to get a session cookie
      cookieHeader = await loginAndGetCookie(app, 'password@example.com', 'oldpassword123')
    })

    it('should change password with valid current password', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me/password', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          currentPassword: 'oldpassword123',
          newPassword: 'newpassword123',
        },
      })

      expect(res.status).toBe(200)
      const data = await res.json() as SuccessResponse
      expect(data.message).toContain('Password changed successfully')

      // Verify we can login with new password
      const loginClient = createTestClient(app)
      const loginRes = await loginClient.api.auth.login.$post({
        json: {
          emailOrUsername: 'password@example.com',
          password: 'newpassword123',
        },
      })

      expect(loginRes.status).toBe(200)
    })

    it('should reject incorrect current password', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me/password', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          currentPassword: 'wrongpassword',
          newPassword: 'newpassword123',
        },
      })

      expect(res.status).toBe(401)
      const data = await res.json() as ErrorResponse
      expect(data.error).toContain('Current password is incorrect')
    })

    it('should reject password shorter than minimum length', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me/password', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          currentPassword: 'oldpassword123',
          newPassword: 'short',
        },
      })

      expect(res.status).toBe(400)
      const data = await res.json() as ErrorResponse
      expect(data.error).toContain('Password must be at least')
    })

    it('should require authentication (401 without session)', async () => {
      const client = createTestClient(app)
      const res = await client.api.auth['me/password'].$patch({
        json: {
          currentPassword: 'oldpassword123',
          newPassword: 'newpassword123',
        },
      })

      expect(res.status).toBe(401)
    })

    it('should verify password hash is updated', async () => {
      await authenticatedRequest(app, '/api/auth/me/password', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          currentPassword: 'oldpassword123',
          newPassword: 'newpassword123',
        },
      })

      // Get user from database and verify hash changed
      const updatedUser = await testDb
        .select()
        .from(users)
        .where(eq(users.id, testUser.id))
        .get()

      expect(updatedUser).toBeDefined()
      const isValid = await bcrypt.compare('newpassword123', updatedUser!.passwordHash)
      expect(isValid).toBe(true)
    })

    it('should revoke other sessions except current after password change', async () => {
      // Extract current session ID from cookie header
      const currentSessionId = extractSessionId(cookieHeader)
      if (!currentSessionId) {
        throw new Error('Could not extract session ID from cookie header')
      }
      
      // Create additional sessions for the user
      await testDb.insert(sessions).values({
        id: 'session1',
        tokenHash: hashSessionToken('session1-token'),
        userId: testUser.id,
        expiresAt: Math.floor(Date.now() / 1000) + 604800,
      })

      await testDb.insert(sessions).values({
        id: 'session2',
        tokenHash: hashSessionToken('session2-token'),
        userId: testUser.id,
        expiresAt: Math.floor(Date.now() / 1000) + 604800,
      })

      // Verify we have 3 sessions before password change (current + 2 additional)
      const sessionsBefore = await testDb
        .select()
        .from(sessions)
        .where(eq(sessions.userId, testUser.id))
        .all()
      expect(sessionsBefore.length).toBe(3)

      // Change password
      await authenticatedRequest(app, '/api/auth/me/password', {
        method: 'PATCH',
        cookie: cookieHeader,
        json: {
          currentPassword: 'oldpassword123',
          newPassword: 'newpassword123',
        },
      })

      // Verify only the current session remains
      const remainingSessions = await testDb
        .select()
        .from(sessions)
        .where(eq(sessions.userId, testUser.id))
        .all()

      expect(remainingSessions.length).toBe(1)
      expect(remainingSessions[0].tokenHash).toBe(hashSessionToken(currentSessionId))
    })
  })

  describe('PUT /api/auth/users/:id - Admin Update User (role)', () => {
    it('should return 400 when demoting the only admin to member', async () => {
      const admins = await testDb
        .select()
        .from(users)
        .where(eq(users.role, 'admin'))
      const admin = admins[0]
      if (!admin) throw new Error('No admin user')
      const res = await authenticatedRequest(app, `/api/auth/users/${admin.id}`, {
        method: 'PUT',
        cookie: adminCookieHeader,
        json: { role: 'member' },
      })
      expect(res.status).toBe(400)
      const data = await res.json() as ErrorResponse
      expect(data.error).toBe('Cannot remove the last admin')
    })

    it('should return 200 when demoting one of two admins to member', async () => {
      const secondAdmin = await createTestUser(testDb, {
        email: 'admin2@test.com',
        name: 'Second Admin',
        password: 'password123',
        role: 'admin',
      })
      const res = await authenticatedRequest(app, `/api/auth/users/${secondAdmin.id}`, {
        method: 'PUT',
        cookie: adminCookieHeader,
        json: { role: 'member' },
      })
      expect(res.status).toBe(200)
      const data = await res.json() as UserResponse
      expect(data.user.role).toBe('member')
    })
  })
  describe('bad input returns 4xx (#120)', () => {
    let deletedUser: typeof users.$inferSelect
    let member: typeof users.$inferSelect
    let memberCookie: string

    beforeEach(async () => {
      deletedUser = await createTestUser(testDb, {
        email: 'gone@example.com',
        name: 'Gone User',
        username: 'goneuser',
        password: 'password123',
      })
      await testDb.update(users).set({ deletedAt: utcNow() }).where(eq(users.id, deletedUser.id))
      member = await createTestUser(testDb, {
        email: 'member@example.com',
        name: 'Member',
        username: 'memberuser',
        password: 'password123',
      })
      memberCookie = await loginAndGetCookie(app, 'member@example.com', 'password123')
    })

    async function expectDeletedHolderConflict(res: Response, field: 'Email' | 'Username') {
      expect(res.status).toBe(409)
      const data = await res.json() as ErrorResponse
      expect(data.error).toBe(
        `${field} already in use by a deleted user. Restore that user, or choose another ${field.toLowerCase()}.`
      )
    }

    it('returns 400 for an empty PATCH /me body and leaves the user unchanged', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', { method: 'PATCH', cookie: memberCookie, json: {} })
      expect(res.status).toBe(400)
      expect((await res.json() as ErrorResponse).error).toBe('Nothing to update: send at least one field to change.')
      const row = await testDb.select().from(users).where(eq(users.id, member.id)).get()
      expect(row?.name).toBe('Member')
    })

    it('returns 400 for an empty PUT /users/:id body', async () => {
      const res = await authenticatedRequest(app, `/api/auth/users/${member.id}`, {
        method: 'PUT',
        cookie: adminCookieHeader,
        json: {},
      })
      expect(res.status).toBe(400)
      expect((await res.json() as ErrorResponse).error).toBe('Nothing to update: send at least one field to change.')
    })

    it.each([
      ['Email', { email: 'gone@example.com' }],
      ['Username', { username: 'goneuser' }],
    ] as const)('returns 409 when PATCH /me takes the %s of a deleted user', async (field, json) => {
      const res = await authenticatedRequest(app, '/api/auth/me', { method: 'PATCH', cookie: memberCookie, json })
      await expectDeletedHolderConflict(res, field)
    })

    it.each([
      ['Email', { email: 'gone@example.com' }],
      ['Username', { username: 'goneuser' }],
    ] as const)('returns 409 when an admin gives a user the %s of a deleted user', async (field, json) => {
      const res = await authenticatedRequest(app, `/api/auth/users/${member.id}`, {
        method: 'PUT',
        cookie: adminCookieHeader,
        json,
      })
      await expectDeletedHolderConflict(res, field)
    })

    it.each([
      ['Email', { email: 'gone@example.com', username: 'fresh' }],
      ['Username', { email: 'fresh@example.com', username: 'goneuser' }],
    ] as const)('returns 409 when self-registering with the %s of a deleted user', async (field, identity) => {
      const res = await app.request('/api/auth/self-register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...identity, name: 'New', password: 'password123' }),
      })
      await expectDeletedHolderConflict(res, field)
    })

    it('returns 409 when an admin registers a user with the email of a deleted user', async () => {
      const res = await authenticatedRequest(app, '/api/auth/register', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: { email: 'gone@example.com', name: 'New', password: 'password123', role: 'member' },
      })
      await expectDeletedHolderConflict(res, 'Email')
    })

    it('still returns 400 when an active user holds the email', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: memberCookie,
        json: { email: 'admin@test.com' },
      })
      expect(res.status).toBe(400)
      expect((await res.json() as ErrorResponse).error).toBe('Email already in use')
    })

    it('lets a user keep their own email and username', async () => {
      const res = await authenticatedRequest(app, '/api/auth/me', {
        method: 'PATCH',
        cookie: memberCookie,
        json: { email: 'member@example.com', username: 'memberuser', name: 'Renamed' },
      })
      expect(res.status).toBe(200)
    })

    it('restores a deleted user whose email and username are free', async () => {
      const res = await authenticatedRequest(app, `/api/auth/users/${deletedUser.id}/restore`, {
        method: 'POST',
        cookie: adminCookieHeader,
      })
      expect(res.status).toBe(200)
      const row = await testDb.select().from(users).where(eq(users.id, deletedUser.id)).get()
      expect(row?.deletedAt).toBeNull()
    })
  })

  describe('500 error logging through handleRouteError', () => {
    it('logs unexpected 500s from PATCH /me/password, PATCH /users/:id/password, POST /switch, and DELETE /users/:id', async () => {
      const target = await createTestUser(testDb, {
        email: 'target500@example.com',
        name: 'Target',
        password: 'password123',
        role: 'member',
      })
      // Remove password and session settings so the missing-configuration 500s trigger.
      await testDb.delete(settings).where(eq(settings.key, 'password_requirements'))
      await testDb.delete(settings).where(eq(settings.key, 'session_settings'))
      const { clearSettingsCache } = await import('../../lib/settings')
      clearSettingsCache(testDb)

      const mePwd = await authenticatedRequest(app, '/api/auth/me/password', {
        method: 'PATCH',
        cookie: adminCookieHeader,
        json: { currentPassword: 'password123', newPassword: 'newpassword123' },
      })
      expect(mePwd.status).toBe(500)

      const resetPwd = await authenticatedRequest(app, `/api/auth/users/${target.id}/password`, {
        method: 'PATCH',
        cookie: adminCookieHeader,
        json: { password: 'newpassword123' },
      })
      expect(resetPwd.status).toBe(500)

      const sw = await authenticatedRequest(app, '/api/auth/switch', {
        method: 'POST',
        cookie: adminCookieHeader,
        json: { userId: target.id, password: 'password123' },
      })
      expect(sw.status).toBe(500)

      // Trigger a DB failure inside DELETE /users/:id after auth middleware passes.
      sqlite.exec(`
        CREATE TRIGGER fail_user_soft_delete BEFORE UPDATE OF deleted_at ON users
        BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;
      `)
      const del = await authenticatedRequest(app, `/api/auth/users/${target.id}`, {
        method: 'DELETE',
        cookie: adminCookieHeader,
      })
      expect(del.status).toBe(500)

      await new Promise((resolve) => setTimeout(resolve, 50))
      const logged = await testDb.select().from(errorLogs)
      expect(logged.filter((r) => r.level === 'error' && r.message.includes('Password requirements'))).toHaveLength(2)
      expect(logged.some((r) => r.level === 'error' && r.message.includes('Session settings'))).toBe(true)
      expect(logged.some((r) => r.level === 'error' && r.message.includes('simulated delete failure'))).toBe(true)
    })
  })
})



