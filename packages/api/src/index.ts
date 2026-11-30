import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import { serveStatic } from 'hono/bun'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { dirname } from 'path'
import { readFile } from 'fs/promises'
import { rateLimit } from './middleware/rate-limit'
import { openOperationalDatabase } from './db/client'
import { setRequestDatabase } from './lib/db-context'
import { study } from './db/schema'
import { createAuthRoutes } from './routes/auth'
import { createStudiesRoutes } from './routes/studies'
import { createSpecimensRoutes } from './routes/specimens'
import { createControlsRoutes } from './routes/controls'
import { createSetupRoutes } from './routes/setup'
import { createSubjectsRoutes } from './routes/subjects'
import { createLocationsRoutes } from './routes/locations'
import { createReagentsRoutes } from './routes/reagents'
import { createActivityRoutes } from './routes/activity'
import { createSpecimenTypesRoutes } from './routes/specimen-types'
import { createStorageTypesRoutes } from './routes/storage-types'
import { createStrainsRoutes } from './routes/strains'
import { createCellLinesRoutes } from './routes/cell-lines'
import { createPlasmidsRoutes } from './routes/plasmids'
import { createStandardsRoutes } from './routes/standards'
import { createTagsRoutes } from './routes/tags'
import { createUnitsRoutes } from './routes/units'
import { createExportRoutes } from './routes/export'
import { createSearchRoutes } from './routes/search'
import { createContainersRoutes } from './routes/containers'
import { createDerivationsRoutes } from './routes/derivations'
import { createImportsRoutes } from './routes/imports'
import { createCollectionsRoutes } from './routes/collections'
import { createStatisticsRoutes } from './routes/statistics'
import { createSettingsRoutes } from './routes/settings'
import { createErrorLogsRoutes } from './routes/error-logs'
import { createDataAuditRoutes } from './routes/data-audit'
import { createQpcrExperimentsRoutes } from './routes/qpcr-experiments'
import { createMcpRoutes } from './routes/mcp'
import { createOAuthRoutes, createOAuthWellKnownRoutes } from './routes/oauth'
import { createTransferRoutes } from './routes/transfers'
import { createIntegrationsV1Routes } from './routes/integrations-v1'
import {
  getAllowedOrigins,
  isIntegrationEndpointPath,
  isMcpEndpointPath,
} from './lib/mcp/origin'
import { pruneOAuthArtifacts } from './lib/oauth/oauth-service'
import {
  TRANSFER_CLEANUP_INTERVAL_MS,
  pruneExpiredTransfers,
  resolveTransferStagingDir,
} from './lib/transfers/transfer-service'
import { isConnectedAppsEnabled } from './lib/settings'
import { logWarn } from './lib/observability'
import { handleRouteError } from './lib/error-handler'
import { requestContextMiddleware } from './middleware/request-context'
import { activityGuardMiddleware } from './lib/activity/guard'
import {
  ACTIVITY_AUTH_PRUNE_INTERVAL_MS,
  pruneRoutineAuthActivityEvents,
} from './lib/activity/retention'
import { getAppBuildId } from './lib/app-build-id'
import { omitOnWireMiddleware } from './middleware/omit-on-wire'
import {
  isOAuthAuthorizePath,
  oauthAuthorizeFrameHeadersMiddleware,
  shouldServeSpaFallback,
} from './lib/spa-fallback-path'
import type { Context } from 'hono'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

// Create database instance
const { db, sqlite } = openOperationalDatabase()

/** long-lived hashed bundles vs HTML vs other static (favicon, etc.) */
function setStaticCachePolicy(filePath: string, c: Context): void {
  const p = filePath.replace(/\\/g, '/')
  if (p.includes('/assets/') || p.includes('/_astro/')) {
    c.header('Cache-Control', 'public, max-age=31536000, immutable')
  } else if (p.endsWith('.html') || p.endsWith('index.html')) {
    c.header('Cache-Control', 'no-cache, no-store, must-revalidate')
  } else {
    c.header('Cache-Control', 'public, max-age=3600')
  }
}

const app = new Hono()

// Middleware
app.use('*', async (c, next) => {
  setRequestDatabase(c, db)
  await next()
})
app.use('*', requestContextMiddleware())
if (process.env.NODE_ENV === 'test') {
  app.use('*', activityGuardMiddleware())
}
app.use('*', oauthAuthorizeFrameHeadersMiddleware())
app.use('*', secureHeaders())
const apiCors = cors({
  origin: getAllowedOrigins(),
  credentials: true,
})
app.use('*', async (c, next) => {
  // The MCP endpoint and server-to-server Integration API grant browsers no CORS access.
  const pathname = new URL(c.req.url).pathname
  if (isMcpEndpointPath(pathname) || isIntegrationEndpointPath(pathname)) {
    return next()
  }
  return apiCors(c, next)
})
app.use('*', omitOnWireMiddleware)

// Global error handler - catches all unhandled errors
app.onError((error, c) => {
  return handleRouteError(error, c)
})

// Health check
app.get('/health', async (c) => {
  const startTime = Date.now()
  const health: {
    status: 'ok' | 'degraded' | 'error'
    timestamp: string
    uptime: number
    database: { status: 'ok' | 'error'; latency?: number }
    buildId: string
    version: string
  } = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    database: { status: 'ok' },
    buildId: getAppBuildId(),
    version: '1.1.0',
  }

  // Check database connectivity
  try {
    const dbStart = Date.now()
    await db.select().from(study).limit(1)
    const dbLatency = Date.now() - dbStart
    health.database = { status: 'ok', latency: dbLatency }
    
    // Consider degraded if database is slow
    if (dbLatency > 1000) {
      health.status = 'degraded'
    }
  } catch (error) {
    health.status = 'error'
    health.database = { status: 'error' }
  }

  const responseTime = Date.now() - startTime
  const statusCode = health.status === 'error' ? 503 : health.status === 'degraded' ? 200 : 200

  return c.json(health, statusCode)
})

// API routes
app.get('/api', (c) => {
  return c.json({ message: 'SampleDB API', version: '1.1.0', buildId: getAppBuildId() })
})

// Same-origin JSON for SPA "new build available" detection (not cached; compare to import.meta.env.VITE_APP_BUILD_ID in web)
app.get('/api/app-version', (c) => {
  c.header('Cache-Control', 'no-store, must-revalidate')
  c.header('X-App-Build-Id', getAppBuildId())
  return c.json({ buildId: getAppBuildId() })
})

// OpenAPI documentation - disabled in production unless OPENAPI_ENABLED=true
const openApiEnabled =
  process.env.NODE_ENV !== 'production' || process.env.OPENAPI_ENABLED === 'true'
if (openApiEnabled) {
  app.get('/api/docs', async (c) => {
    const { openApiInfo } = await import('./lib/openapi')
    return c.json(openApiInfo)
  })
}

// Setup routes
app.route('/api/setup', createSetupRoutes(db))

// Auth routes
app.route('/api/auth', createAuthRoutes(db))

// Data routes
app.route('/api/studies', createStudiesRoutes(db, sqlite))
app.route('/api/specimens', createSpecimensRoutes(db))
app.route('/api/blood-controls', createControlsRoutes(db))
app.route('/api/reagents', createReagentsRoutes(db))
app.route('/api/locations', createLocationsRoutes(db, sqlite))
// Rate limit expensive operations
const exportApp = new Hono()
exportApp.use('*', rateLimit(60, 60 * 1000)) // 60 requests per minute (increased from 10)
exportApp.route('/', createExportRoutes(db))
app.route('/api/export', exportApp)

const searchApp = new Hono()
searchApp.use('*', rateLimit(120, 60 * 1000)) // 120 requests per minute (increased from 30)
searchApp.route('/', createSearchRoutes(db))
app.route('/api/search', searchApp)

app.route('/api/containers', createContainersRoutes(db))
app.route('/api/derivations', createDerivationsRoutes(db))

const importsApp = new Hono()
importsApp.use('*', rateLimit(30, 60 * 1000)) // 30 requests per minute (increased from 5)
importsApp.route('/', createImportsRoutes(db))
app.route('/api/imports', importsApp) // Fixed: mount at /api/imports instead of /api
app.route('/api/subjects', createSubjectsRoutes(db))
app.route('/api/activity', createActivityRoutes(db))
app.route('/api/collections', createCollectionsRoutes(db))
app.route('/api/specimen-types', createSpecimenTypesRoutes(db))
// States route removed - states deprecated
app.route('/api/storage-types', createStorageTypesRoutes(db))
app.route('/api/strains', createStrainsRoutes(db))
app.route('/api/cell-lines', createCellLinesRoutes(db))
app.route('/api/plasmids', createPlasmidsRoutes(db))
app.route('/api/standards', createStandardsRoutes(db))
app.route('/api/statistics', createStatisticsRoutes(db))
app.route('/api/tags', createTagsRoutes(db))
app.route('/api/settings', createSettingsRoutes(db))
app.route('/api/units', createUnitsRoutes(db))
app.route('/api/error-logs', createErrorLogsRoutes(db))
app.route('/api/admin/data-audit', createDataAuditRoutes(db))
app.route('/api/qpcr-experiments', createQpcrExperimentsRoutes(db))
const transferStagingDir = resolveTransferStagingDir()
app.route('/api/mcp', createMcpRoutes(db, { stagingDir: transferStagingDir }))
app.route('/api/transfers', createTransferRoutes(db, { stagingDir: transferStagingDir }))
app.route('/api/oauth', createOAuthRoutes(db))
app.route('/.well-known', createOAuthWellKnownRoutes(db))
app.route('/api/integrations/v1', createIntegrationsV1Routes(db))

// Serve static files from web build in production; SPA fallback for client routes
if (process.env.NODE_ENV === 'production') {
  const webStaticPath = join(__dirname, '../../web/dist')
  const docsStaticPath = join(__dirname, '../../docs/dist')

  // Serve docs at /docs (must be before web catch-all)
  const docsRewrite = (p: string): string => {
    const sub = p.replace(/^\/docs\/?/, '')
    if (!sub) return 'index.html'
    // Astro uses directory-style routes: /docs/guides/foo/ -> guides/foo/index.html
    if (sub.endsWith('/') || !sub.includes('.')) {
      return sub.replace(/\/?$/, '') + '/index.html'
    }
    return sub
  }
  const docsStaticOpts = {
    root: docsStaticPath,
    rewriteRequestPath: docsRewrite,
    onNotFound: () => {},
    onFound: (path: string, c: Context) => setStaticCachePolicy(path, c),
  }
  app.use('/docs', serveStatic(docsStaticOpts))
  app.use('/docs/*', serveStatic(docsStaticOpts))

  // Serve any file that exists in web dist (assets/, favicon, icons, etc.); onNotFound falls through
  // rewriteRequestPath: strip leading slash so path.join doesn't treat it as absolute
  app.use(
    '*',
    serveStatic({
      root: webStaticPath,
      rewriteRequestPath: (p) => (p.startsWith('/') ? p.slice(1) : p),
      onNotFound: () => {},
      onFound: (path, c) => setStaticCachePolicy(path, c),
    }),
  )
  // SPA fallback: serve index.html when no static file found so React Router handles routing on reload
  app.get('*', async (c) => {
    const pathOnly = new URL(c.req.url).pathname
    const connectedAppsEnabled = isOAuthAuthorizePath(pathOnly)
      ? await isConnectedAppsEnabled(db)
      : true
    if (!shouldServeSpaFallback(pathOnly, { connectedAppsEnabled })) {
      return c.text('Not Found', 404)
    }
    const html = await readFile(join(webStaticPath, 'index.html'), 'utf-8')
    c.header('Cache-Control', 'no-cache, no-store, must-revalidate')
    return c.html(html)
  })
}

const port = Number(process.env.PORT) || 3000

// Production config validation: warn if ALLOWED_ORIGINS is missing (would reject cross-origin requests)
if (process.env.NODE_ENV === 'production') {
  const origins = process.env.ALLOWED_ORIGINS?.trim()
  if (!origins || origins.length === 0) {
    console.warn(
      '⚠️  ALLOWED_ORIGINS is unset or empty in production. CORS will reject all cross-origin requests. ' +
        'Set ALLOWED_ORIGINS to your app URL (e.g. https://sampledb.example.com) in your environment.'
    )
  }
}

console.log(`🚀 SampleDB API server starting on port ${port}`)
console.log(`📁 Database: ${process.env.DATABASE_PATH || './sampledb_dev.sqlite (default)'}`)
if (process.env.ERROR_LOG_ENABLED === 'false' || process.env.ERROR_LOG_ENABLED === '0') {
  console.warn('⚠️  ERROR_LOG_ENABLED is off - errors will not be logged to the database')
}

// Prune unattached OAuth clients and expired authorization codes on startup and hourly
const runOAuthPrune = () => {
  pruneOAuthArtifacts(db).catch((err: unknown) => {
    logWarn(
      'Failed to prune OAuth artifacts',
      { component: 'oauth-prune' },
      err instanceof Error ? err : new Error(String(err)),
    )
  })
}
runOAuthPrune()
const oauthPruneTimer = setInterval(runOAuthPrune, 60 * 60 * 1000)
oauthPruneTimer.unref()

// Remove expired transfer links and staged files on startup (including crash orphans) and periodically
const runTransferPrune = (isStartup: boolean) => {
  pruneExpiredTransfers(db, transferStagingDir, {
    minOrphanAgeMs: isStartup ? 0 : undefined,
  }).catch((err: unknown) => {
    logWarn(
      'Failed to prune expired transfer files',
      { component: 'transfer-prune' },
      err instanceof Error ? err : new Error(String(err)),
    )
  })
}
runTransferPrune(true)
const transferPruneTimer = setInterval(() => runTransferPrune(false), TRANSFER_CLEANUP_INTERVAL_MS)
transferPruneTimer.unref()

// Prune routine sign-in activity events past retention on startup and hourly
const runActivityAuthPrune = () => {
  pruneRoutineAuthActivityEvents(db).catch((err: unknown) => {
    logWarn(
      'Failed to prune routine auth activity events',
      { component: 'activity-prune' },
      err instanceof Error ? err : new Error(String(err)),
    )
  })
}
runActivityAuthPrune()
const activityPruneTimer = setInterval(runActivityAuthPrune, ACTIVITY_AUTH_PRUNE_INTERVAL_MS)
activityPruneTimer.unref()

// @ts-expect-error - Bun global is available at runtime
Bun.serve({
  fetch: app.fetch,
  port,
})

console.log(`✅ Server running at http://localhost:${port}`)
