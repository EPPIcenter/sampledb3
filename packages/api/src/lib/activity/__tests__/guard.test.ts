import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../../__tests__/helpers/authenticated-route-test'
import { setupMcpTest } from '../../../__tests__/helpers/mcp-test-client'
import { withRolledBackTransaction, withWriteTransaction } from '../../../db/write-transaction'
import { handleRouteError } from '../../error-handler'
import { defineMcpTool, jsonToolResult } from '../../mcp/types'
import { exemptCurrentRequestFromActivityGuard } from '../context'
import {
  ACTIVITY_GUARD_EXCEPTIONS,
  MCP_WRITE_TOOL_EXCEPTIONS,
  UnrecordedActivityError,
  activityGuardMiddleware,
} from '../guard'
import { recordActivity } from '../recorder'

describe('activity test-mode guard (HTTP)', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: { email: 'member@test.com', name: 'Lab Member', role: 'member' },
    })
  })

  afterEach(() => {
    ctx.cleanup()
  })

  it('fails a brand-new write route that records no Activity event', async () => {
    const app = ctx.createRequestApp((hono) => {
      hono.post('/api/test-untracked', (c) => c.json({ ok: true }, 201))
      hono.put('/api/test-untracked/:id', (c) => c.json({ ok: true }, 200))
      hono.patch('/api/test-untracked/:id', (c) => c.json({ ok: true }, 200))
      hono.delete('/api/test-untracked/:id', (c) => c.json({ ok: true }, 200))
    })

    for (const [method, path] of [
      ['POST', '/api/test-untracked'],
      ['PUT', '/api/test-untracked/1'],
      ['PATCH', '/api/test-untracked/1'],
      ['DELETE', '/api/test-untracked/1'],
    ] as const) {
      await expect(
        app.request(`http://localhost${path}`, {
          method,
          headers: { Cookie: ctx.cookie },
        }),
      ).rejects.toThrow(UnrecordedActivityError)
    }
  })

  it('passes a write route that calls recordActivity', async () => {
    const app = ctx.createRequestApp((hono, { db }) => {
      hono.post('/api/test-tracked', async (c) => {
        await recordActivity(db, {
          action: 'study.created',
          targetType: 'study',
          targetId: 1,
          targetLabel: 'TST',
          summary: { shortCode: 'TST' },
        })
        return c.json({ ok: true }, 201)
      })
    })

    const res = await app.request('http://localhost/api/test-tracked', {
      method: 'POST',
      headers: { Cookie: ctx.cookie },
    })
    expect(res.status).toBe(201)
  })

  it('does not count recordActivity inside withRolledBackTransaction or a rolled-back withWriteTransaction as recorded (S8)', async () => {
    const app = ctx.createRequestApp((hono, { db }) => {
      hono.post('/api/test-rolled-back-precheck', async (c) => {
        await withRolledBackTransaction(db, async (tx) => {
          await recordActivity(tx, {
            action: 'study.created',
            targetType: 'study',
            targetId: 1,
            targetLabel: 'PRE',
            summary: { shortCode: 'PRE' },
          })
        })
        return c.json({ ok: true }, 200)
      })

      hono.post('/api/test-caught-tx-rollback', async (c) => {
        try {
          await withWriteTransaction(db, async (tx) => {
            await recordActivity(tx, {
              action: 'study.created',
              targetType: 'study',
              targetId: 2,
              targetLabel: 'RB',
              summary: { shortCode: 'RB' },
            })
            throw new Error('force rollback')
          })
        } catch {
          // Route swallows error and returns 200 without recording a committed event.
        }
        return c.json({ ok: true }, 200)
      })
    })

    await expect(
      app.request('http://localhost/api/test-rolled-back-precheck', {
        method: 'POST',
        headers: { Cookie: ctx.cookie },
      }),
    ).rejects.toThrow(UnrecordedActivityError)

    await expect(
      app.request('http://localhost/api/test-caught-tx-rollback', {
        method: 'POST',
        headers: { Cookie: ctx.cookie },
      }),
    ).rejects.toThrow(UnrecordedActivityError)
  })

  it('ignores GET routes and non-2xx write responses', async () => {
    const app = ctx.createRequestApp((hono) => {
      hono.get('/api/test-read', (c) => c.json({ ok: true }, 200))
      hono.post('/api/test-bad-request', (c) => c.json({ error: 'bad' }, 400))
      hono.delete('/api/test-not-found/:id', (c) => c.json({ error: 'missing' }, 404))
    })

    const getRes = await app.request('http://localhost/api/test-read', {
      headers: { Cookie: ctx.cookie },
    })
    expect(getRes.status).toBe(200)

    const badRes = await app.request('http://localhost/api/test-bad-request', {
      method: 'POST',
      headers: { Cookie: ctx.cookie },
    })
    expect(badRes.status).toBe(400)

    const notFoundRes = await app.request('http://localhost/api/test-not-found/99', {
      method: 'DELETE',
      headers: { Cookie: ctx.cookie },
    })
    expect(notFoundRes.status).toBe(404)
  })

  it('passes routes on the named exception list without recording', async () => {
    const app = ctx.createRequestApp((hono) => {
      hono.post('/api/error-logs', (c) => c.json({ ok: true }, 201))
      hono.post('/api/imports/bulk-combined/validate', (c) => c.json({ valid: true }, 200))
      hono.post('/api/settings/export-configurations/personal', (c) => c.json({ ok: true }, 200))
      hono.put('/api/transfers/:id/:token', (c) => c.json({ ok: true }, 200))
      hono.post('/api/mcp', (c) => c.json({ ok: true }, 200))
    })

    for (const [method, path] of [
      ['POST', '/api/error-logs'],
      ['POST', '/api/imports/bulk-combined/validate'],
      ['POST', '/api/settings/export-configurations/personal'],
      ['PUT', '/api/transfers/xfer_1/tok_1'],
      ['POST', '/api/mcp'],
    ] as const) {
      const res = await app.request(`http://localhost${path}`, {
        method,
        headers: { Cookie: ctx.cookie },
      })
      expect(res.status).toBeGreaterThanOrEqual(200)
      expect(res.status).toBeLessThan(300)
    }
  })


  it('allows dynamic per-request exemption for mixed-scope routes (personal preferences)', async () => {
    const app = ctx.createRequestApp((hono) => {
      hono.put('/api/test-mixed-preference', (c) => {
        exemptCurrentRequestFromActivityGuard('Personal preference write')
        return c.json({ ok: true }, 200)
      })
    })

    const res = await app.request('http://localhost/api/test-mixed-preference', {
      method: 'PUT',
      headers: { Cookie: ctx.cookie },
    })
    expect(res.status).toBe(200)
  })

  it('is a no-op outside NODE_ENV=test', async () => {
    const originalEnv = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'production'
      const app = new Hono()
      app.use('*', activityGuardMiddleware())
      app.onError((err, c) => handleRouteError(err, c))
      app.post('/api/test-prod-untracked', (c) => c.json({ ok: true }, 201))

      const res = await app.request('http://localhost/api/test-prod-untracked', { method: 'POST' })
      expect(res.status).toBe(201)
    } finally {
      process.env.NODE_ENV = originalEnv
    }
  })

  it('has a unique, non-empty reason on every named HTTP and MCP exception', () => {
    const exceptionKeys = new Set<string>()
    for (const entry of ACTIVITY_GUARD_EXCEPTIONS) {
      expect(entry.reason.trim().length).toBeGreaterThan(0)
      const key = `${entry.method} ${entry.path}`
      expect(exceptionKeys.has(key)).toBe(false)
      exceptionKeys.add(key)
    }

    const mcpExceptionNames = new Set<string>()
    for (const entry of MCP_WRITE_TOOL_EXCEPTIONS) {
      expect(entry.reason.trim().length).toBeGreaterThan(0)
      expect(mcpExceptionNames.has(entry.tool)).toBe(false)
      mcpExceptionNames.add(entry.tool)
    }
  })
})

describe('activity test-mode guard (MCP write tools)', () => {
  it('fails an untracked write tool, passes a tracked write tool, and ignores read/error/exception tools', async () => {
    const untrackedWriteTool = defineMcpTool({
      name: 'test_untracked_write',
      description: 'Test write tool that forgets to record activity',
      access: 'write',
      handler: () => jsonToolResult({ done: true }),
    })

    const trackedWriteTool = defineMcpTool({
      name: 'test_tracked_write',
      description: 'Test write tool that records activity',
      access: 'write',
      inputSchema: z.object({ shortCode: z.string() }),
      handler: async (args, ctx) => {
        await recordActivity(ctx.db, {
          action: 'study.created',
          targetType: 'study',
          targetId: 1,
          targetLabel: args.shortCode,
          summary: { shortCode: args.shortCode },
        })
        return jsonToolResult({ done: true })
      },
    })

    const rejectedWriteTool = defineMcpTool({
      name: 'test_rejected_write',
      description: 'Test write tool that returns an error',
      access: 'write',
      handler: () => ({
        isError: true,
        content: [{ type: 'text', text: 'Rejected' }],
      }),
    })

    const readTool = defineMcpTool({
      name: 'test_read_only',
      description: 'Test read tool',
      access: 'read',
      handler: () => jsonToolResult({ ok: true }),
    })

    const mcp = await setupMcpTest({
      user: { email: 'mcp-guard@test.com', name: 'MCP Guard', role: 'member' },
      mcpOptions: {
        extraTools: [untrackedWriteTool, trackedWriteTool, rejectedWriteTool, readTool],
      },
    })

    try {
      await expect(
        mcp.client.callTool({ name: 'test_untracked_write', arguments: {} }),
      ).rejects.toThrow(UnrecordedActivityError)

      const trackedRes = await mcp.client.callTool({
        name: 'test_tracked_write',
        arguments: { shortCode: 'MCP-1' },
      })
      expect(trackedRes.isError).toBeFalsy()

      const rejectedRes = await mcp.client.callTool({
        name: 'test_rejected_write',
        arguments: {},
      })
      expect(rejectedRes.isError).toBe(true)

      const readRes = await mcp.client.callTool({
        name: 'test_read_only',
        arguments: {},
      })
      expect(readRes.isError).toBeFalsy()
    } finally {
      await mcp.cleanup()
    }
  })
})
