import type { MiddlewareHandler } from 'hono'

/** Normalize trailing slashes and check whether a path targets the OAuth approval route. */
export function isOAuthAuthorizePath(requestPath: string): boolean {
  const pathOnly = requestPath.split('?')[0].replace(/\/+$/, '') || '/'
  return pathOnly === '/oauth/authorize'
}

/**
 * Prevent framing the OAuth approval page (clickjacking defense).
 * Mount BEFORE `secureHeaders()` so the post-`next()` header override wins over `SAMEORIGIN`.
 */
export function oauthAuthorizeFrameHeadersMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next()
    if (isOAuthAuthorizePath(new URL(c.req.url).pathname)) {
      c.res.headers.set('X-Frame-Options', 'DENY')
      c.res.headers.set('Content-Security-Policy', "frame-ancestors 'none'")
    }
  }
}

/** Avoid SPA fallback for missing real files, API endpoints, or well-known metadata paths. */
export function shouldServeSpaFallback(
  requestPath: string,
  options?: { connectedAppsEnabled?: boolean },
): boolean {
  const pathOnly = requestPath.split('?')[0]
  if (
    pathOnly.startsWith('/assets/') ||
    pathOnly.startsWith('/.well-known/') ||
    pathOnly === '/api' ||
    pathOnly.startsWith('/api/')
  ) {
    return false
  }
  if (options?.connectedAppsEnabled === false && isOAuthAuthorizePath(pathOnly)) {
    return false
  }
  return !/\.(css|js|mjs|map|json|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|webmanifest)$/i.test(
    pathOnly,
  )
}
