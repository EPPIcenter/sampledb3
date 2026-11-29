import type { Context, Next } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { toWireJson } from '@sampledb/contract/wire'

declare module 'hono' {
  interface ContextVariableMap {
    /** Set by `keepNullsOnWire`: send this response's nulls instead of omitting them. */
    keepNullsOnWire?: boolean
  }
}

/**
 * Send this response's bytes and headers as they are without stripping nulls.
 * Only two file-download callers use this (ADR 0005):
 * 1. JSON Container export (`src/routes/export.ts`), so every row keeps all export columns.
 * 2. Transfer link download (`src/routes/transfers.ts`), so staged files keep exact bytes and download headers.
 * Every other JSON response omits nulls.
 */
export function keepNullsOnWire(c: Context): void {
  c.set('keepNullsOnWire', true)
}

/** Apply omit-on-wire serialization to successful JSON response bodies. */
export async function omitOnWireMiddleware(c: Context, next: Next): Promise<void> {
  await next()

  const res = c.res
  if (res.status >= 400 || c.get('keepNullsOnWire')) {
    return
  }

  const contentType = res.headers.get('Content-Type') ?? ''
  if (!contentType.includes('application/json')) {
    return
  }

  try {
    const body = await res.clone().json()
    c.res = c.json(toWireJson(body), res.status as ContentfulStatusCode)
  } catch {
    // Non-JSON or empty body — leave response unchanged
  }
}
