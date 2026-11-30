import { Hono, type Context, type Next } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { eq } from 'drizzle-orm'
import {
  authVerifyRequestSchema,
  containersResolveRequestSchema,
  provenanceLookupRequestSchema,
  type IntegrationErrorReason,
  type IntegrationUser,
} from '@sampledb/contract/integrations'
import type { Database } from '../db/client'
import { users } from '../db/schema'
import { updateActorContext } from '../lib/activity'
import { checkLoginCredentials, toActorRole } from '../lib/auth/auth-service'
import { parseStoredTimestamp, toStoredTimestamp } from '../lib/datetime'
import {
  PayloadTooLargeError,
  RouteError,
  ValidationError,
  handleRouteError,
} from '../lib/error-handler'
import {
  INTEGRATION_READ_SCOPE,
  authenticateServiceToken,
  touchServiceTokenLastUsed,
} from '../lib/integrations/api-tokens'
import { resolveIntegrationContainers } from '../lib/integrations/containers-resolve'
import { lookupIntegrationProvenance } from '../lib/integrations/provenance-lookup'
import { extractBearerToken } from '../lib/mcp/auth'
import { forwardedIntegrationClientKey, rateLimit } from '../middleware/rate-limit'

const INTEGRATION_MAX_BODY_BYTES = 2 * 1024 * 1024 // 2 MiB (covers 1,536 resolve rows)
const AUTH_VERIFY_RATE_LIMIT = { maxRequests: 10, windowMs: 60 * 1000 }
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/

export interface CreateIntegrationsV1RoutesOptions {
  /** Injectable clock for deterministic expiry, last-used throttling, and failed-login tests. */
  now?: () => Date
  /** Override rate limit on POST /auth/verify (defaults to 10 requests/minute, matching /api/auth/login). */
  authVerifyRateLimit?: { maxRequests: number; windowMs: number }
}

function integrationError(
  status: number,
  errorCode: string,
  error: string,
  reason: IntegrationErrorReason,
  extra?: Record<string, unknown>,
  options?: { persistToErrorLogs?: boolean },
): RouteError {
  return new RouteError(
    status,
    {
      error,
      errorCode,
      reason,
      ...extra,
    },
    undefined,
    options,
  )
}

function normalizeWireTimestamp(raw: string | null): string | undefined {
  if (raw === null || raw.trim() === '') return undefined
  const parsed = parseStoredTimestamp(raw)
  return parsed ? toStoredTimestamp(parsed) : undefined
}

function toIntegrationUser(row: typeof users.$inferSelect): IntegrationUser {
  const role = toActorRole(row.role)
  const deleted = row.deletedAt !== null && row.deletedAt.trim() !== ''
  const approved = row.approvedAt !== null && row.approvedAt.trim() !== ''
  const active = !deleted && approved
  const status = deleted ? 'deleted' : approved ? 'active' : 'pending_approval'
  const approvedAt = normalizeWireTimestamp(row.approvedAt)
  const deletedAt = normalizeWireTimestamp(row.deletedAt)

  return {
    id: row.id,
    email: row.email,
    ...(row.username ? { username: row.username } : {}),
    name: row.name,
    role,
    status,
    active,
    ...(approvedAt !== undefined ? { approvedAt } : {}),
    ...(deletedAt !== undefined ? { deletedAt } : {}),
  }
}

function parsePositiveIntString(raw: string | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!POSITIVE_INT_PATTERN.test(trimmed)) return null
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null
  return parsed
}

export function createIntegrationsV1Routes(
  database: Database,
  options: CreateIntegrationsV1RoutesOptions = {},
) {
  const integrations = new Hono()
  const getNow = options.now ?? (() => new Date())
  const authLimit = options.authVerifyRateLimit ?? AUTH_VERIFY_RATE_LIMIT

  integrations.onError((error, c) => handleRouteError(error, c))

  integrations.use(
    '*',
    bodyLimit({
      maxSize: INTEGRATION_MAX_BODY_BYTES,
      onError: () => {
        throw new PayloadTooLargeError(
          `Integration request body exceeds ${INTEGRATION_MAX_BODY_BYTES} bytes`,
        )
      },
    }),
  )

  // Service-token bearer authentication for the entire /api/integrations/v1 group.
  // Ignores browser session cookies and rejects Connected app OAuth tokens.
  integrations.use('*', async (c: Context, next: Next) => {
    const rawToken = extractBearerToken(c.req.header('authorization'))
    if (!rawToken) {
      c.header('WWW-Authenticate', 'Bearer')
      throw integrationError(
        401,
        'UNAUTHORIZED',
        'Missing or malformed Authorization bearer token',
        'missing_api_token',
        undefined,
        { persistToErrorLogs: false },
      )
    }

    const now = getNow()
    const auth = await authenticateServiceToken(database, rawToken, {
      requiredScope: INTEGRATION_READ_SCOPE,
      now,
    })

    if (!auth.ok) {
      if (auth.reason === 'token_scope') {
        throw integrationError(
          403,
          'FORBIDDEN',
          'Service token does not grant read integration access',
          'token_scope',
          undefined,
          { persistToErrorLogs: false },
        )
      }
      c.header('WWW-Authenticate', 'Bearer')
      throw integrationError(
        401,
        'UNAUTHORIZED',
        'Invalid, revoked, or expired service token',
        'invalid_api_token',
        undefined,
        { persistToErrorLogs: false },
      )
    }

    c.set('serviceTokenId', auth.token.id)
    await touchServiceTokenLastUsed(database, auth.token.id, auth.token.lastUsedAt, now)
    await next()
  })

  // Acting-user verification for data-reading endpoints: requires an active, approved
  // SampleDB user (viewers, members, and admins are all allowed since v1 is read-only).
  const requireActiveActingUser = async (c: Context, next: Next) => {
    const header = c.req.header('x-acting-user')
    if (header === undefined || header.trim() === '') {
      throw integrationError(
        400,
        'VALIDATION_ERROR',
        'Missing X-Acting-User header',
        'missing_acting_user',
        undefined,
        { persistToErrorLogs: false },
      )
    }

    const actingUserId = parsePositiveIntString(header)
    if (actingUserId === null) {
      throw integrationError(
        400,
        'VALIDATION_ERROR',
        'X-Acting-User must be a positive integer user id',
        'invalid_acting_user',
        undefined,
        { persistToErrorLogs: false },
      )
    }

    const userRow = await database
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        approvedAt: users.approvedAt,
        deletedAt: users.deletedAt,
      })
      .from(users)
      .where(eq(users.id, actingUserId))
      .get()

    if (!userRow || userRow.deletedAt !== null || userRow.approvedAt === null) {
      throw integrationError(
        403,
        'FORBIDDEN',
        `Acting user ${actingUserId} is not active and approved`,
        'acting_user_inactive',
        { actingUserId },
        { persistToErrorLogs: false },
      )
    }

    updateActorContext({
      actorType: 'user',
      userId: userRow.id,
      actorName: userRow.name,
      actorRole: toActorRole(userRow.role),
    })

    await next()
  }

  // 1. POST /auth/verify — verify credentials without creating a SampleDB session.
  integrations.post(
    '/auth/verify',
    rateLimit(authLimit.maxRequests, authLimit.windowMs, {
      keyGenerator: forwardedIntegrationClientKey,
    }),
    async (c) => {
      const body = await c.req.json()
      const { emailOrUsername, password } = authVerifyRequestSchema.parse(body)
      const result = await checkLoginCredentials(database, emailOrUsername, password, {
        now: getNow(),
      })

      if (!result.ok) {
        throw integrationError(
          401,
          'UNAUTHORIZED',
          result.message,
          result.reason,
          undefined,
          { persistToErrorLogs: false },
        )
      }

      return c.json({ user: toIntegrationUser(result.user) })
    },
  )

  // 2. GET /users/:id — inspect a user's role and active/pending/deleted status.
  integrations.get('/users/:id', async (c) => {
    const id = parsePositiveIntString(c.req.param('id'))
    if (id === null) {
      throw new ValidationError('Invalid user id: expected a positive integer')
    }

    const userRow = await database.select().from(users).where(eq(users.id, id)).get()
    if (!userRow) {
      throw integrationError(
        404,
        'NOT_FOUND',
        `User with id ${id} not found`,
        'user_not_found',
        undefined,
        { persistToErrorLogs: false },
      )
    }

    return c.json({ user: toIntegrationUser(userRow) })
  })

  // 3. POST /containers/resolve — batch-resolve plate-map identifiers to Containers.
  integrations.post('/containers/resolve', requireActiveActingUser, async (c) => {
    const body = await c.req.json()
    const request = containersResolveRequestSchema.parse(body)
    const response = await resolveIntegrationContainers(database, request)
    return c.json(response)
  })

  // 4. POST /provenance/lookup — batch-lookup Studies, Subjects, Specimens, and Containers.
  integrations.post('/provenance/lookup', requireActiveActingUser, async (c) => {
    const body = await c.req.json()
    const request = provenanceLookupRequestSchema.parse(body)
    const response = await lookupIntegrationProvenance(database, request)
    return c.json(response)
  })

  // JSON 404 catch-all so unmatched integration paths never fall through to HTML/text.
  integrations.all('*', () => {
    throw integrationError(
      404,
      'NOT_FOUND',
      'Integration endpoint not found',
      'route_not_found',
      undefined,
      { persistToErrorLogs: false },
    )
  })

  return integrations
}
