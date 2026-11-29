import { Hono, type Context, type Next } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Database } from '../db/client'
import {
  ExpectedNotFoundError,
  PayloadTooLargeError,
  RouteError,
  UnauthorizedError,
  handleRouteError,
} from '../lib/error-handler'
import { createPublicOriginResolver, getMcpResourceUrl } from '../lib/mcp/origin'
import {
  DEFAULT_ORPHAN_CLIENT_RETENTION_MS,
  OAUTH_SCOPE,
  buildDenyRedirectUrl,
  exchangeAuthorizationCode,
  issueAuthorizationCode,
  pruneOAuthArtifacts,
  refreshConnectedAppToken,
  registerOAuthClient,
  requireApprovedOAuthUser,
  validateAuthorizationRequest,
} from '../lib/oauth/oauth-service'
import { logInfo } from '../lib/observability'
import { recordActivity } from '../lib/activity'
import { toStoredTimestamp } from '../lib/datetime'
import { isConnectedAppsEnabled } from '../lib/settings'
import { createAuthMiddleware } from '../middleware/auth'
import { rateLimit } from '../middleware/rate-limit'
import { getRequestId } from '../middleware/request-context'

export { OAUTH_SCOPE }

const DEFAULT_REGISTER_RATE_LIMIT = { maxRequests: 20, windowMs: 15 * 60 * 1000 }
const DEFAULT_TOKEN_RATE_LIMIT = { maxRequests: 30, windowMs: 60 * 1000 }
const OAUTH_MAX_BODY_BYTES = 64 * 1024

export interface CreateOAuthRoutesOptions {
  /** Override configured public origin (defaults to getPublicOrigin()). */
  publicOrigin?: string | (() => string | null)
  /** Injectable clock for deterministic expiry and pruning tests. */
  now?: () => Date
  /** Rate limit for Dynamic Client Registration. */
  registerRateLimit?: { maxRequests: number; windowMs: number }
  /** Rate limit for token exchange and refresh requests (`POST /api/oauth/token`). */
  tokenRateLimit?: { maxRequests: number; windowMs: number }
  /** How long unattached OAuth clients survive before pruning (defaults to 24 hours). */
  orphanClientRetentionMs?: number
}

function requirePublicOrigin(resolveOrigin: () => string | null): string {
  const origin = resolveOrigin()
  if (!origin) {
    throw new RouteError(503, {
      error: 'PUBLIC_ORIGIN is not configured',
      errorCode: 'SERVICE_UNAVAILABLE',
    })
  }
  return origin
}

/**
 * OAuth 2.1 discovery documents mounted at `/.well-known`.
 * Serves RFC 9728 Protected Resource Metadata (root and `/api/mcp` path-scoped)
 * and RFC 8414 Authorization Server Metadata. Answers 404 when Connected apps is off.
 */
export function createOAuthWellKnownRoutes(
  database: Database,
  options: CreateOAuthRoutesOptions = {},
) {
  const wellKnown = new Hono()
  const resolveOrigin = createPublicOriginResolver(options.publicOrigin)

  const handleProtectedResourceMetadata = async (c: Context) => {
    try {
      if (!(await isConnectedAppsEnabled(database))) {
        throw new ExpectedNotFoundError('Not found')
      }
      const origin = requirePublicOrigin(resolveOrigin)
      return c.json({
        resource: getMcpResourceUrl(origin),
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: [OAUTH_SCOPE],
      })
    } catch (error) {
      return handleRouteError(error, c)
    }
  }

  wellKnown.get('/oauth-protected-resource', handleProtectedResourceMetadata)
  wellKnown.get('/oauth-protected-resource/api/mcp', handleProtectedResourceMetadata)

  wellKnown.get('/oauth-authorization-server', async (c) => {
    try {
      if (!(await isConnectedAppsEnabled(database))) {
        throw new ExpectedNotFoundError('Not found')
      }
      const origin = requirePublicOrigin(resolveOrigin)
      return c.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/api/oauth/token`,
        registration_endpoint: `${origin}/api/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: [OAUTH_SCOPE],
      })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  return wellKnown
}

/**
 * OAuth 2.1 API endpoints mounted at `/api/oauth`:
 * - `POST /api/oauth/register` (Dynamic Client Registration, rate limited)
 * - `GET /api/oauth/authorize` (Session-authenticated approval context)
 * - `POST /api/oauth/authorize` (Session-authenticated Allow/Deny decision)
 */
export function createOAuthRoutes(
  database: Database,
  options: CreateOAuthRoutesOptions = {},
) {
  const oauth = new Hono()
  const resolveOrigin = createPublicOriginResolver(options.publicOrigin)
  const getNow = options.now ?? (() => new Date())
  const registerLimit = options.registerRateLimit ?? DEFAULT_REGISTER_RATE_LIMIT
  const tokenLimit = options.tokenRateLimit ?? DEFAULT_TOKEN_RATE_LIMIT
  const orphanRetentionMs = options.orphanClientRetentionMs ?? DEFAULT_ORPHAN_CLIENT_RETENTION_MS
  const authMiddleware = createAuthMiddleware(database)
  const oauthBodyLimit = bodyLimit({
    maxSize: OAUTH_MAX_BODY_BYTES,
    onError: () => {
      throw new PayloadTooLargeError(`OAuth request body exceeds ${OAUTH_MAX_BODY_BYTES} bytes`)
    },
  })

  // Feature gate runs before auth middleware so disabled endpoints always answer 404.
  const requireConnectedAppsEnabled = async (c: Context, next: Next) => {
    try {
      if (!(await isConnectedAppsEnabled(database))) {
        throw new ExpectedNotFoundError('Not found')
      }
      await next()
    } catch (error) {
      return handleRouteError(error, c)
    }
  }

  oauth.post(
    '/register',
    requireConnectedAppsEnabled,
    rateLimit(registerLimit.maxRequests, registerLimit.windowMs),
    oauthBodyLimit,
    async (c) => {
      try {
        const now = getNow()
        await pruneOAuthArtifacts(database, now, orphanRetentionMs)
        const body = await c.req.json()
        const client = await registerOAuthClient(database, body, now, {
          requestId: getRequestId(c),
        })
        c.header('Cache-Control', 'no-store')
        return c.json(client, 201)
      } catch (error) {
        return handleRouteError(error, c)
      }
    },
  )

  oauth.get('/authorize', requireConnectedAppsEnabled, authMiddleware, async (c) => {
    try {
      const sessionUser = c.get('user')
      if (!sessionUser) {
        throw new UnauthorizedError('User not authenticated')
      }
      const origin = requirePublicOrigin(resolveOrigin)
      const user = await requireApprovedOAuthUser(database, sessionUser.id)
      const validated = await validateAuthorizationRequest(
        database,
        {
          response_type: c.req.query('response_type'),
          client_id: c.req.query('client_id'),
          redirect_uri: c.req.query('redirect_uri'),
          code_challenge: c.req.query('code_challenge'),
          code_challenge_method: c.req.query('code_challenge_method'),
          state: c.req.query('state'),
          scope: c.req.query('scope'),
          resource: c.req.query('resource'),
        },
        origin,
      )
      c.header('Cache-Control', 'no-store')
      return c.json({
        client: validated.client,
        redirectUri: validated.redirectUri,
        scope: validated.scope,
        resource: validated.resource,
        ...(validated.state !== undefined && { state: validated.state }),
        user,
      })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  oauth.post('/authorize', requireConnectedAppsEnabled, authMiddleware, oauthBodyLimit, async (c) => {
    try {
      const sessionUser = c.get('user')
      if (!sessionUser) {
        throw new UnauthorizedError('User not authenticated')
      }
      const contentType = c.req.header('content-type') ?? ''
      if (!contentType.toLowerCase().startsWith('application/json')) {
        throw new RouteError(400, {
          error: 'invalid_request',
          error_description: 'Authorization requests must use application/json',
        })
      }
      const origin = requirePublicOrigin(resolveOrigin)
      const user = await requireApprovedOAuthUser(database, sessionUser.id)
      const parsedBody: unknown = await c.req.json()
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        throw new RouteError(400, {
          error: 'invalid_request',
          error_description: 'Authorization body must be a JSON object',
        })
      }
      const rawBody = parsedBody as Record<string, unknown>
      const decision = rawBody.decision
      if (decision !== 'allow' && decision !== 'deny') {
        throw new RouteError(400, {
          error: 'invalid_request',
          error_description: 'decision must be "allow" or "deny"',
        })
      }

      const validated = await validateAuthorizationRequest(
        database,
        {
          response_type: typeof rawBody.response_type === 'string' ? rawBody.response_type : undefined,
          client_id: typeof rawBody.client_id === 'string' ? rawBody.client_id : undefined,
          redirect_uri: typeof rawBody.redirect_uri === 'string' ? rawBody.redirect_uri : undefined,
          code_challenge: typeof rawBody.code_challenge === 'string' ? rawBody.code_challenge : undefined,
          code_challenge_method:
            typeof rawBody.code_challenge_method === 'string'
              ? rawBody.code_challenge_method
              : undefined,
          state: typeof rawBody.state === 'string' ? rawBody.state : undefined,
          scope: typeof rawBody.scope === 'string' ? rawBody.scope : undefined,
          resource: typeof rawBody.resource === 'string' ? rawBody.resource : undefined,
        },
        origin,
      )

      const requestId = getRequestId(c)
      let redirectUrl: string
      if (decision === 'allow') {
        redirectUrl = await issueAuthorizationCode(database, validated, user.id, getNow(), {
          requestId,
        })
      } else {
        await recordActivity(database, {
          action: 'connected_app.authorization_denied',
          outcome: 'denied',
          targetType: 'connected_app',
          targetId: validated.client.id,
          targetLabel: validated.client.name,
          summary: {
            clientId: validated.client.id,
            clientName: validated.client.name,
          },
          targets: [
            { entityType: 'connected_app', entityId: validated.client.id, relation: 'primary' },
            { entityType: 'user', entityId: user.id, relation: 'affected' },
          ],
          occurredAt: toStoredTimestamp(getNow()),
          ...(requestId ? { actor: { requestId } } : {}),
        })
        logInfo('OAuth authorization denied', {
          userId: user.id,
          clientId: validated.client.id,
          clientName: validated.client.name,
          decision: 'deny',
          ...(requestId ? { requestId } : {}),
        })
        redirectUrl = buildDenyRedirectUrl(validated.redirectUri, validated.state)
      }

      c.header('Cache-Control', 'no-store')
      return c.json({ redirectUrl })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  oauth.post(
    '/token',
    requireConnectedAppsEnabled,
    rateLimit(tokenLimit.maxRequests, tokenLimit.windowMs),
    oauthBodyLimit,
    async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Pragma', 'no-cache')
    try {
      const origin = requirePublicOrigin(resolveOrigin)
      const contentType = c.req.header('content-type') ?? ''
      if (!contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
        throw new RouteError(400, {
          error: 'invalid_request',
          error_description: 'Token requests must use application/x-www-form-urlencoded',
        })
      }

      const params = new URLSearchParams(await c.req.text())
      const grantType = params.get('grant_type')
      const now = getNow()

      const requestId = getRequestId(c)

      if (grantType === 'authorization_code') {
        const result = await exchangeAuthorizationCode(
          database,
          {
            code: params.get('code') ?? undefined,
            redirect_uri: params.get('redirect_uri') ?? undefined,
            client_id: params.get('client_id') ?? undefined,
            code_verifier: params.get('code_verifier') ?? undefined,
            resource: params.has('resource') ? (params.get('resource') ?? '') : undefined,
          },
          origin,
          now,
          { requestId },
        )
        return c.json(result, 200)
      }

      if (grantType === 'refresh_token') {
        const result = await refreshConnectedAppToken(
          database,
          {
            refresh_token: params.get('refresh_token') ?? undefined,
            client_id: params.get('client_id') ?? undefined,
            resource: params.has('resource') ? (params.get('resource') ?? '') : undefined,
            scope: params.has('scope') ? (params.get('scope') ?? '') : undefined,
          },
          origin,
          now,
          { requestId },
        )
        return c.json(result, 200)
      }

      throw new RouteError(400, {
        error: 'unsupported_grant_type',
        error_description: 'Only authorization_code and refresh_token grant types are supported',
      })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  return oauth
}
