import { ValidationError } from '../error-handler'

const DEFAULT_DEV_ORIGINS = ['http://localhost:5173', 'http://localhost:3000']

/**
 * Normalize and validate a configured public origin (e.g. `https://sampledb.example.com`).
 * Accepts only `http:` or `https:` origins with no path (other than `/`), query, fragment,
 * or embedded credentials. Returns null if unset or invalid.
 */
export function normalizePublicOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username !== '' || parsed.password !== '') return null
    if (parsed.search !== '' || parsed.hash !== '') return null
    if (parsed.pathname !== '/') return null
    return parsed.origin
  } catch {
    return null
  }
}

/**
 * Returns the explicitly configured `PUBLIC_ORIGIN` (normalized), or null if unset/invalid.
 * Never reads request headers.
 */
export function getConfiguredPublicOrigin(): string | null {
  return normalizePublicOrigin(process.env.PUBLIC_ORIGIN)
}

/**
 * Resolve the instance's public origin from configuration, never from request headers.
 * In production, `PUBLIC_ORIGIN` must be set explicitly (returns null if unset/invalid).
 * Outside production, falls back to `http://localhost:<PORT || 3000>` when `PUBLIC_ORIGIN` is unset.
 */
export function getPublicOrigin(): string | null {
  const raw = process.env.PUBLIC_ORIGIN
  if (raw !== undefined && raw.trim() !== '') {
    return normalizePublicOrigin(raw)
  }
  if (process.env.NODE_ENV === 'production') {
    return null
  }
  const port = Number(process.env.PORT) || 3000
  return `http://localhost:${port}`
}

/** Resolve an optional route `publicOrigin` override (static string, function, or default). */
export function createPublicOriginResolver(
  override?: string | (() => string | null),
): () => string | null {
  if (typeof override === 'function') return override
  if (override !== undefined) return () => normalizePublicOrigin(override)
  return getPublicOrigin
}

/** Ensure `publicOrigin` is configured before issuing a Transfer link from an MCP tool. */
export function requireTransferPublicOrigin(publicOrigin: string | null): string {
  if (!publicOrigin) {
    throw new ValidationError('PUBLIC_ORIGIN is not configured; cannot issue transfer links.')
  }
  return publicOrigin
}

/** Canonical MCP endpoint resource identifier (`<publicOrigin>/api/mcp`). */
export function getMcpResourceUrl(publicOrigin: string): string {
  return `${publicOrigin}/api/mcp`
}

/** Canonical RFC 9728 protected resource metadata URL (`<publicOrigin>/.well-known/oauth-protected-resource`). */
export function getProtectedResourceMetadataUrl(publicOrigin: string): string {
  return `${publicOrigin}/.well-known/oauth-protected-resource`
}

/** Build the MCP 401 `WWW-Authenticate` header pointing at the protected resource metadata document. */
export function buildMcpWwwAuthenticateHeader(publicOrigin: string | null): string {
  if (!publicOrigin) return 'Bearer'
  return `Bearer resource_metadata="${getProtectedResourceMetadataUrl(publicOrigin)}"`
}

/**
 * Allowed browser origins for the API (CORS on regular routes, Origin validation on /api/mcp).
 */
export function getAllowedOrigins(): string[] {
  const configured = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)

  if (process.env.NODE_ENV === 'production') {
    return configured
  }

  return configured.length > 0 ? configured : DEFAULT_DEV_ORIGINS
}

/** True for the MCP endpoint path, which grants browsers no CORS access. */
export function isMcpEndpointPath(pathname: string): boolean {
  return pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')
}

/** True for the server-to-server Integration API path, which grants browsers no CORS access. */
export function isIntegrationEndpointPath(pathname: string): boolean {
  return pathname === '/api/integrations' || pathname.startsWith('/api/integrations/')
}

/** Exact origin match against the allowed origin list. */
export function isOriginAllowed(origin: string, allowedOrigins: readonly string[]): boolean {
  const normalized = origin.trim()
  if (!normalized) return false
  return allowedOrigins.includes(normalized)
}
