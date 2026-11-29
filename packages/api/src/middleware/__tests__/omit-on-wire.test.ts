import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import { keepNullsOnWire, omitOnWireMiddleware } from '../omit-on-wire'

function createApp(): Hono {
  const app = new Hono()
  app.use('*', omitOnWireMiddleware)
  app.get('/omits', (c) => c.json({ rows: [{ id: 1, position: null }] }))
  app.get('/keeps', (c) => {
    keepNullsOnWire(c)
    return c.json({ rows: [{ id: 1, position: null }] })
  })
  app.get('/raw-headers', () => {
    const body = JSON.stringify({ rows: [{ id: 1, position: null }] })
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="report.json"',
        'Cache-Control': 'no-store',
        'Content-Length': String(Buffer.byteLength(body)),
      },
    })
  })
  app.get('/json-arg-headers', (c) =>
    c.json(
      { rows: [{ id: 1, position: null }] },
      200,
      {
        'Content-Disposition': 'attachment; filename="inline.json"',
        'X-Custom-Header': 'kept',
      },
    ),
  )
  app.get('/ctx-headers', (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Pragma', 'no-cache')
    return c.json({ rows: [{ id: 1, position: null }] })
  })
  app.get('/body-headers', (c) => {
    const body = JSON.stringify({ rows: [{ id: 1, position: null }] })
    return c.body(new Uint8Array(Buffer.from(body)), 200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="body.json"',
      'Content-Length': String(Buffer.byteLength(body)),
    })
  })
  return app
}

describe('omitOnWireMiddleware', () => {
  it('omits null values from a JSON response', async () => {
    const res = await createApp().request('/omits')
    expect(await res.json()).toEqual({ rows: [{ id: 1 }] })
  })

  it('sends null values when the handler calls keepNullsOnWire', async () => {
    const res = await createApp().request('/keeps')
    expect(await res.json()).toEqual({ rows: [{ id: 1, position: null }] })
  })

  it('preserves custom headers on raw Response JSON bodies and updates Content-Length', async () => {
    const res = await createApp().request('/raw-headers')
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="report.json"')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const text = await res.text()
    expect(res.headers.get('Content-Length')).toBe(String(Buffer.byteLength(text, 'utf8')))
    expect(JSON.parse(text)).toEqual({ rows: [{ id: 1 }] })
  })

  it('preserves custom headers passed to c.json, c.header, and c.body', async () => {
    const argRes = await createApp().request('/json-arg-headers')
    expect(argRes.headers.get('Content-Disposition')).toBe('attachment; filename="inline.json"')
    expect(argRes.headers.get('X-Custom-Header')).toBe('kept')
    expect(await argRes.json()).toEqual({ rows: [{ id: 1 }] })

    const ctxRes = await createApp().request('/ctx-headers')
    expect(ctxRes.headers.get('Cache-Control')).toBe('no-store')
    expect(ctxRes.headers.get('Pragma')).toBe('no-cache')
    expect(await ctxRes.json()).toEqual({ rows: [{ id: 1 }] })

    const bodyRes = await createApp().request('/body-headers')
    expect(bodyRes.headers.get('Content-Disposition')).toBe('attachment; filename="body.json"')
    const bodyText = await bodyRes.text()
    expect(bodyRes.headers.get('Content-Length')).toBe(String(Buffer.byteLength(bodyText, 'utf8')))
    expect(JSON.parse(bodyText)).toEqual({ rows: [{ id: 1 }] })
  })
})
