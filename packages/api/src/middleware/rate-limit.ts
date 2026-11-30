import { Context, Next } from 'hono'
import { getConnInfo } from 'hono/bun'

interface RateLimitRecord {
  count: number
  resetAt: number
}

// In-memory stores for rate limiting, one per limiter so a burst on one route
// (search, export) never counts against another (login).
// In production, consider using Redis for distributed systems
const rateLimitStores = new Set<Map<string, RateLimitRecord>>()

/**
 * Clear the rate limit stores. Exported for test isolation (watch mode, repeated runs).
 */
export function clearRateLimitStoreForTesting(): void {
  for (const store of rateLimitStores) store.clear()
}

// Cleanup old entries periodically (every 5 minutes)
setInterval(() => {
  const now = Date.now()
  for (const store of rateLimitStores) {
    for (const [key, record] of store.entries()) {
      if (record.resetAt < now) {
        store.delete(key)
      }
    }
  }
}, 5 * 60 * 1000)

/**
 * Client address used as the rate limit key.
 *
 * With TRUST_PROXY on (SampleDB behind one reverse proxy such as Caddy or nginx), use the
 * last X-Forwarded-For hop: the address the proxy itself saw. Earlier hops are client
 * supplied and can be spoofed. Otherwise use the socket address and ignore forwarded headers.
 */
export function rateLimitClientKey(c: Context): string {
  if (isTrustProxyEnabled()) {
    const hops = (c.req.header('x-forwarded-for') ?? '')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean)
    const lastHop = hops[hops.length - 1]
    if (lastHop) return lastHop
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function isTrustProxyEnabled(): boolean {
  const value = process.env.TRUST_PROXY?.trim().toLowerCase()
  return value === 'true' || value === '1'
}

/**
 * Client address key for an authenticated server-to-server integration endpoint (such as
 * `POST /api/integrations/v1/auth/verify`) where the trusted caller forwards the end-user IP
 * in `X-Forwarded-For`.
 *
 * - Without `TRUST_PROXY` (direct connection from the integration client), the client's
 *   `X-Forwarded-For` carries the end-user IP as its last (only) hop.
 * - With `TRUST_PROXY` (one reverse proxy in front of SampleDB), the proxy appends the
 *   integration server's IP as the final hop, so the hop immediately before it is the
 *   end-user IP the integration server forwarded.
 * - When `X-Forwarded-For` is absent, falls back to `rateLimitClientKey(c)`.
 */
export function forwardedIntegrationClientKey(c: Context): string {
  const hops = (c.req.header('x-forwarded-for') ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)

  if (hops.length > 0) {
    if (isTrustProxyEnabled() && hops.length >= 2) {
      return hops[hops.length - 2]!
    }
    return hops[hops.length - 1]!
  }

  return rateLimitClientKey(c)
}

export interface RateLimitOptions {
  keyGenerator?: (c: Context) => string
}

/**
 * Rate limiting middleware
 * @param maxRequests Maximum number of requests allowed in the time window
 * @param windowMs Time window in milliseconds
 */
export function rateLimit(maxRequests: number, windowMs: number, options?: RateLimitOptions) {
  const rateLimitStore = new Map<string, RateLimitRecord>()
  rateLimitStores.add(rateLimitStore)
  const getKey = options?.keyGenerator ?? rateLimitClientKey

  return async (c: Context, next: Next) => {
    // Skip rate limiting in test environment to avoid flaky tests
    if (process.env.VITEST || process.env.NODE_ENV === 'test') {
      return next()
    }

    const ip = getKey(c)
    
    const now = Date.now()
    const record = rateLimitStore.get(ip)
    
    if (record && record.resetAt > now) {
      // Within the time window
      if (record.count >= maxRequests) {
        return c.json({ 
          error: 'Too many requests',
          errorCode: 'RATE_LIMIT_EXCEEDED',
          retryAfter: Math.ceil((record.resetAt - now) / 1000)
        }, 429)
      }
      record.count++
    } else {
      // New window or expired window
      rateLimitStore.set(ip, { 
        count: 1, 
        resetAt: now + windowMs 
      })
    }
    
    await next()
  }
}
