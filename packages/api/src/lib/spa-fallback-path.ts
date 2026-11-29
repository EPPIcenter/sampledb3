/** Avoid SPA fallback for missing real files, API endpoints, or well-known metadata paths. */
export function shouldServeSpaFallback(requestPath: string): boolean {
  const pathOnly = requestPath.split('?')[0]
  if (
    pathOnly.startsWith('/assets/') ||
    pathOnly.startsWith('/.well-known/') ||
    pathOnly === '/api' ||
    pathOnly.startsWith('/api/')
  ) {
    return false
  }
  return !/\.(css|js|mjs|map|json|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|webmanifest)$/i.test(
    pathOnly,
  )
}
