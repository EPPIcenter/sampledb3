import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { authenticatedRequest } from '../../__tests__/helpers/test-client'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import { createTestContainerTypeUnit, createTestUnit } from '../../__tests__/helpers/factories'
import { createSettingsRoutes } from '../settings'

describe('Settings API', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: {
        email: 'admin@test.com',
        name: 'Admin',
        password: 'password123',
        role: 'admin',
      },
      additionalUsers: [
        { key: 'member', email: 'member@test.com', password: 'password123', role: 'member' },
        { key: 'viewer', email: 'viewer@test.com', password: 'password123', role: 'viewer' },
      ],
      mount: (app, { db }) => {
        app.route('/api/settings', createSettingsRoutes(db))
      },
    })
  })

  afterEach(() => {
    ctx.cleanup()
  })

  describe('GET /api/settings', () => {
    it('returns 200 with omit-on-wire settings (null keys omitted)', async () => {
      const res = await ctx.request('/api/settings', {
        method: 'GET',
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as Record<string, unknown>
      expect(data).toHaveProperty('password_requirements')
      expect(data).toHaveProperty('session_settings')
      expect(data).not.toHaveProperty('container_defaults')
      expect(JSON.stringify(data)).not.toMatch(/:\s*null/)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/settings', { method: 'GET' })
      expect(res.status).toBe(401)
    })
  })

  describe('GET /api/settings/container-types/:containerType/units', () => {
    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/settings/container-types/paper/units', {
        method: 'GET',
      })
      expect(res.status).toBe(401)
    })

    it("returns the container type's units to a viewer", async () => {
      const microliter = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      await createTestContainerTypeUnit(ctx.db, { containerType: 'cryovial_tube', unitId: microliter.id })

      const res = await ctx.request('/api/settings/container-types/cryovial_tube/units', {
        method: 'GET',
        cookie: ctx.cookies.viewer,
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        units: [{ id: microliter.id, symbol: 'uL', name: 'microliter', category: 'volume' }],
      })
    })

    it('returns 400 with VALIDATION_ERROR for an invalid container type', async () => {
      const res = await ctx.request('/api/settings/container-types/not_a_type/units', {
        method: 'GET',
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: 'Invalid container type',
        errorCode: 'VALIDATION_ERROR',
      })
    })
  })

  describe('GET /api/settings/units/container-types/:containerType', () => {
    it('returns 400 with VALIDATION_ERROR for an invalid container type', async () => {
      const res = await ctx.request('/api/settings/units/container-types/not_a_type', {
        method: 'GET',
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: 'Invalid container type',
        errorCode: 'VALIDATION_ERROR',
      })
    })
  })

  describe('PUT /api/settings/:key', () => {
    for (const userId of ['abc', -1, 1.5]) {
      it(`rejects userId ${JSON.stringify(userId)} with 400`, async () => {
        const res = await ctx.request('/api/settings/session_settings', {
          method: 'PUT',
          json: { userId, timeoutMinutes: 60 },
        })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toMatch(/userId must be a positive integer or null/)
      })
    }
  })

  describe('connected_apps setting', () => {
    it('defaults to off in GET /api/settings and GET /api/settings/connected_apps', async () => {
      const allRes = await ctx.request('/api/settings', { method: 'GET' })
      expect(allRes.status).toBe(200)
      const allData = (await allRes.json()) as {
        connected_apps?: { enabled: boolean; mcpUrl?: string }
      }
      expect(allData.connected_apps).toEqual({
        enabled: false,
        mcpUrl: 'http://localhost:3000/api/mcp',
      })

      const singleRes = await ctx.request('/api/settings/connected_apps', { method: 'GET' })
      expect(singleRes.status).toBe(200)
      expect(await singleRes.json()).toEqual({
        key: 'connected_apps',
        value: { enabled: false, mcpUrl: 'http://localhost:3000/api/mcp' },
      })
    })

    it('returns mcpUrl built from configured PUBLIC_ORIGIN on GET /api/settings and GET /api/settings/connected_apps', async () => {
      const originalPublicOrigin = process.env.PUBLIC_ORIGIN
      process.env.PUBLIC_ORIGIN = 'https://sampledb.eppicenter.org/'
      try {
        const allRes = await ctx.request('/api/settings', { method: 'GET' })
        expect(allRes.status).toBe(200)
        const allData = (await allRes.json()) as {
          connected_apps?: { enabled: boolean; mcpUrl?: string }
        }
        expect(allData.connected_apps).toEqual({
          enabled: false,
          mcpUrl: 'https://sampledb.eppicenter.org/api/mcp',
        })

        const singleRes = await ctx.request('/api/settings/connected_apps', { method: 'GET' })
        expect(singleRes.status).toBe(200)
        expect(await singleRes.json()).toEqual({
          key: 'connected_apps',
          value: {
            enabled: false,
            mcpUrl: 'https://sampledb.eppicenter.org/api/mcp',
          },
        })
      } finally {
        if (originalPublicOrigin !== undefined) {
          process.env.PUBLIC_ORIGIN = originalPublicOrigin
        } else {
          delete process.env.PUBLIC_ORIGIN
        }
      }
    })

    it('rejects non-effective scope on GET /api/settings/connected_apps with VALIDATION_ERROR', async () => {
      const res = await ctx.request('/api/settings/connected_apps?scope=shared', { method: 'GET' })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: 'scope is only supported for export_configurations and scanner_configurations',
        errorCode: 'VALIDATION_ERROR',
      })
    })

    it('allows an admin to enable and disable connected_apps', async () => {
      const enableRes = await ctx.request('/api/settings/connected_apps', {
        method: 'PUT',
        json: { enabled: true },
      })
      expect(enableRes.status).toBe(200)
      expect(await enableRes.json()).toEqual({
        key: 'connected_apps',
        value: { enabled: true, mcpUrl: 'http://localhost:3000/api/mcp' },
      })

      const afterEnable = await ctx.request('/api/settings/connected_apps', { method: 'GET' })
      expect(await afterEnable.json()).toEqual({
        key: 'connected_apps',
        value: { enabled: true, mcpUrl: 'http://localhost:3000/api/mcp' },
      })

      const disableRes = await ctx.request('/api/settings/connected_apps', {
        method: 'PUT',
        json: { enabled: false },
      })
      expect(disableRes.status).toBe(200)
      expect(await disableRes.json()).toEqual({
        key: 'connected_apps',
        value: { enabled: false, mcpUrl: 'http://localhost:3000/api/mcp' },
      })
    })

    it('rejects non-admin updates (member and viewer) with 403', async () => {
      const memberRes = await ctx.request('/api/settings/connected_apps', {
        method: 'PUT',
        cookie: ctx.cookies.member,
        json: { enabled: true },
      })
      expect(memberRes.status).toBe(403)

      const viewerRes = await ctx.request('/api/settings/connected_apps', {
        method: 'PUT',
        cookie: ctx.cookies.viewer,
        json: { enabled: true },
      })
      expect(viewerRes.status).toBe(403)
    })

    it('rejects invalid connected_apps payload with 400', async () => {
      const res = await ctx.request('/api/settings/connected_apps', {
        method: 'PUT',
        json: { enabled: 'yes' },
      })
      expect(res.status).toBe(400)
    })

    it('refuses enabling connected_apps in production until PUBLIC_ORIGIN is validly configured', async () => {
      const originalNodeEnv = process.env.NODE_ENV
      const originalPublicOrigin = process.env.PUBLIC_ORIGIN
      process.env.NODE_ENV = 'production'
      delete process.env.PUBLIC_ORIGIN

      try {
        // Missing PUBLIC_ORIGIN -> 400
        const missingRes = await ctx.request('/api/settings/connected_apps', {
          method: 'PUT',
          json: { enabled: true },
        })
        expect(missingRes.status).toBe(400)
        expect(((await missingRes.json()) as { error: string }).error).toMatch(/PUBLIC_ORIGIN/i)

        // Invalid PUBLIC_ORIGIN (path component not allowed) -> 400
        process.env.PUBLIC_ORIGIN = 'https://sampledb.example.com/subpath'
        const invalidRes = await ctx.request('/api/settings/connected_apps', {
          method: 'PUT',
          json: { enabled: true },
        })
        expect(invalidRes.status).toBe(400)

        // Disabling is always allowed even when PUBLIC_ORIGIN is unset
        delete process.env.PUBLIC_ORIGIN
        const disableRes = await ctx.request('/api/settings/connected_apps', {
          method: 'PUT',
          json: { enabled: false },
        })
        expect(disableRes.status).toBe(200)

        // Valid PUBLIC_ORIGIN -> 200
        process.env.PUBLIC_ORIGIN = 'https://sampledb.example.com/'
        const validRes = await ctx.request('/api/settings/connected_apps', {
          method: 'PUT',
          json: { enabled: true },
        })
        expect(validRes.status).toBe(200)
        expect(await validRes.json()).toEqual({
          key: 'connected_apps',
          value: { enabled: true, mcpUrl: 'https://sampledb.example.com/api/mcp' },
        })
      } finally {
        process.env.NODE_ENV = originalNodeEnv
        if (originalPublicOrigin !== undefined) {
          process.env.PUBLIC_ORIGIN = originalPublicOrigin
        } else {
          delete process.env.PUBLIC_ORIGIN
        }
      }
    })
  })
})
