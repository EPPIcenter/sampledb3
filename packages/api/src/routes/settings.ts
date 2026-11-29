import { Hono } from 'hono'
import { z } from 'zod'
import type { Database } from '../db/client'
import { unit, containerTypeUnit, settings as settingsTable } from '../db/schema'
import { eq, inArray, and, isNull } from 'drizzle-orm'
import { withWriteTransaction } from '../db/write-transaction'
import {
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
  type FieldChange,
} from '../lib/activity'
import { createAdminMiddleware, createAuthMiddleware, createMemberMiddleware } from '../middleware/auth'
import { getRequestId } from '../middleware/request-context'
import { UnauthorizedError, ValidationError, handleRouteError } from '../lib/error-handler'
import { logInfo } from '../lib/observability'
import { clearDefaultsCache } from '../lib/defaults'
import {
  getConfiguredPublicOrigin,
  getMcpResourceUrl,
  getPublicOrigin,
} from '../lib/mcp/origin'
import { listAllowedUnitsForContainerType } from '../lib/reference-data'
import {
  getContainerDefaults,
  setContainerDefaults,
  getPaginationSettings,
  setPaginationSettings,
  deleteUserSetting,
  getPasswordRequirements,
  setPasswordRequirements,
  getSessionSettings,
  setSessionSettings,
  getConnectedAppsSettings,
  setConnectedAppsSettings,
  getExportConfigurations,
  getSharedExportConfigurations,
  getPersonalExportConfigurations,
  setExportConfigurations,
  getScannerConfigurations,
  getSharedScannerConfigurations,
  getPersonalScannerConfigurations,
  setScannerConfigurations,
  getTableViewConfigurations,
  setTableViewConfigurations,
  clearSettingsCache,
  type ContainerDefaults,
  type PaginationSettings,
  type PasswordRequirements,
  type SessionSettings,
  type ConnectedAppsSettings,
  type ExportConfigurations,
  type ScannerConfigurations,
  type TableViewConfigurations,
} from '../lib/settings'
import { requireParam } from '../lib/common-validators'

function formatConnectedAppsSetting(
  setting: ConnectedAppsSettings,
): ConnectedAppsSettings & { mcpUrl?: string } {
  const publicOrigin = getPublicOrigin()
  return {
    enabled: setting.enabled,
    ...(publicOrigin ? { mcpUrl: getMcpResourceUrl(publicOrigin) } : {}),
  }
}

async function readSystemSettingRaw<T>(tx: Database, key: string): Promise<T | null> {
  const row = await tx
    .select({ value: settingsTable.value })
    .from(settingsTable)
    .where(and(eq(settingsTable.key, key), isNull(settingsTable.userId)))
    .get()
  return row ? (row.value as T) : null
}

function diffScalarSettingFields(
  before: object | null,
  after: object,
  keys: readonly string[],
): Record<string, FieldChange> {
  const beforeRecord = before as Record<string, unknown> | null
  const afterRecord = after as Record<string, unknown>
  const changes: Record<string, FieldChange> = {}
  for (const field of keys) {
    const prev = beforeRecord
      ? (beforeRecord[field] as string | number | boolean | null | undefined)
      : undefined
    const next = afterRecord[field] as string | number | boolean | null | undefined
    if (prev !== next) {
      changes[field] = {
        ...(prev !== undefined ? { from: prev } : {}),
        ...(next !== undefined ? { to: next } : {}),
      }
    }
  }
  return changes
}

function areSettingValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    return a.every((item, idx) => areSettingValuesEqual(item, b[idx]))
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined)
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => key in objB && areSettingValuesEqual(objA[key], objB[key]))
}

/**
 * Keep `before`/`after` snapshots comfortably within the 4 KB Activity summary cap
 * while preserving exact values for typical configurations (S5).
 */
function compactSettingSnapshot(value: unknown, maxBytes = 1600): unknown {
  if (value === null || value === undefined) return value
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes) {
    return value
  }
  if (
    typeof value === 'object' &&
    'configurations' in value &&
    Array.isArray((value as { configurations: unknown }).configurations)
  ) {
    const configs = (value as { configurations: Array<{ name?: unknown }> }).configurations
    const allNames = configs
      .map((c) => (typeof c.name === 'string' ? c.name : ''))
      .filter(Boolean)

    const keptNames: string[] = []
    for (const name of allNames.slice(0, 20)) {
      const candidate = {
        configurationCount: configs.length,
        names: [...keptNames, name],
        namesTruncated: keptNames.length + 1 < allNames.length,
      }
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) {
        break
      }
      keptNames.push(name)
    }

    const truncated = keptNames.length < allNames.length
    const result = {
      configurationCount: configs.length,
      ...(keptNames.length > 0 ? { names: keptNames } : {}),
      ...(truncated ? { namesTruncated: true } : {}),
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes) {
      return result
    }
    return { configurationCount: configs.length, namesTruncated: true }
  }
  return '[omitted: exceeds size limit]'
}

export function createSettingsRoutes(database: Database) {
  const settings = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const adminMiddleware = createAdminMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)

  // GET /api/settings - Get all settings (user-aware)
  settings.get('/', authMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const userId = user?.id

      const [containerDefaults, paginationSettings, passwordRequirements, sessionSettings, connectedApps, exportConfigurations, scannerConfigurations, tableViewConfigurations] = await Promise.all([
        getContainerDefaults(database),
        getPaginationSettings(database, userId),
        getPasswordRequirements(database),
        getSessionSettings(database),
        getConnectedAppsSettings(database),
        getExportConfigurations(database, userId),
        getScannerConfigurations(database, userId),
        getTableViewConfigurations(database),
      ])

    return c.json({
      container_defaults: containerDefaults,
      pagination_settings: paginationSettings,
      password_requirements: passwordRequirements,
      session_settings: sessionSettings,
      connected_apps: formatConnectedAppsSetting(connectedApps),
      export_configurations: exportConfigurations,
      scanner_configurations: scannerConfigurations,
      table_view_configurations: tableViewConfigurations,
    })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

  // GET /api/settings/:key - Get specific setting (user-aware)
  // Optional ?scope=effective|shared|personal for export/scanner (default: effective = merged for user)
  settings.get('/:key', authMiddleware, async (c) => {
    try {
      const key = requireParam(c, 'key')
      const user = c.get('user')
      const userId = user?.id
      const scopeParam = c.req.query('scope')
      const scope =
        scopeParam === undefined || scopeParam === '' || scopeParam === 'effective'
          ? 'effective'
          : scopeParam === 'shared' || scopeParam === 'personal'
            ? scopeParam
            : null
      if (scope === null) {
        return c.json({ error: 'Invalid scope; use effective, shared, or personal' }, 400)
      }

      let value: unknown = null
      switch (key) {
        case 'container_defaults':
          if (scope !== 'effective') {
            return c.json({ error: 'scope is only supported for export_configurations and scanner_configurations' }, 400)
          }
          value = await getContainerDefaults(database)
          break
        case 'pagination_settings':
          if (scope !== 'effective') {
            return c.json({ error: 'scope is only supported for export_configurations and scanner_configurations' }, 400)
          }
          value = await getPaginationSettings(database, userId)
          break
        case 'password_requirements':
          if (scope !== 'effective') {
            return c.json({ error: 'scope is only supported for export_configurations and scanner_configurations' }, 400)
          }
          value = await getPasswordRequirements(database)
          break
        case 'session_settings':
          if (scope !== 'effective') {
            return c.json({ error: 'scope is only supported for export_configurations and scanner_configurations' }, 400)
          }
          value = await getSessionSettings(database)
          break
        case 'connected_apps':
          if (scope !== 'effective') {
            throw new ValidationError('scope is only supported for export_configurations and scanner_configurations')
          }
          value = formatConnectedAppsSetting(await getConnectedAppsSettings(database))
          break
        case 'export_configurations':
          if (scope === 'shared') {
            value = await getSharedExportConfigurations(database)
          } else if (scope === 'personal') {
            if (!userId) {
              throw new UnauthorizedError('User not authenticated')
            }
            value = await getPersonalExportConfigurations(database, userId)
          } else {
            value = await getExportConfigurations(database, userId)
          }
          if (value === null && scope !== 'effective') {
            value = { configurations: [] }
          }
          break
        case 'scanner_configurations':
          if (scope === 'shared') {
            value = await getSharedScannerConfigurations(database)
          } else if (scope === 'personal') {
            if (!userId) {
              throw new UnauthorizedError('User not authenticated')
            }
            value = await getPersonalScannerConfigurations(database, userId)
          } else {
            value = await getScannerConfigurations(database, userId)
          }
          if (value === null && scope !== 'effective') {
            value = { configurations: [] }
          }
          break
        case 'table_view_configurations':
          if (scope !== 'effective') {
            return c.json({ error: 'scope is only supported for export_configurations and scanner_configurations' }, 400)
          }
          value = await getTableViewConfigurations(database)
          break
        default:
          return c.json({ error: 'Invalid setting key' }, 400)
      }

    if (value === null) {
      return c.json({ error: 'Setting not found' }, 404)
    }

    return c.json({ key, value })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

// Validation schemas
const containerDefaultsSchema = z.object({
  micronix_tube: z.object({
    totalQuantity: z.number().positive(),
    remainingQuantity: z.number().positive(),
    defaultUnitSymbol: z.string().min(1),
  }),
  cryovial_tube: z.object({
    totalQuantity: z.number().positive(),
    remainingQuantity: z.number().positive(),
    defaultUnitSymbol: z.string().min(1),
  }),
  paper: z.object({
    totalQuantity: z.number().positive(),
    remainingQuantity: z.number().positive(),
    defaultUnitSymbol: z.string().min(1),
  }),
  static_well: z.object({
    totalQuantity: z.number().positive(),
    remainingQuantity: z.number().positive(),
    defaultUnitSymbol: z.string().min(1),
  }),
})

const paginationSettingsSchema = z.object({
  defaultPageSize: z.number().int().positive(),
  maxPageSize: z.number().int().positive(),
}).refine((data) => data.defaultPageSize <= data.maxPageSize, {
  message: 'defaultPageSize must be less than or equal to maxPageSize',
})

const passwordRequirementsSchema = z.object({
  minLength: z.number().int().min(1),
})

const sessionSettingsSchema = z.object({
  maxAgeSeconds: z.number().int().positive(),
})

const connectedAppsSettingsSchema = z.object({
  enabled: z.boolean(),
})

const exportConfigurationsSchema = z.object({
  configurations: z.array(z.object({
    name: z.string().min(1),
    columns: z.array(z.string()).min(1),
    isDefault: z.boolean().optional(),
  })),
})

const scannerConfigurationsSchema = z.object({
  configurations: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    barcodeColumn: z.string().min(1),
    positionType: z.enum(['single', 'combined']),
    positionColumn: z.string().optional(),
    rowColumn: z.string().optional(),
    columnColumn: z.string().optional(),
    skipRows: z.number().int().nonnegative(),
    isDefault: z.boolean().optional(),
  }).refine((data) => {
    if (data.positionType === 'single') {
      return !!data.positionColumn
    } else {
      return !!data.rowColumn && !!data.columnColumn
    }
  }, {
    message: 'Position column is required for single type, row and column columns are required for combined type',
  })),
})

const tableViewConfigurationsSchema = z.object({
  configurations: z.array(z.object({
    name: z.string().min(1),
    columns: z.array(z.string()).min(1),
    isDefault: z.boolean().optional(),
  })),
})

  // PUT /api/settings/:key - Update a specific setting
  // Admin users can set system-wide (userId = null) or user-specific settings
  // Non-admin users can only set their own user-specific settings (for allowed keys)
  settings.put('/:key', memberMiddleware, async (c) => {
  try {
    const key = requireParam(c, 'key')
    const body = await c.req.json()
    const user = c.get('user')
    const userId = user?.id
    const isAdmin = user?.role === 'admin'
    
    // Determine if this should be system-wide or user-specific
    // Admins can specify userId in body to set for specific user, or omit for system-wide
    // Non-admins can only set user-specific settings for themselves
    const targetUserId = body.userId !== undefined ? body.userId : (isAdmin ? null : userId)
    if (targetUserId !== null && targetUserId !== undefined && !(Number.isInteger(targetUserId) && targetUserId > 0)) {
      return c.json({ error: 'userId must be a positive integer or null' }, 400)
    }
    const actualBody = { ...body }
    delete actualBody.userId // Remove userId from body before validation

    // Admin-only settings
    const adminOnlyKeys = ['container_defaults', 'password_requirements', 'session_settings', 'connected_apps', 'table_view_configurations']
    if (adminOnlyKeys.includes(key) && !isAdmin) {
      return c.json({ error: 'Forbidden: Admin access required' }, 403)
    }

    // Non-admins can only set user-specific settings for themselves
    if (!isAdmin && targetUserId !== userId) {
      return c.json({ error: 'Forbidden: Cannot modify settings for other users' }, 403)
    }

    switch (key) {
      case 'container_defaults': {
        const validated = containerDefaultsSchema.parse(actualBody)
        
        // Validate that all defaultUnitSymbol values exist in the unit table
        const unitSymbols = [
          validated.micronix_tube.defaultUnitSymbol,
          validated.cryovial_tube.defaultUnitSymbol,
          validated.paper.defaultUnitSymbol,
          validated.static_well.defaultUnitSymbol,
        ]
        
        const existingUnits = await database
          .select({ symbol: unit.symbol })
          .from(unit)
          .where(inArray(unit.symbol, unitSymbols))
        
        const existingSymbols = new Set(existingUnits.map(u => u.symbol))
        const invalidSymbols = unitSymbols.filter(symbol => !existingSymbols.has(symbol))
        
        if (invalidSymbols.length > 0) {
          return c.json({ 
            error: `Unit symbol(s) not found in database: ${invalidSymbols.join(', ')}. Please create these units first.` 
          }, 400)
        }
        
        await withWriteTransaction(database, async (tx) => {
          const previous = await readSystemSettingRaw<ContainerDefaults>(tx, 'container_defaults')
          await setContainerDefaults(tx, validated as ContainerDefaults)
          if (areSettingValuesEqual(previous, validated)) {
            exemptCurrentRequestFromActivityGuard('Setting value unchanged')
            return
          }
          await recordActivity(tx, {
            action: 'setting.updated',
            targetType: 'setting',
            targetId: 'container_defaults',
            targetLabel: 'container_defaults',
            summary: {
              key: 'container_defaults',
              scope: 'system',
              before: compactSettingSnapshot(previous),
              after: compactSettingSnapshot(validated),
            },
            targets: [{ entityType: 'setting', entityId: 'container_defaults', relation: 'updated' }],
          })
        })
        clearSettingsCache(database, 'container_defaults')
        clearDefaultsCache(database)
        return c.json({ key, value: validated })
      }
      case 'pagination_settings': {
        const validated = paginationSettingsSchema.parse(actualBody)
        const effectiveUserId = targetUserId ?? null
        if (effectiveUserId === null) {
          await withWriteTransaction(database, async (tx) => {
            const previous = await readSystemSettingRaw<PaginationSettings>(tx, 'pagination_settings')
            await setPaginationSettings(tx, validated as PaginationSettings, null)
            const changes = diffScalarSettingFields(
              previous as Record<string, unknown> | null,
              validated,
              ['defaultPageSize', 'maxPageSize'],
            )
            if (Object.keys(changes).length === 0) {
              exemptCurrentRequestFromActivityGuard('Setting value unchanged')
              return
            }
            await recordActivity(tx, {
              action: 'setting.updated',
              targetType: 'setting',
              targetId: 'pagination_settings',
              targetLabel: 'pagination_settings',
              summary: {
                key: 'pagination_settings',
                scope: 'system',
                changes,
                before: previous,
                after: validated,
              },
              targets: [{ entityType: 'setting', entityId: 'pagination_settings', relation: 'updated' }],
            })
          })
        } else {
          await setPaginationSettings(database, validated as PaginationSettings, effectiveUserId)
          exemptCurrentRequestFromActivityGuard('Personal pagination preference write')
        }
        clearSettingsCache(database, 'pagination_settings', targetUserId)
        return c.json({ key, value: validated, userId: targetUserId })
      }
      case 'password_requirements': {
        const validated = passwordRequirementsSchema.parse(actualBody)
        await withWriteTransaction(database, async (tx) => {
          const previous = await readSystemSettingRaw<PasswordRequirements>(tx, 'password_requirements')
          await setPasswordRequirements(tx, validated as PasswordRequirements)
          const changes = diffScalarSettingFields(
            previous as Record<string, unknown> | null,
            validated,
            ['minLength'],
          )
          if (Object.keys(changes).length === 0) {
            exemptCurrentRequestFromActivityGuard('Setting value unchanged')
            return
          }
          await recordActivity(tx, {
            action: 'setting.updated',
            targetType: 'setting',
            targetId: 'password_requirements',
            targetLabel: 'password_requirements',
            summary: {
              key: 'password_requirements',
              scope: 'system',
              changes,
              before: previous,
              after: validated,
            },
            targets: [{ entityType: 'setting', entityId: 'password_requirements', relation: 'updated' }],
          })
        })
        clearSettingsCache(database, 'password_requirements')
        return c.json({ key, value: validated })
      }
      case 'session_settings': {
        const validated = sessionSettingsSchema.parse(actualBody)
        await withWriteTransaction(database, async (tx) => {
          const previous = await readSystemSettingRaw<SessionSettings>(tx, 'session_settings')
          await setSessionSettings(tx, validated as SessionSettings)
          const changes = diffScalarSettingFields(
            previous as Record<string, unknown> | null,
            validated,
            ['maxAgeSeconds'],
          )
          if (Object.keys(changes).length === 0) {
            exemptCurrentRequestFromActivityGuard('Setting value unchanged')
            return
          }
          await recordActivity(tx, {
            action: 'setting.updated',
            targetType: 'setting',
            targetId: 'session_settings',
            targetLabel: 'session_settings',
            summary: {
              key: 'session_settings',
              scope: 'system',
              changes,
              before: previous,
              after: validated,
            },
            targets: [{ entityType: 'setting', entityId: 'session_settings', relation: 'updated' }],
          })
        })
        clearSettingsCache(database, 'session_settings')
        return c.json({ key, value: validated })
      }
      case 'connected_apps': {
        const validated = connectedAppsSettingsSchema.parse(actualBody)
        if (
          validated.enabled &&
          process.env.NODE_ENV === 'production' &&
          !getConfiguredPublicOrigin()
        ) {
          throw new ValidationError(
            'PUBLIC_ORIGIN must be configured in production before enabling Connected apps',
          )
        }
        await withWriteTransaction(database, async (tx) => {
          const previousRaw = await readSystemSettingRaw<ConnectedAppsSettings>(tx, 'connected_apps')
          const previous: ConnectedAppsSettings = { enabled: previousRaw?.enabled === true }
          await setConnectedAppsSettings(tx, validated as ConnectedAppsSettings)
          const changes = diffScalarSettingFields(previous, validated, ['enabled'])
          if (Object.keys(changes).length === 0) {
            exemptCurrentRequestFromActivityGuard('Setting value unchanged')
            return
          }
          await recordActivity(tx, {
            action: 'setting.updated',
            targetType: 'setting',
            targetId: 'connected_apps',
            targetLabel: 'connected_apps',
            summary: {
              key: 'connected_apps',
              scope: 'system',
              changes,
              before: previous,
              after: validated,
            },
            targets: [{ entityType: 'setting', entityId: 'connected_apps', relation: 'updated' }],
          })
        })
        clearSettingsCache(database, 'connected_apps')
        logInfo('Connected apps setting updated', {
          userId,
          enabled: validated.enabled,
          requestId: getRequestId(c),
        })
        return c.json({ key, value: formatConnectedAppsSetting(validated) })
      }
      case 'export_configurations': {
        const validated = exportConfigurationsSchema.parse(actualBody)
        const effectiveUserId = targetUserId ?? null
        if (effectiveUserId === null) {
          await withWriteTransaction(database, async (tx) => {
            const previous = await readSystemSettingRaw<ExportConfigurations>(tx, 'export_configurations')
            await setExportConfigurations(tx, validated as ExportConfigurations, null)
            if (areSettingValuesEqual(previous, validated)) {
              exemptCurrentRequestFromActivityGuard('Setting value unchanged')
              return
            }
            await recordActivity(tx, {
              action: 'setting.updated',
              targetType: 'setting',
              targetId: 'export_configurations',
              targetLabel: 'export_configurations',
              summary: {
                key: 'export_configurations',
                scope: 'shared',
                before: compactSettingSnapshot(previous),
                after: compactSettingSnapshot(validated),
              },
              targets: [{ entityType: 'setting', entityId: 'export_configurations', relation: 'updated' }],
            })
          })
        } else {
          await setExportConfigurations(database, validated as ExportConfigurations, effectiveUserId)
          exemptCurrentRequestFromActivityGuard('Personal export configuration write')
        }
        clearSettingsCache(database, 'export_configurations', targetUserId)
        return c.json({ key, value: validated, userId: targetUserId })
      }
      case 'scanner_configurations': {
        const validated = scannerConfigurationsSchema.parse(actualBody)
        const effectiveUserId = targetUserId ?? null
        if (effectiveUserId === null) {
          await withWriteTransaction(database, async (tx) => {
            const previous = await readSystemSettingRaw<ScannerConfigurations>(tx, 'scanner_configurations')
            await setScannerConfigurations(tx, validated as ScannerConfigurations, null)
            if (areSettingValuesEqual(previous, validated)) {
              exemptCurrentRequestFromActivityGuard('Setting value unchanged')
              return
            }
            await recordActivity(tx, {
              action: 'setting.updated',
              targetType: 'setting',
              targetId: 'scanner_configurations',
              targetLabel: 'scanner_configurations',
              summary: {
                key: 'scanner_configurations',
                scope: 'shared',
                before: compactSettingSnapshot(previous),
                after: compactSettingSnapshot(validated),
              },
              targets: [{ entityType: 'setting', entityId: 'scanner_configurations', relation: 'updated' }],
            })
          })
        } else {
          await setScannerConfigurations(database, validated as ScannerConfigurations, effectiveUserId)
          exemptCurrentRequestFromActivityGuard('Personal scanner configuration write')
        }
        clearSettingsCache(database, 'scanner_configurations', targetUserId)
        return c.json({ key, value: validated, userId: targetUserId })
      }
      case 'table_view_configurations': {
        const validated = tableViewConfigurationsSchema.parse(actualBody)
        await withWriteTransaction(database, async (tx) => {
          const previous = await readSystemSettingRaw<TableViewConfigurations>(tx, 'table_view_configurations')
          await setTableViewConfigurations(tx, validated as TableViewConfigurations)
          if (areSettingValuesEqual(previous, validated)) {
            exemptCurrentRequestFromActivityGuard('Setting value unchanged')
            return
          }
          await recordActivity(tx, {
            action: 'setting.updated',
            targetType: 'setting',
            targetId: 'table_view_configurations',
            targetLabel: 'table_view_configurations',
            summary: {
              key: 'table_view_configurations',
              scope: 'shared',
              before: compactSettingSnapshot(previous),
              after: compactSettingSnapshot(validated),
            },
            targets: [{ entityType: 'setting', entityId: 'table_view_configurations', relation: 'updated' }],
          })
        })
        clearSettingsCache(database, 'table_view_configurations')
        return c.json({ key, value: validated })
      }
      default:
        return c.json({ error: 'Invalid setting key' }, 400)
    }
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

  // DELETE /api/settings/:key/user - Reset user-specific setting to system default
  settings.delete('/:key/user', authMiddleware, async (c) => {
    try {
      const key = requireParam(c, 'key')
      const user = c.get('user')
      const userId = user?.id

      if (!userId) {
        throw new UnauthorizedError('User not authenticated')
      }

      // Only allow resetting user-specific settings (not system settings)
      const userSpecificKeys = ['pagination_settings']
      if (!userSpecificKeys.includes(key)) {
        return c.json({ error: 'Cannot reset this setting' }, 400)
      }

      await deleteUserSetting(database, key, userId)
      clearSettingsCache(database, key, userId)
    
    return c.json({ success: true, message: 'Setting reset to system default' })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

// Personal Export/Scanner Configuration Endpoints

  // GET /api/settings/export-configurations/shared - Get system-wide shared export configs
  settings.get('/export-configurations/shared', authMiddleware, async (c) => {
    try {
      const configs = await getSharedExportConfigurations(database)
      return c.json(configs)
    } catch (error: unknown) {
      return handleRouteError(error, c)
    }
  })

  // GET /api/settings/export-configurations/personal - Get user's personal export configs
  settings.get('/export-configurations/personal', authMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const userId = user?.id
      if (!userId) {
        throw new UnauthorizedError('User not authenticated')
      }
      const configs = await getPersonalExportConfigurations(database, userId)
      return c.json(configs || { configurations: [] })
    } catch (error: unknown) {
      return handleRouteError(error, c)
    }
  })

  // POST /api/settings/export-configurations/personal - Create user personal export config
  settings.post('/export-configurations/personal', memberMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const userId = user?.id
      if (!userId) {
        throw new UnauthorizedError('User not authenticated')
      }

      const body = await c.req.json()
      const newConfig = exportConfigurationsSchema.shape.configurations.element.parse(body)

      // Get existing personal configs
      const existing = await getPersonalExportConfigurations(database, userId)
      const configs: ExportConfigurations = existing || { configurations: [] }

      // Add new config
      configs.configurations.push(newConfig)
      await setExportConfigurations(database, configs, userId)
      clearSettingsCache(database, 'export_configurations', userId)

    return c.json({ success: true, config: newConfig })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

  // PUT /api/settings/export-configurations/personal - Update user personal export configs
  settings.put('/export-configurations/personal', memberMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const userId = user?.id
      if (!userId) {
        throw new UnauthorizedError('User not authenticated')
      }

      const validated = exportConfigurationsSchema.parse(await c.req.json())
      await setExportConfigurations(database, validated, userId)
      clearSettingsCache(database, 'export_configurations', userId)

    return c.json({ success: true, configurations: validated.configurations })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

  // GET /api/settings/scanner-configurations/shared - Get system-wide shared scanner configs
  settings.get('/scanner-configurations/shared', authMiddleware, async (c) => {
    try {
      const configs = await getSharedScannerConfigurations(database)
      return c.json(configs)
    } catch (error: unknown) {
      return handleRouteError(error, c)
    }
  })

  // GET /api/settings/scanner-configurations/personal - Get user's personal scanner configs
  settings.get('/scanner-configurations/personal', authMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const userId = user?.id
      if (!userId) {
        throw new UnauthorizedError('User not authenticated')
      }
      const configs = await getPersonalScannerConfigurations(database, userId)
      return c.json(configs || { configurations: [] })
    } catch (error: unknown) {
      return handleRouteError(error, c)
    }
  })

  // POST /api/settings/scanner-configurations/personal - Create user personal scanner config
  settings.post('/scanner-configurations/personal', memberMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const userId = user?.id
      if (!userId) {
        throw new UnauthorizedError('User not authenticated')
      }

      const body = await c.req.json()
      const newConfig = scannerConfigurationsSchema.shape.configurations.element.parse(body)

      // Get existing personal configs
      const existing = await getPersonalScannerConfigurations(database, userId)
      const configs: ScannerConfigurations = existing || { configurations: [] }

      // Add new config
      configs.configurations.push(newConfig)
      await setScannerConfigurations(database, configs, userId)
      clearSettingsCache(database, 'scanner_configurations', userId)

    return c.json({ success: true, config: newConfig })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

  // PUT /api/settings/scanner-configurations/personal - Update user personal scanner configs
  settings.put('/scanner-configurations/personal', memberMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const userId = user?.id
      if (!userId) {
        throw new UnauthorizedError('User not authenticated')
      }

      const validated = scannerConfigurationsSchema.parse(await c.req.json())
      await setScannerConfigurations(database, validated, userId)
      clearSettingsCache(database, 'scanner_configurations', userId)

    return c.json({ success: true, configurations: validated.configurations })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

// Container Type / Unit Relationship Endpoints

const containerTypeSchema = z.enum(['paper', 'cryovial_tube', 'micronix_tube', 'static_well'])

  // GET /api/settings/container-types/:containerType/units - Get allowed units for a container type
  settings.get('/container-types/:containerType/units', authMiddleware, async (c) => {
    try {
      const parsed = containerTypeSchema.safeParse(requireParam(c, 'containerType'))
      if (!parsed.success) {
        throw new ValidationError('Invalid container type')
      }

      const relationships = await listAllowedUnitsForContainerType(database, parsed.data)
      return c.json({ units: relationships })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // POST /api/settings/container-types/:containerType/units - Add allowed unit for a container type (admin only)
  settings.post('/container-types/:containerType/units', adminMiddleware, async (c) => {
    try {
      const containerType = requireParam(c, 'containerType')
      
      if (!containerTypeSchema.safeParse(containerType).success) {
        return c.json({ error: 'Invalid container type' }, 400)
      }

      const body = await c.req.json()
      const { unitId } = z.object({ unitId: z.number().int().positive() }).parse(body)

      // Verify unit exists
      const unitRecord = await database.select().from(unit).where(eq(unit.id, unitId)).get()
      if (!unitRecord) {
        return c.json({ error: 'Unit not found' }, 404)
      }

      await withWriteTransaction(database, async (tx) => {
        const inserted = await tx
          .insert(containerTypeUnit)
          .values({
            containerType: containerType as any,
            unitId,
          })
          .onConflictDoNothing()
          .returning()

        if (inserted.length === 0) {
          exemptCurrentRequestFromActivityGuard('Container type unit already allowed')
          return
        }

        const settingTargetId = `container_type_unit:${containerType}:${unitId}`
        await recordActivity(tx, {
          action: 'container_type_unit.added',
          targetType: 'setting',
          targetId: settingTargetId,
          targetLabel: `${containerType} / ${unitRecord.symbol}`,
          summary: {
            containerType,
            unitId,
            unitSymbol: unitRecord.symbol,
          },
          targets: [
            { entityType: 'setting', entityId: settingTargetId, relation: 'created' },
            { entityType: 'unit', entityId: unitId, relation: 'affected' },
          ],
        })
      })

      return c.json({ success: true, unitId })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // DELETE /api/settings/container-types/:containerType/units/:unitId - Remove allowed unit (admin only)
  settings.delete('/container-types/:containerType/units/:unitId', adminMiddleware, async (c) => {
    try {
      const containerType = requireParam(c, 'containerType')
      const unitId = parseInt(requireParam(c, 'unitId'))
      
      if (!containerTypeSchema.safeParse(containerType).success) {
        return c.json({ error: 'Invalid container type' }, 400)
      }

      if (isNaN(unitId)) {
        return c.json({ error: 'Invalid unit ID' }, 400)
      }

      const deleted = await withWriteTransaction(database, async (tx) => {
        const unitRecord = await tx.select({ symbol: unit.symbol }).from(unit).where(eq(unit.id, unitId)).get()
        const rows = await tx
          .delete(containerTypeUnit)
          .where(
            and(
              eq(containerTypeUnit.containerType, containerType as any),
              eq(containerTypeUnit.unitId, unitId),
            ),
          )
          .returning()

        if (rows.length > 0) {
          const settingTargetId = `container_type_unit:${containerType}:${unitId}`
          await recordActivity(tx, {
            action: 'container_type_unit.removed',
            targetType: 'setting',
            targetId: settingTargetId,
            targetLabel: unitRecord ? `${containerType} / ${unitRecord.symbol}` : `${containerType} / ${unitId}`,
            summary: {
              containerType,
              unitId,
              ...(unitRecord ? { unitSymbol: unitRecord.symbol } : {}),
            },
            targets: [
              { entityType: 'setting', entityId: settingTargetId, relation: 'deleted' },
              { entityType: 'unit', entityId: unitId, relation: 'affected' },
            ],
          })
        }

        return rows
      })

      if (deleted.length === 0) {
        return c.json({ error: 'Unit association not found' }, 404)
      }
      return c.json({ success: true })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // GET /api/settings/units/container-types/:containerType - Get all units allowed for a container type (alias for above)
  settings.get('/units/container-types/:containerType', authMiddleware, async (c) => {
    try {
      const parsed = containerTypeSchema.safeParse(requireParam(c, 'containerType'))
      if (!parsed.success) {
        throw new ValidationError('Invalid container type')
      }

      const relationships = await listAllowedUnitsForContainerType(database, parsed.data)
      return c.json({ units: relationships })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  return settings
}

