import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import { createTestConnectedApp } from '../../__tests__/helpers/mcp-test-client'
import { createAuthRoutes } from '../auth'
import { createMcpRoutes } from '../mcp'
import { users } from '../../db/schema'
import { hashConnectedAppToken } from '../../lib/mcp/auth'
import { setConnectedAppsSettings } from '../../lib/settings'

describe('Connected apps management routes', () => {
  let ctx: AuthenticatedRouteTestContext
  let adminId: number
  let memberId: number
  let viewerId: number

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: { email: 'admin@test.com', name: 'Admin User', role: 'admin' },
      additionalUsers: [
        { key: 'member', email: 'member@test.com', name: 'Member User', role: 'member' },
        { key: 'viewer', email: 'viewer@test.com', name: 'Viewer User', role: 'viewer' },
      ],
      mount: (app, { db }) => {
        app.route('/api/auth', createAuthRoutes(db, db))
        app.route('/api/mcp', createMcpRoutes(db))
      },
    })
    await setConnectedAppsSettings(ctx.db, { enabled: true })

    const admin = await ctx.db.select().from(users).where(eq(users.email, 'admin@test.com')).get()
    const member = await ctx.db.select().from(users).where(eq(users.email, 'member@test.com')).get()
    const viewer = await ctx.db.select().from(users).where(eq(users.email, 'viewer@test.com')).get()
    adminId = admin!.id
    memberId = member!.id
    viewerId = viewer!.id
  })

  afterEach(() => ctx.cleanup())

  async function postMcpInitialize(accessToken: string) {
    return ctx.request('/api/mcp', {
      method: 'POST',
      cookie: null,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json, text/event-stream',
      },
      json: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      },
    })
  }

  describe('GET /api/auth/me/connected-apps', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await ctx.request('/api/auth/me/connected-apps', { cookie: null })
      expect(res.status).toBe(401)
    })

    it('lists only the current user\'s active connections with app name, connected date, last used date, and no token material', async () => {
      const active = await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Claude Code',
        lastUsedAt: '2026-11-28 12:30:00',
        refreshToken: 'secret-refresh-token',
      })
      const neverUsed = await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Another MCP Client',
        lastUsedAt: null,
      })
      await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Revoked Client',
        revokedAt: '2026-11-27 00:00:00',
      })
      await createTestConnectedApp(ctx.db, {
        userId: adminId,
        clientName: 'Admin Client',
      })

      const res = await ctx.request('/api/auth/me/connected-apps', { cookie: ctx.cookies.member })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        connectedApps: Array<{
          id: string
          clientId: string
          clientName: string
          createdAt: string
          lastUsedAt?: string
        }>
      }

      expect(body.connectedApps).toHaveLength(2)
      const byId = new Map(body.connectedApps.map((c) => [c.id, c]))

      expect(byId.get(active.connectionId)).toMatchObject({
        id: active.connectionId,
        clientId: active.clientId,
        clientName: 'Claude Code',
        lastUsedAt: '2026-11-28 12:30:00',
      })
      expect(byId.get(active.connectionId)?.createdAt).toBeTruthy()

      expect(byId.get(neverUsed.connectionId)).toMatchObject({
        id: neverUsed.connectionId,
        clientId: neverUsed.clientId,
        clientName: 'Another MCP Client',
      })
      expect(byId.get(neverUsed.connectionId)?.lastUsedAt).toBeUndefined()

      // Tokens and hashes must never appear on the wire
      const serialized = JSON.stringify(body)
      expect(serialized).not.toContain(active.accessToken)
      expect(serialized).not.toContain(hashConnectedAppToken(active.accessToken))
      expect(serialized).not.toContain('secret-refresh-token')
      expect(serialized).not.toContain(hashConnectedAppToken('secret-refresh-token'))
    })

    it('allows a viewer to list their own connections', async () => {
      const conn = await createTestConnectedApp(ctx.db, {
        userId: viewerId,
        clientName: 'Claude Code',
      })

      const res = await ctx.request('/api/auth/me/connected-apps', { cookie: ctx.cookies.viewer })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { connectedApps: Array<{ id: string; clientName: string }> }
      expect(body.connectedApps).toHaveLength(1)
      expect(body.connectedApps[0]).toMatchObject({
        id: conn.connectionId,
        clientName: 'Claude Code',
      })
    })

    it('excludes expired connections from both the user list and admin user list while keeping active refreshable ones', async () => {
      const nowSec = Math.floor(Date.now() / 1000)
      const refreshable = await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Active Refreshable Client',
        expiresAt: nowSec - 60, // access token expired, refresh token still valid
        refreshToken: 'valid-refresh',
        refreshTokenExpiresAt: nowSec + 3600,
      })
      await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Expired 90d Client',
        expiresAt: nowSec - 90 * 24 * 60 * 60,
        refreshToken: 'expired-refresh',
        refreshTokenExpiresAt: nowSec - 60,
      })

      const meRes = await ctx.request('/api/auth/me/connected-apps', { cookie: ctx.cookies.member })
      expect(meRes.status).toBe(200)
      const meBody = (await meRes.json()) as { connectedApps: Array<{ id: string; clientName: string }> }
      expect(meBody.connectedApps.map((c) => c.id)).toEqual([refreshable.connectionId])

      const adminRes = await ctx.request(`/api/auth/users/${memberId}/connected-apps`, {
        cookie: ctx.cookie,
      })
      expect(adminRes.status).toBe(200)
      const adminBody = (await adminRes.json()) as { connectedApps: Array<{ id: string; clientName: string }> }
      expect(adminBody.connectedApps.map((c) => c.id)).toEqual([refreshable.connectionId])
    })
  })

  describe('DELETE /api/auth/me/connected-apps/:id', () => {
    it('returns 401 when unauthenticated', async () => {
      const conn = await createTestConnectedApp(ctx.db, { userId: memberId })
      const res = await ctx.request(`/api/auth/me/connected-apps/${conn.connectionId}`, {
        method: 'DELETE',
        cookie: null,
      })
      expect(res.status).toBe(401)
    })

    it('disconnects the user\'s own connection so it disappears from their list and the next MCP request is refused', async () => {
      const conn = await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Claude Code',
      })

      expect((await postMcpInitialize(conn.accessToken)).status).toBe(200)

      const delRes = await ctx.request(`/api/auth/me/connected-apps/${conn.connectionId}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(delRes.status).toBe(200)

      const listRes = await ctx.request('/api/auth/me/connected-apps', { cookie: ctx.cookies.member })
      const listBody = (await listRes.json()) as { connectedApps: unknown[] }
      expect(listBody.connectedApps).toHaveLength(0)

      const mcpAfter = await postMcpInitialize(conn.accessToken)
      expect(mcpAfter.status).toBe(401)
    })

    it('returns 404 when disconnecting another user\'s connection and leaves it active', async () => {
      const adminConn = await createTestConnectedApp(ctx.db, {
        userId: adminId,
        clientName: 'Claude Code',
      })

      const delRes = await ctx.request(`/api/auth/me/connected-apps/${adminConn.connectionId}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(delRes.status).toBe(404)

      expect((await postMcpInitialize(adminConn.accessToken)).status).toBe(200)
    })

    it('returns 404 when disconnecting an unknown or already-revoked connection', async () => {
      const unknownRes = await ctx.request('/api/auth/me/connected-apps/conn_does_not_exist', {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(unknownRes.status).toBe(404)

      const revokedConn = await createTestConnectedApp(ctx.db, {
        userId: memberId,
        revokedAt: '2026-11-28 00:00:00',
      })
      const secondRes = await ctx.request(`/api/auth/me/connected-apps/${revokedConn.connectionId}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(secondRes.status).toBe(404)
    })

    it('allows a viewer to disconnect their own connection', async () => {
      const conn = await createTestConnectedApp(ctx.db, { userId: viewerId })
      const delRes = await ctx.request(`/api/auth/me/connected-apps/${conn.connectionId}`, {
        method: 'DELETE',
        cookie: ctx.cookies.viewer,
      })
      expect(delRes.status).toBe(200)
      expect((await postMcpInitialize(conn.accessToken)).status).toBe(401)
    })
  })

  describe('Admin Connected apps endpoints', () => {
    it('allows an admin to list a user\'s active connections without leaking token material', async () => {
      const active = await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Claude Code',
        lastUsedAt: '2026-11-28 15:00:00',
        refreshToken: 'admin-view-secret',
      })
      await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Old Revoked',
        revokedAt: '2026-11-20 00:00:00',
      })
      await createTestConnectedApp(ctx.db, {
        userId: adminId,
        clientName: 'Admin App',
      })

      const res = await ctx.request(`/api/auth/users/${memberId}/connected-apps`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        connectedApps: Array<{
          id: string
          clientId: string
          clientName: string
          createdAt: string
          lastUsedAt?: string
        }>
      }

      expect(body.connectedApps).toHaveLength(1)
      expect(body.connectedApps[0]).toMatchObject({
        id: active.connectionId,
        clientId: active.clientId,
        clientName: 'Claude Code',
        lastUsedAt: '2026-11-28 15:00:00',
      })
      const serialized = JSON.stringify(body)
      expect(serialized).not.toContain(active.accessToken)
      expect(serialized).not.toContain(hashConnectedAppToken(active.accessToken))
      expect(serialized).not.toContain('admin-view-secret')
    })

    it('returns 404 for an unknown user and 400 for a non-numeric user id', async () => {
      expect((await ctx.request('/api/auth/users/99999/connected-apps')).status).toBe(404)
      expect((await ctx.request('/api/auth/users/abc/connected-apps')).status).toBe(400)
    })

    it('allows an admin to disconnect any user\'s connection and refuses subsequent MCP requests', async () => {
      const conn = await createTestConnectedApp(ctx.db, {
        userId: memberId,
        clientName: 'Claude Code',
      })

      expect((await postMcpInitialize(conn.accessToken)).status).toBe(200)

      const delRes = await ctx.request(`/api/auth/connected-apps/${conn.connectionId}`, {
        method: 'DELETE',
      })
      expect(delRes.status).toBe(200)

      const listRes = await ctx.request(`/api/auth/users/${memberId}/connected-apps`)
      const listBody = (await listRes.json()) as { connectedApps: unknown[] }
      expect(listBody.connectedApps).toHaveLength(0)

      expect((await postMcpInitialize(conn.accessToken)).status).toBe(401)
    })

    it('returns 404 when an admin disconnects an unknown or already-revoked connection', async () => {
      expect(
        (await ctx.request('/api/auth/connected-apps/conn_unknown', { method: 'DELETE' })).status,
      ).toBe(404)

      const revoked = await createTestConnectedApp(ctx.db, {
        userId: memberId,
        revokedAt: '2026-11-28 00:00:00',
      })
      expect(
        (await ctx.request(`/api/auth/connected-apps/${revoked.connectionId}`, { method: 'DELETE' }))
          .status,
      ).toBe(404)
    })

    it('forbids non-admins from listing another user\'s connections or using the admin disconnect endpoint', async () => {
      const conn = await createTestConnectedApp(ctx.db, { userId: memberId })

      expect(
        (await ctx.request(`/api/auth/users/${memberId}/connected-apps`, { cookie: ctx.cookies.member }))
          .status,
      ).toBe(403)
      expect(
        (await ctx.request(`/api/auth/users/${memberId}/connected-apps`, { cookie: ctx.cookies.viewer }))
          .status,
      ).toBe(403)
      expect(
        (
          await ctx.request(`/api/auth/connected-apps/${conn.connectionId}`, {
            method: 'DELETE',
            cookie: ctx.cookies.member,
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await ctx.request(`/api/auth/connected-apps/${conn.connectionId}`, {
            method: 'DELETE',
            cookie: ctx.cookies.viewer,
          })
        ).status,
      ).toBe(403)
    })
  })

  describe('Revocation when user access or sessions end', () => {
    it('revokes all of a user\'s connections when the user is soft-deleted, and keeps them revoked after restore', async () => {
      const conn1 = await createTestConnectedApp(ctx.db, { userId: memberId, clientName: 'Claude Code 1' })
      const conn2 = await createTestConnectedApp(ctx.db, { userId: memberId, clientName: 'Claude Code 2' })
      const otherConn = await createTestConnectedApp(ctx.db, { userId: viewerId, clientName: 'Viewer App' })

      expect((await postMcpInitialize(conn1.accessToken)).status).toBe(200)
      expect((await postMcpInitialize(conn2.accessToken)).status).toBe(200)

      const delRes = await ctx.request(`/api/auth/users/${memberId}`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)

      expect((await postMcpInitialize(conn1.accessToken)).status).toBe(401)
      expect((await postMcpInitialize(conn2.accessToken)).status).toBe(401)
      expect((await postMcpInitialize(otherConn.accessToken)).status).toBe(200)

      const listWhileDeleted = (await (
        await ctx.request(`/api/auth/users/${memberId}/connected-apps`)
      ).json()) as { connectedApps: unknown[] }
      expect(listWhileDeleted.connectedApps).toHaveLength(0)

      // Restoring the user must NOT revive revoked connections
      const restoreRes = await ctx.request(`/api/auth/users/${memberId}/restore`, { method: 'POST' })
      expect(restoreRes.status).toBe(200)

      expect((await postMcpInitialize(conn1.accessToken)).status).toBe(401)
      expect((await postMcpInitialize(conn2.accessToken)).status).toBe(401)
      const listAfterRestore = (await (
        await ctx.request(`/api/auth/users/${memberId}/connected-apps`)
      ).json()) as { connectedApps: unknown[] }
      expect(listAfterRestore.connectedApps).toHaveLength(0)
    })

    it('revokes all of a user\'s connections on self-service password change while keeping their current session', async () => {
      const conn = await createTestConnectedApp(ctx.db, { userId: memberId, clientName: 'Claude Code' })
      const otherConn = await createTestConnectedApp(ctx.db, { userId: viewerId, clientName: 'Viewer App' })

      expect((await postMcpInitialize(conn.accessToken)).status).toBe(200)

      const pwRes = await ctx.request('/api/auth/me/password', {
        method: 'PATCH',
        cookie: ctx.cookies.member,
        json: { currentPassword: 'password123', newPassword: 'newpassword456' },
      })
      expect(pwRes.status).toBe(200)

      expect((await postMcpInitialize(conn.accessToken)).status).toBe(401)
      expect((await postMcpInitialize(otherConn.accessToken)).status).toBe(200)

      // Current browser session stays valid and sees no active connections
      const listRes = await ctx.request('/api/auth/me/connected-apps', { cookie: ctx.cookies.member })
      expect(listRes.status).toBe(200)
      const listBody = (await listRes.json()) as { connectedApps: unknown[] }
      expect(listBody.connectedApps).toHaveLength(0)
    })

    it('revokes all of a user\'s connections on admin password reset', async () => {
      const conn = await createTestConnectedApp(ctx.db, { userId: memberId, clientName: 'Claude Code' })
      const otherConn = await createTestConnectedApp(ctx.db, { userId: viewerId, clientName: 'Viewer App' })

      expect((await postMcpInitialize(conn.accessToken)).status).toBe(200)

      const resetRes = await ctx.request(`/api/auth/users/${memberId}/password`, {
        method: 'PATCH',
        json: { password: 'resetpassword789' },
      })
      expect(resetRes.status).toBe(200)

      expect((await postMcpInitialize(conn.accessToken)).status).toBe(401)
      expect((await postMcpInitialize(otherConn.accessToken)).status).toBe(200)

      const listRes = await ctx.request(`/api/auth/users/${memberId}/connected-apps`)
      const listBody = (await listRes.json()) as { connectedApps: unknown[] }
      expect(listBody.connectedApps).toHaveLength(0)
    })

    it('keeps a user\'s connections active when only a single browser session logs out or is revoked', async () => {
      const conn = await createTestConnectedApp(ctx.db, { userId: memberId, clientName: 'Claude Code' })

      const logoutRes = await ctx.request('/api/auth/logout', {
        method: 'POST',
        cookie: ctx.cookies.member,
      })
      expect(logoutRes.status).toBe(200)

      expect((await postMcpInitialize(conn.accessToken)).status).toBe(200)

      const sessionsRes = await ctx.request(`/api/auth/users/${viewerId}/sessions`)
      const { sessions: viewerSessions } = (await sessionsRes.json()) as {
        sessions: Array<{ id: string }>
      }
      const viewerConn = await createTestConnectedApp(ctx.db, { userId: viewerId })

      const revokeSessionRes = await ctx.request(`/api/auth/sessions/${viewerSessions[0].id}`, {
        method: 'DELETE',
      })
      expect(revokeSessionRes.status).toBe(200)

      expect((await postMcpInitialize(viewerConn.accessToken)).status).toBe(200)
    })
  })
})
