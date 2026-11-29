import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, eq, isNull, lt, lte, notExists, or } from 'drizzle-orm'
import type { Database } from '../../db/client'
import {
  connectedAppRotatedRefreshTokens,
  connectedApps,
  oauthAuthorizationCodes,
  oauthClients,
  transfers,
  users,
} from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { toStoredTimestamp } from '../datetime'
import { RouteError } from '../error-handler'
import { recordActivity } from '../activity'
import { hashConnectedAppToken, resolveMcpEffectiveRole } from '../mcp/auth'
import { getMcpResourceUrl } from '../mcp/origin'
import { logInfo, logWarn } from '../observability'

export const OAUTH_SCOPE = 'mcp'
export const AUTHORIZATION_CODE_TTL_SECONDS = 300 // 5 minutes
export const ACCESS_TOKEN_TTL_SECONDS = 3600 // 1 hour
export const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60 // 90 days
export const DEFAULT_ORPHAN_CLIENT_RETENTION_MS = 24 * 60 * 60 * 1000 // 24 hours
export const DEFAULT_CLIENT_NAME = 'MCP Client'
const MAX_REDIRECT_URIS = 10
const MAX_CLIENT_NAME_LENGTH = 200
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const ALLOWED_GRANT_TYPES = new Set(['authorization_code', 'refresh_token'])
const ALLOWED_RESPONSE_TYPES = new Set(['code'])
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/
// WHATWG URL strips default port `:80` on http:, so detect an explicit port on the raw URI.
const EXPLICIT_HTTP_PORT_RE = /^http:\/\/(?:\[[^\]]+\]|[^/:?#]+):(\d+)(?:[/?#]|$)/i

/**
 * RFC 8252 §7.3 loopback redirect URI check.
 * Only `http://127.0.0.1[:port]/...`, `http://[::1][:port]/...`, and `http://localhost[:port]/...`
 * with no fragment and no userinfo are allowed.
 */
export function isLoopbackRedirectUri(raw: string): boolean {
  if (typeof raw !== 'string' || raw.trim() !== raw || raw.length === 0) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    if (parsed.hash !== '') return false
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Match a requested `redirect_uri` against a client's registered loopback `redirect_uris`.
 * Exact string match when the registered URI specifies a port; per RFC 8252 §7.3, if a
 * registered loopback URI omits the port, any port on the same scheme/host/path/query matches.
 */
export function matchesRegisteredRedirectUri(
  requestedUri: string,
  registeredUris: readonly string[],
): boolean {
  if (!isLoopbackRedirectUri(requestedUri)) return false
  const requested = new URL(requestedUri)

  for (const regUri of registeredUris) {
    if (regUri === requestedUri) return true
    if (!isLoopbackRedirectUri(regUri)) continue
    const registered = new URL(regUri)
    if (
      !EXPLICIT_HTTP_PORT_RE.test(regUri) &&
      registered.protocol === requested.protocol &&
      registered.hostname.toLowerCase() === requested.hostname.toLowerCase() &&
      registered.pathname === requested.pathname &&
      registered.search === requested.search
    ) {
      return true
    }
  }
  return false
}

export interface RegisterClientResult {
  client_id: string
  client_id_issued_at: number
  client_name: string
  redirect_uris: string[]
  grant_types: string[]
  response_types: string[]
  token_endpoint_auth_method: 'none'
}

/**
 * Validate and persist an RFC 7591 Dynamic Client Registration request.
 * Only public clients (`token_endpoint_auth_method: 'none'`) with loopback redirect URIs are accepted.
 */
export async function registerOAuthClient(
  database: Database,
  body: unknown,
  now: Date = new Date(),
  options?: { requestId?: string },
): Promise<RegisterClientResult> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RouteError(400, {
      error: 'invalid_client_metadata',
      error_description: 'Registration body must be a JSON object',
    })
  }

  const record = body as Record<string, unknown>

  // Validate redirect_uris (required, non-empty, loopback only)
  if (
    !Array.isArray(record.redirect_uris) ||
    record.redirect_uris.length === 0 ||
    record.redirect_uris.length > MAX_REDIRECT_URIS
  ) {
    throw new RouteError(400, {
      error: 'invalid_redirect_uri',
      error_description: 'redirect_uris must be a non-empty list of loopback http URIs',
    })
  }

  const redirectUris: string[] = []
  for (const item of record.redirect_uris) {
    if (typeof item !== 'string' || !isLoopbackRedirectUri(item)) {
      throw new RouteError(400, {
        error: 'invalid_redirect_uri',
        error_description: 'Only http loopback redirect URIs (127.0.0.1, localhost, [::1]) without fragments are allowed',
      })
    }
    if (!redirectUris.includes(item)) {
      redirectUris.push(item)
    }
  }

  // Validate token_endpoint_auth_method (public clients only)
  const authMethod = record.token_endpoint_auth_method
  if (authMethod !== undefined && authMethod !== 'none') {
    throw new RouteError(400, {
      error: 'invalid_client_metadata',
      error_description: 'Only public clients (token_endpoint_auth_method: "none") are supported',
    })
  }

  // Validate grant_types. Every registered public client is issued and permitted both
  // authorization_code and refresh_token grants, so per RFC 7591 §3.2.1 we always return both.
  const grantTypes = ['authorization_code', 'refresh_token']
  if (record.grant_types !== undefined) {
    if (!Array.isArray(record.grant_types) || record.grant_types.length === 0) {
      throw new RouteError(400, {
        error: 'invalid_client_metadata',
        error_description: 'grant_types must be a non-empty array',
      })
    }
    const parsedGrants: string[] = []
    for (const g of record.grant_types) {
      if (typeof g !== 'string' || !ALLOWED_GRANT_TYPES.has(g)) {
        throw new RouteError(400, {
          error: 'invalid_client_metadata',
          error_description: `Unsupported grant_type: ${String(g)}`,
        })
      }
      if (!parsedGrants.includes(g)) parsedGrants.push(g)
    }
    if (!parsedGrants.includes('authorization_code')) {
      throw new RouteError(400, {
        error: 'invalid_client_metadata',
        error_description: 'grant_types must include authorization_code',
      })
    }
  }

  // Validate response_types
  let responseTypes = ['code']
  if (record.response_types !== undefined) {
    if (!Array.isArray(record.response_types) || record.response_types.length === 0) {
      throw new RouteError(400, {
        error: 'invalid_client_metadata',
        error_description: 'response_types must be a non-empty array',
      })
    }
    const parsedResponses: string[] = []
    for (const r of record.response_types) {
      if (typeof r !== 'string' || !ALLOWED_RESPONSE_TYPES.has(r)) {
        throw new RouteError(400, {
          error: 'invalid_client_metadata',
          error_description: `Unsupported response_type: ${String(r)}`,
        })
      }
      if (!parsedResponses.includes(r)) parsedResponses.push(r)
    }
    responseTypes = parsedResponses
  }

  // Validate client_name
  let clientName = DEFAULT_CLIENT_NAME
  if (record.client_name !== undefined) {
    if (typeof record.client_name !== 'string') {
      throw new RouteError(400, {
        error: 'invalid_client_metadata',
        error_description: 'client_name must be a string',
      })
    }
    const trimmed = record.client_name.trim()
    if (trimmed.length > MAX_CLIENT_NAME_LENGTH) {
      throw new RouteError(400, {
        error: 'invalid_client_metadata',
        error_description: `client_name must be at most ${MAX_CLIENT_NAME_LENGTH} characters`,
      })
    }
    if (trimmed.length > 0) {
      clientName = trimmed
    }
  }

  const clientId = `client_${randomBytes(16).toString('base64url')}`
  const issuedAt = Math.floor(now.getTime() / 1000)

  await database.insert(oauthClients).values({
    id: clientId,
    name: clientName,
    redirectUris,
    createdAt: toStoredTimestamp(now),
  })

  logInfo('OAuth client registered', {
    clientId,
    clientName,
    redirectHosts: redirectUris.map((uri) => new URL(uri).host),
    ...(options?.requestId ? { requestId: options.requestId } : {}),
  })

  return {
    client_id: clientId,
    client_id_issued_at: issuedAt,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: 'none',
  }
}

/**
 * Prune expired authorization codes, expired Connected apps (unused for 90 days with no
 * remaining transfer rows), and registered OAuth clients with no Connected app row older than
 * `retentionMs`.
 */
export async function pruneOAuthArtifacts(
  database: Database,
  now: Date = new Date(),
  retentionMs: number = DEFAULT_ORPHAN_CLIENT_RETENTION_MS,
): Promise<{ prunedClients: number; prunedCodes: number; prunedConnections: number }> {
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const cutoffStamp = toStoredTimestamp(new Date(now.getTime() - retentionMs))

  const result = await withWriteTransaction(database, async () => {
    const deletedCodes = await database
      .delete(oauthAuthorizationCodes)
      .where(lte(oauthAuthorizationCodes.expiresAt, nowSeconds))
      .returning({ id: oauthAuthorizationCodes.id })

    const deletedConnections = await database
      .delete(connectedApps)
      .where(
        and(
          lte(connectedApps.accessTokenExpiresAt, nowSeconds),
          or(
            isNull(connectedApps.refreshTokenExpiresAt),
            lte(connectedApps.refreshTokenExpiresAt, nowSeconds),
          ),
          notExists(
            database
              .select({ id: transfers.id })
              .from(transfers)
              .where(eq(transfers.connectedAppId, connectedApps.id)),
          ),
        ),
      )
      .returning({ id: connectedApps.id })

    const deletedClients = await database
      .delete(oauthClients)
      .where(
        and(
          lt(oauthClients.createdAt, cutoffStamp),
          notExists(
            database
              .select({ id: connectedApps.id })
              .from(connectedApps)
              .where(eq(connectedApps.clientId, oauthClients.id)),
          ),
        ),
      )
      .returning({ id: oauthClients.id })

    return {
      prunedClients: deletedClients.length,
      prunedCodes: deletedCodes.length,
      prunedConnections: deletedConnections.length,
    }
  })

  if (result.prunedClients > 0 || result.prunedCodes > 0 || result.prunedConnections > 0) {
    logInfo('OAuth artifacts pruned', result)
  }

  return result
}

/**
 * Validate the RFC 8707 `resource` parameter against this instance's MCP endpoint URL.
 * When omitted, defaults to the canonical MCP endpoint URL. When provided, must match exactly.
 */
export function validateOAuthResource(
  resource: string | undefined,
  publicOrigin: string,
): string {
  const expected = getMcpResourceUrl(publicOrigin)
  if (resource === undefined) {
    return expected
  }
  if (resource !== expected) {
    throw new RouteError(400, {
      error: 'invalid_target',
      error_description: 'The requested resource does not match this instance MCP endpoint',
    })
  }
  return expected
}

/**
 * Validate the OAuth `scope` parameter. SampleDB has a single scope (`mcp`);
 * omitting scope defaults to `mcp`, and any unknown scope is refused.
 */
export function validateOAuthScope(scope: string | undefined): string {
  if (scope === undefined || scope.trim() === '') {
    return OAUTH_SCOPE
  }
  const tokens = scope.trim().split(/\s+/)
  if (tokens.some((token) => token !== OAUTH_SCOPE)) {
    throw new RouteError(400, {
      error: 'invalid_scope',
      error_description: `Only the "${OAUTH_SCOPE}" scope is supported`,
    })
  }
  return OAUTH_SCOPE
}

export interface AuthorizationRequestInput {
  response_type?: string
  client_id?: string
  redirect_uri?: string
  code_challenge?: string
  code_challenge_method?: string
  state?: string
  scope?: string
  resource?: string
}

export interface ValidatedAuthorizationRequest {
  client: {
    id: string
    name: string
  }
  redirectUri: string
  codeChallenge: string
  codeChallengeMethod: 'S256'
  resource: string
  scope: string
  state?: string
}

/**
 * Validate all OAuth 2.1 authorization request parameters (PKCE S256 required,
 * registered public client, registered loopback redirect_uri, resource indicator, scope).
 */
export async function validateAuthorizationRequest(
  database: Database,
  input: AuthorizationRequestInput,
  publicOrigin: string,
): Promise<ValidatedAuthorizationRequest> {
  if (!input.client_id || typeof input.client_id !== 'string') {
    throw new RouteError(400, {
      error: 'invalid_client',
      error_description: 'Missing client_id',
    })
  }

  const client = await database
    .select({
      id: oauthClients.id,
      name: oauthClients.name,
      redirectUris: oauthClients.redirectUris,
    })
    .from(oauthClients)
    .where(eq(oauthClients.id, input.client_id))
    .get()

  if (!client) {
    throw new RouteError(400, {
      error: 'invalid_client',
      error_description: 'Unknown client_id',
    })
  }

  if (
    !input.redirect_uri ||
    typeof input.redirect_uri !== 'string' ||
    !matchesRegisteredRedirectUri(input.redirect_uri, client.redirectUris)
  ) {
    throw new RouteError(400, {
      error: 'invalid_request',
      error_description: 'redirect_uri is missing or does not match a registered loopback URI for this client',
    })
  }

  if (input.response_type !== 'code') {
    throw new RouteError(400, {
      error: 'unsupported_response_type',
      error_description: 'Only response_type=code is supported',
    })
  }

  if (input.code_challenge_method !== 'S256') {
    throw new RouteError(400, {
      error: 'invalid_request',
      error_description: 'PKCE code_challenge_method must be S256',
    })
  }

  if (
    !input.code_challenge ||
    typeof input.code_challenge !== 'string' ||
    !PKCE_CHALLENGE_RE.test(input.code_challenge)
  ) {
    throw new RouteError(400, {
      error: 'invalid_request',
      error_description: 'Missing or invalid PKCE code_challenge',
    })
  }

  const resource = validateOAuthResource(input.resource, publicOrigin)
  const scope = validateOAuthScope(input.scope)
  const state =
    typeof input.state === 'string' && input.state.length > 0 ? input.state : undefined

  return {
    client: {
      id: client.id,
      name: client.name,
    },
    redirectUri: input.redirect_uri,
    codeChallenge: input.code_challenge,
    codeChallengeMethod: 'S256',
    resource,
    scope,
    ...(state !== undefined && { state }),
  }
}

export interface ApprovedOAuthUser {
  id: number
  email: string
  username?: string
  name: string
  role: 'admin' | 'member' | 'viewer'
  effectiveRole: 'member' | 'viewer'
  canWrite: boolean
}

/**
 * Verify that the session user is active (not soft-deleted) and approved, and return
 * their display fields plus role-capped MCP permissions.
 */
export async function requireApprovedOAuthUser(
  database: Database,
  userId: number,
): Promise<ApprovedOAuthUser> {
  const row = await database
    .select({
      id: users.id,
      email: users.email,
      username: users.username,
      name: users.name,
      role: users.role,
      deletedAt: users.deletedAt,
      approvedAt: users.approvedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .get()

  if (!row || row.deletedAt !== null || row.approvedAt === null) {
    throw new RouteError(403, {
      error: 'access_denied',
      error_description: 'User account is not approved for Connected apps',
    })
  }

  const role =
    row.role === 'admin' || row.role === 'member' || row.role === 'viewer' ? row.role : 'viewer'
  const effectiveRole = resolveMcpEffectiveRole(role)

  return {
    id: row.id,
    email: row.email,
    ...(row.username ? { username: row.username } : {}),
    name: row.name,
    role,
    effectiveRole,
    canWrite: effectiveRole === 'member',
  }
}

/**
 * Issue a single-use 256-bit authorization code (stored only as SHA-256 hex digest)
 * and return the loopback callback redirect URL carrying `code` (and `state` if given).
 */
export async function issueAuthorizationCode(
  database: Database,
  request: ValidatedAuthorizationRequest,
  userId: number,
  now: Date = new Date(),
  options?: { requestId?: string },
): Promise<string> {
  const rawCode = randomBytes(32).toString('base64url')
  const codeHash = hashConnectedAppToken(rawCode)
  const codeId = `code_${randomBytes(16).toString('base64url')}`
  const expiresAt = Math.floor(now.getTime() / 1000) + AUTHORIZATION_CODE_TTL_SECONDS

  const nowStamp = toStoredTimestamp(now)
  await withWriteTransaction(database, async (tx) => {
    await tx.insert(oauthAuthorizationCodes).values({
      id: codeId,
      codeHash,
      clientId: request.client.id,
      userId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      codeChallengeMethod: request.codeChallengeMethod,
      resource: request.resource,
      scope: request.scope,
      expiresAt,
      createdAt: nowStamp,
    })

    await recordActivity(tx, {
      action: 'connected_app.authorized',
      targetType: 'connected_app',
      targetId: request.client.id,
      targetLabel: request.client.name,
      summary: {
        clientId: request.client.id,
        clientName: request.client.name,
        scope: request.scope,
      },
      targets: [
        { entityType: 'connected_app', entityId: request.client.id, relation: 'created' },
        { entityType: 'user', entityId: userId, relation: 'affected' },
      ],
      occurredAt: nowStamp,
      ...(options?.requestId ? { actor: { requestId: options.requestId } } : {}),
    })
  })

  logInfo('OAuth authorization allowed', {
    userId,
    clientId: request.client.id,
    clientName: request.client.name,
    decision: 'allow',
    ...(options?.requestId ? { requestId: options.requestId } : {}),
  })

  const redirect = new URL(request.redirectUri)
  redirect.searchParams.set('code', rawCode)
  if (request.state !== undefined) {
    redirect.searchParams.set('state', request.state)
  }
  return redirect.toString()
}

/**
 * Build the standard OAuth 2.1 `access_denied` redirect URL for Deny.
 */
export function buildDenyRedirectUrl(redirectUri: string, state?: string): string {
  const redirect = new URL(redirectUri)
  redirect.searchParams.set('error', 'access_denied')
  redirect.searchParams.set('error_description', 'The user denied the authorization request')
  if (state !== undefined) {
    redirect.searchParams.set('state', state)
  }
  return redirect.toString()
}

function verifyPkceS256(codeVerifier: string, expectedChallenge: string): boolean {
  if (!PKCE_VERIFIER_RE.test(codeVerifier)) return false
  const computed = createHash('sha256').update(codeVerifier).digest('base64url')
  const a = Buffer.from(computed, 'utf8')
  const b = Buffer.from(expectedChallenge, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

async function isUserActiveAndApproved(database: Database, userId: number): Promise<boolean> {
  const row = await database
    .select({ deletedAt: users.deletedAt, approvedAt: users.approvedAt })
    .from(users)
    .where(eq(users.id, userId))
    .get()
  return Boolean(row && row.deletedAt === null && row.approvedAt !== null)
}

export interface OAuthTokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

export interface AuthorizationCodeTokenInput {
  code?: string
  redirect_uri?: string
  client_id?: string
  code_verifier?: string
  resource?: string
}

/**
 * Exchange a single-use authorization code (+ PKCE S256 verifier) for a 1-hour access token
 * and a 90-day rotating refresh token. Both tokens are 256-bit random values stored only as
 * SHA-256 hex digests.
 */
export async function exchangeAuthorizationCode(
  database: Database,
  input: AuthorizationCodeTokenInput,
  publicOrigin: string,
  now: Date = new Date(),
  options?: { requestId?: string },
): Promise<OAuthTokenResponse> {
  if (!input.code || !input.redirect_uri || !input.client_id || !input.code_verifier) {
    throw new RouteError(400, {
      error: 'invalid_request',
      error_description: 'code, redirect_uri, client_id, and code_verifier are required',
    })
  }

  // Validate resource parameter if provided
  const validatedResource = validateOAuthResource(input.resource, publicOrigin)

  const codeHash = hashConnectedAppToken(input.code)
  const codeRow = await database
    .select()
    .from(oauthAuthorizationCodes)
    .where(eq(oauthAuthorizationCodes.codeHash, codeHash))
    .get()

  if (!codeRow) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'Invalid authorization code',
    })
  }

  const nowSeconds = Math.floor(now.getTime() / 1000)
  if (codeRow.usedAt !== null) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'Authorization code has already been used',
    })
  }

  if (codeRow.expiresAt <= nowSeconds) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'Authorization code has expired',
    })
  }

  if (codeRow.clientId !== input.client_id) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'Authorization code was not issued to this client',
    })
  }

  if (codeRow.redirectUri !== input.redirect_uri) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'redirect_uri does not match the authorization request',
    })
  }

  if (codeRow.resource !== null && codeRow.resource !== validatedResource) {
    throw new RouteError(400, {
      error: 'invalid_target',
      error_description: 'resource does not match the authorization request',
    })
  }

  if (
    codeRow.codeChallengeMethod !== 'S256' ||
    !verifyPkceS256(input.code_verifier, codeRow.codeChallenge)
  ) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'PKCE verification failed',
    })
  }

  if (!(await isUserActiveAndApproved(database, codeRow.userId))) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'User account is not active',
    })
  }

  const nowStamp = toStoredTimestamp(now)
  const accessToken = randomBytes(32).toString('base64url')
  const refreshToken = randomBytes(32).toString('base64url')
  const connectionId = `conn_${randomBytes(12).toString('base64url')}`
  const scope = codeRow.scope ?? OAUTH_SCOPE

  await withWriteTransaction(database, async () => {
    const marked = await database
      .update(oauthAuthorizationCodes)
      .set({ usedAt: nowStamp })
      .where(
        and(
          eq(oauthAuthorizationCodes.id, codeRow.id),
          isNull(oauthAuthorizationCodes.usedAt),
        ),
      )
      .returning({ id: oauthAuthorizationCodes.id })

    if (marked.length === 0) {
      throw new RouteError(400, {
        error: 'invalid_grant',
        error_description: 'Authorization code has already been used',
      })
    }

    await database.insert(connectedApps).values({
      id: connectionId,
      userId: codeRow.userId,
      clientId: codeRow.clientId,
      accessTokenHash: hashConnectedAppToken(accessToken),
      accessTokenExpiresAt: nowSeconds + ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenHash: hashConnectedAppToken(refreshToken),
      refreshTokenExpiresAt: nowSeconds + REFRESH_TOKEN_TTL_SECONDS,
      scope,
      createdAt: nowStamp,
      lastUsedAt: null,
      revokedAt: null,
    })
  })

  logInfo('OAuth tokens issued', {
    grantType: 'authorization_code',
    userId: codeRow.userId,
    connectedAppId: connectionId,
    ...(options?.requestId ? { requestId: options.requestId } : {}),
  })

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope,
  }
}

async function recordRefreshTokenReuse(
  tx: Database,
  connectedAppId: string,
  nowStamp: string,
  requestId?: string,
): Promise<{ userId: number; clientId: string; clientName: string } | null> {
  const info =
    (await tx
      .select({
        userId: connectedApps.userId,
        clientId: connectedApps.clientId,
        clientName: oauthClients.name,
      })
      .from(connectedApps)
      .innerJoin(oauthClients, eq(connectedApps.clientId, oauthClients.id))
      .where(eq(connectedApps.id, connectedAppId))
      .get()) ?? null

  await recordActivity(tx, {
    action: 'connected_app.refresh_reused',
    outcome: 'denied',
    targetType: 'connected_app',
    targetId: connectedAppId,
    targetLabel: info?.clientName ?? connectedAppId,
    summary: {
      ...(info ? { clientId: info.clientId, clientName: info.clientName } : {}),
      reason: 'refresh_token_reuse_revoked',
    },
    targets: [
      { entityType: 'connected_app', entityId: connectedAppId, relation: 'deleted' },
      ...(info
        ? [{ entityType: 'user' as const, entityId: info.userId, relation: 'affected' as const }]
        : []),
    ],
    occurredAt: nowStamp,
    actor: {
      actorType: 'anonymous',
      userId: null,
      actorName: null,
      actorRole: null,
      channel: 'web',
      connectedAppId,
      connectedAppName: info?.clientName ?? null,
      ...(requestId ? { requestId } : {}),
    },
  })

  return info
}

function logRefreshTokenReuseStdout(
  connectedAppId: string,
  info: { userId: number; clientName: string } | null,
  requestId?: string,
): void {
  logWarn('OAuth refresh token reuse detected', {
    ...(info ? { userId: info.userId, clientName: info.clientName } : {}),
    connectedAppId,
    ...(requestId ? { requestId } : {}),
  })
}

export interface RefreshTokenInput {
  refresh_token?: string
  client_id?: string
  resource?: string
  scope?: string
}

/**
 * Rotate a Connected app's refresh token and issue a fresh 1-hour access token.
 * Presenting an already-rotated refresh token (tracked in `connected_app_rotated_refresh_tokens`)
 * revokes the connection immediately. Connections unused for 90 days expire.
 */
export async function refreshConnectedAppToken(
  database: Database,
  input: RefreshTokenInput,
  publicOrigin: string,
  now: Date = new Date(),
  options?: { requestId?: string },
): Promise<OAuthTokenResponse> {
  if (!input.refresh_token || !input.client_id) {
    throw new RouteError(400, {
      error: 'invalid_request',
      error_description: 'refresh_token and client_id are required',
    })
  }

  validateOAuthResource(input.resource, publicOrigin)
  if (input.scope !== undefined) {
    validateOAuthScope(input.scope)
  }

  const tokenHash = hashConnectedAppToken(input.refresh_token)
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const nowStamp = toStoredTimestamp(now)

  const row = await database
    .select()
    .from(connectedApps)
    .where(eq(connectedApps.refreshTokenHash, tokenHash))
    .get()

  if (!row) {
    // Check rotated refresh token history (catches reuse from any earlier rotation).
    const rotatedRecord = await database
      .select({ connectedAppId: connectedAppRotatedRefreshTokens.connectedAppId })
      .from(connectedAppRotatedRefreshTokens)
      .where(eq(connectedAppRotatedRefreshTokens.tokenHash, tokenHash))
      .get()

    if (rotatedRecord) {
      const info = await withWriteTransaction(database, async (tx) => {
        await tx
          .update(connectedApps)
          .set({ revokedAt: nowStamp })
          .where(and(eq(connectedApps.id, rotatedRecord.connectedAppId), isNull(connectedApps.revokedAt)))
        return recordRefreshTokenReuse(tx, rotatedRecord.connectedAppId, nowStamp, options?.requestId)
      })
      logRefreshTokenReuseStdout(rotatedRecord.connectedAppId, info, options?.requestId)
      throw new RouteError(
        400,
        {
          error: 'invalid_grant',
          error_description: 'Refresh token reuse detected; connection revoked',
        },
        undefined,
        { persistToErrorLogs: false },
      )
    }

    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'Invalid refresh token',
    })
  }

  if (row.revokedAt !== null) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'Connection has been revoked',
    })
  }

  if (row.clientId !== input.client_id) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'Refresh token does not belong to this client',
    })
  }

  if (row.refreshTokenExpiresAt === null || row.refreshTokenExpiresAt <= nowSeconds) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'Refresh token has expired',
    })
  }

  if (!(await isUserActiveAndApproved(database, row.userId))) {
    throw new RouteError(400, {
      error: 'invalid_grant',
      error_description: 'User account is not active',
    })
  }

  const newAccessToken = randomBytes(32).toString('base64url')
  const newRefreshToken = randomBytes(32).toString('base64url')
  const scope = row.scope ?? OAUTH_SCOPE

  const rotationOutcome = await withWriteTransaction(database, async (tx) => {
    const updated = await tx
      .update(connectedApps)
      .set({
        accessTokenHash: hashConnectedAppToken(newAccessToken),
        accessTokenExpiresAt: nowSeconds + ACCESS_TOKEN_TTL_SECONDS,
        refreshTokenHash: hashConnectedAppToken(newRefreshToken),
        refreshTokenExpiresAt: nowSeconds + REFRESH_TOKEN_TTL_SECONDS,
      })
      .where(
        and(
          eq(connectedApps.id, row.id),
          eq(connectedApps.refreshTokenHash, tokenHash),
          isNull(connectedApps.revokedAt),
        ),
      )
      .returning({ id: connectedApps.id })

    if (updated.length === 0) {
      await tx
        .update(connectedApps)
        .set({ revokedAt: nowStamp })
        .where(and(eq(connectedApps.id, row.id), isNull(connectedApps.revokedAt)))
      const info = await recordRefreshTokenReuse(tx, row.id, nowStamp, options?.requestId)
      return { rotated: false as const, info }
    }

    await tx
      .insert(connectedAppRotatedRefreshTokens)
      .values({
        tokenHash,
        connectedAppId: row.id,
        rotatedAt: nowStamp,
      })
      .onConflictDoNothing()

    return { rotated: true as const }
  })

  if (!rotationOutcome.rotated) {
    logRefreshTokenReuseStdout(row.id, rotationOutcome.info, options?.requestId)
    throw new RouteError(
      400,
      {
        error: 'invalid_grant',
        error_description: 'Refresh token reuse detected; connection revoked',
      },
      undefined,
      { persistToErrorLogs: false },
    )
  }

  logInfo('OAuth tokens refreshed', {
    grantType: 'refresh_token',
    userId: row.userId,
    connectedAppId: row.id,
    ...(options?.requestId ? { requestId: options.requestId } : {}),
  })

  return {
    access_token: newAccessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: newRefreshToken,
    scope,
  }
}
