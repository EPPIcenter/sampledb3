import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import {
  REQUEST_ID_HEADER,
  requestContextMiddleware,
  resolveRequestId,
} from '../request-context'
import { updateActorContext } from '../../lib/activity/context'

describe('request-context middleware', () => {
  let consoleLog: ReturnType<typeof vi.spyOn>
  const originalLogFormat = process.env.LOG_FORMAT

  beforeEach(() => {
    process.env.LOG_FORMAT = 'json'
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    if (originalLogFormat !== undefined) {
      process.env.LOG_FORMAT = originalLogFormat
    } else {
      delete process.env.LOG_FORMAT
    }
    consoleLog.mockRestore()
  })

  describe('resolveRequestId', () => {
    it('accepts valid client ids', () => {
      expect(resolveRequestId('req_client_abc123')).toBe('req_client_abc123')
    })

    it('generates when header missing', () => {
      expect(resolveRequestId(undefined)).toMatch(/^req_\d+_[a-z0-9]+$/)
    })

    it('generates when header invalid', () => {
      expect(resolveRequestId('bad id with spaces!')).toMatch(/^req_\d+_[a-z0-9]+$/)
    })
  })

  describe('requestContextMiddleware', () => {
    it('echoes generated request id on response', async () => {
      const app = new Hono()
      app.use('*', requestContextMiddleware())
      app.get('/health', (c) => c.json({ ok: true }))

      const res = await app.request('http://localhost/health')
      const requestId = res.headers.get(REQUEST_ID_HEADER)

      expect(requestId).toMatch(/^req_\d+_[a-z0-9]+$/)
      expect(consoleLog).toHaveBeenCalled()
      const payload = JSON.parse(String(consoleLog.mock.calls[0][0]))
      expect(payload.context?.requestId).toBe(requestId)
      expect(payload.context?.path).toBe('/health')
      expect(payload.context?.status).toBe(200)
    })

    it('accepts valid client request id', async () => {
      const app = new Hono()
      app.use('*', requestContextMiddleware())
      app.get('/health', (c) => c.json({ ok: true }))

      const clientId = 'req_client_trace_001'
      const res = await app.request('http://localhost/health', {
        headers: { [REQUEST_ID_HEADER]: clientId },
      })

      expect(res.headers.get(REQUEST_ID_HEADER)).toBe(clientId)
    })

    it('redacts the token segment of transfer link paths in request logs', async () => {
      const app = new Hono()
      app.use('*', requestContextMiddleware())
      app.get('/api/transfers/:id/:token', (c) => c.text('ok'))

      const secretToken = 'secret_transfer_token_256bit_example_value'
      const res = await app.request(`http://localhost/api/transfers/xfer_abc123/${secretToken}`)
      expect(res.status).toBe(200)

      expect(consoleLog).toHaveBeenCalled()
      const rawLine = String(consoleLog.mock.calls[0][0])
      expect(rawLine).not.toContain(secretToken)
      const payload = JSON.parse(rawLine)
      expect(payload.context?.path).toBe('/api/transfers/xfer_abc123/[redacted]')
    })

    it('includes userId on the request log line when signed in and omits it when anonymous', async () => {
      const app = new Hono()
      app.use('*', requestContextMiddleware())
      app.get('/signed-in', (c) => {
        c.set('user', {
          id: 17,
          email: 'user@test.com',
          name: 'Signed In User',
          role: 'member',
        })
        return c.json({ ok: true })
      })
      app.get('/anonymous', (c) => c.json({ ok: true }))

      const authedRes = await app.request('http://localhost/signed-in')
      expect(authedRes.status).toBe(200)
      const authedPayload = JSON.parse(String(consoleLog.mock.calls[0][0]))
      expect(authedPayload.context?.userId).toBe(17)

      consoleLog.mockClear()
      const anonRes = await app.request('http://localhost/anonymous')
      expect(anonRes.status).toBe(200)
      const anonPayload = JSON.parse(String(consoleLog.mock.calls[0][0]))
      expect(anonPayload.context?.userId).toBeUndefined()
    })

    it('includes serviceTokenId and acting userId on the request log line for integration requests', async () => {
      const app = new Hono()
      app.use('*', requestContextMiddleware())
      app.get('/api/integrations/v1/test', (c) => {
        c.set('serviceTokenId', 'tok_public_123')
        updateActorContext({
          actorType: 'user',
          userId: 42,
          actorName: 'Acting Viewer',
          actorRole: 'viewer',
        })
        return c.json({ ok: true })
      })

      const res = await app.request('http://localhost/api/integrations/v1/test')
      expect(res.status).toBe(200)
      const payload = JSON.parse(String(consoleLog.mock.calls[0][0]))
      expect(payload.context?.serviceTokenId).toBe('tok_public_123')
      expect(payload.context?.userId).toBe(42)
    })
  })
})
