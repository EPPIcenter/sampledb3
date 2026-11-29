import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../../__tests__/helpers/authenticated-route-test'
import { createTestUnit } from '../../../__tests__/helpers/factories'
import { activityEvents, activityEventTargets, users } from '../../../db/schema'
import { createSettingsRoutes } from '../../../routes/settings'

describe('Settings Activity events (#173)', () => {
  let ctx: AuthenticatedRouteTestContext
  let adminId: number

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: {
        email: 'admin@lab.org',
        name: 'Admin User',
        password: 'password123',
        role: 'admin',
      },
      additionalUsers: [
        {
          key: 'member',
          email: 'member@lab.org',
          name: 'Member User',
          password: 'password123',
          role: 'member',
        },
      ],
      settings: { pagination: true },
      mount: (app, { db }) => {
        app.route('/api/settings', createSettingsRoutes(db))
      },
    })
    const admin = await ctx.db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@lab.org')).get()
    adminId = admin!.id
    // Clear the login events produced by setupAuthenticatedRouteTest so assertions focus on settings
    await ctx.db.delete(activityEvents)
  })

  afterEach(() => {
    ctx.cleanup()
  })

  it('records setting.updated with before and after values for system and shared settings', async () => {
    await createTestUnit(ctx.db, { name: 'items', symbol: 'items', category: 'count' })
    await createTestUnit(ctx.db, { name: 'spots', symbol: 'spots', category: 'count' })

    // 1. password_requirements (system)
    const pwRes = await ctx.request('/api/settings/password_requirements', {
      method: 'PUT',
      json: { minLength: 12 },
    })
    expect(pwRes.status).toBe(200)

    // 2. session_settings (system)
    const sessRes = await ctx.request('/api/settings/session_settings', {
      method: 'PUT',
      json: { maxAgeSeconds: 86400 },
    })
    expect(sessRes.status).toBe(200)

    // 3. connected_apps (system)
    const appsRes = await ctx.request('/api/settings/connected_apps', {
      method: 'PUT',
      json: { enabled: true },
    })
    expect(appsRes.status).toBe(200)

    // 4. pagination_settings (system-wide, userId omitted/null; seeded default is 25 / 100)
    const pagRes = await ctx.request('/api/settings/pagination_settings', {
      method: 'PUT',
      json: { defaultPageSize: 50, maxPageSize: 500 },
    })
    expect(pagRes.status).toBe(200)

    // 5. container_defaults (system)
    const containerDefaults = {
      micronix_tube: { totalQuantity: 2, remainingQuantity: 2, defaultUnitSymbol: 'items' },
      cryovial_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'items' },
      paper: { totalQuantity: 3, remainingQuantity: 3, defaultUnitSymbol: 'spots' },
      static_well: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'spots' },
    }
    const cdRes = await ctx.request('/api/settings/container_defaults', {
      method: 'PUT',
      json: containerDefaults,
    })
    expect(cdRes.status).toBe(200)

    // 6. export_configurations (shared, admin with no userId)
    const exportCfg = {
      configurations: [{ name: 'Shared Export', columns: ['barcode', 'subject_name'], isDefault: true }],
    }
    const expRes = await ctx.request('/api/settings/export_configurations', {
      method: 'PUT',
      json: exportCfg,
    })
    expect(expRes.status).toBe(200)

    // 7. scanner_configurations (shared, admin with no userId)
    const scannerCfg = {
      configurations: [
        {
          id: 'lab-scanner',
          name: 'Lab Scanner',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Pos',
          skipRows: 0,
          isDefault: true,
        },
      ],
    }
    const scanRes = await ctx.request('/api/settings/scanner_configurations', {
      method: 'PUT',
      json: scannerCfg,
    })
    expect(scanRes.status).toBe(200)

    // 8. table_view_configurations (shared)
    const tableCfg = {
      configurations: [{ name: 'Compact', columns: ['position', 'barcode'], isDefault: true }],
    }
    const tvRes = await ctx.request('/api/settings/table_view_configurations', {
      method: 'PUT',
      json: tableCfg,
    })
    expect(tvRes.status).toBe(200)

    const events = await ctx.db
      .select()
      .from(activityEvents)
      .orderBy(asc(activityEvents.id))
      .all()

    expect(events).toHaveLength(8)
    for (const ev of events) {
      expect(ev.category).toBe('settings')
      expect(ev.action).toBe('setting.updated')
      expect(ev.targetType).toBe('setting')
      expect(ev.actorName).toBe('Admin User')
    }

    expect(events[0].summary).toEqual({
      key: 'password_requirements',
      scope: 'system',
      changes: { minLength: { from: 8, to: 12 } },
      before: { minLength: 8 },
      after: { minLength: 12 },
    })

    expect(events[1].summary).toEqual({
      key: 'session_settings',
      scope: 'system',
      changes: { maxAgeSeconds: { from: 604800, to: 86400 } },
      before: { maxAgeSeconds: 604800 },
      after: { maxAgeSeconds: 86400 },
    })

    expect(events[2].summary).toEqual({
      key: 'connected_apps',
      scope: 'system',
      changes: { enabled: { from: false, to: true } },
      before: { enabled: false },
      after: { enabled: true },
    })

    expect(events[3].summary).toEqual({
      key: 'pagination_settings',
      scope: 'system',
      changes: {
        defaultPageSize: { from: 25, to: 50 },
        maxPageSize: { from: 100, to: 500 },
      },
      before: { defaultPageSize: 25, maxPageSize: 100 },
      after: { defaultPageSize: 50, maxPageSize: 500 },
    })

    expect(events[4].summary).toEqual({
      key: 'container_defaults',
      scope: 'system',
      before: null,
      after: containerDefaults,
    })

    expect(events[5].summary).toEqual({
      key: 'export_configurations',
      scope: 'shared',
      before: null,
      after: exportCfg,
    })

    expect(events[6].summary).toEqual({
      key: 'scanner_configurations',
      scope: 'shared',
      before: null,
      after: scannerCfg,
    })

    expect(events[7].summary).toEqual({
      key: 'table_view_configurations',
      scope: 'shared',
      before: null,
      after: tableCfg,
    })
  })

  it('never records personal preferences across PUT /settings/:key, DELETE /:key/user, and personal config endpoints', async () => {
    // 1. Member personal pagination_settings via PUT /api/settings/pagination_settings
    const memberPag = await ctx.request('/api/settings/pagination_settings', {
      method: 'PUT',
      cookie: ctx.cookies.member,
      json: { defaultPageSize: 30, maxPageSize: 200 },
    })
    expect(memberPag.status).toBe(200)

    // 2. Admin setting personal pagination_settings for themselves via explicit userId
    const adminPersonalPag = await ctx.request('/api/settings/pagination_settings', {
      method: 'PUT',
      json: { userId: adminId, defaultPageSize: 40, maxPageSize: 250 },
    })
    expect(adminPersonalPag.status).toBe(200)

    // 3. Reset personal pagination_settings via DELETE /api/settings/pagination_settings/user
    const resetPag = await ctx.request('/api/settings/pagination_settings/user', {
      method: 'DELETE',
      cookie: ctx.cookies.member,
    })
    expect(resetPag.status).toBe(200)

    // 4. Member personal export_configurations via PUT /api/settings/export_configurations
    const memberExp = await ctx.request('/api/settings/export_configurations', {
      method: 'PUT',
      cookie: ctx.cookies.member,
      json: { configurations: [{ name: 'My Export', columns: ['barcode'] }] },
    })
    expect(memberExp.status).toBe(200)

    // 5. Personal export config POST/PUT endpoints
    const postPersonalExp = await ctx.request('/api/settings/export-configurations/personal', {
      method: 'POST',
      cookie: ctx.cookies.member,
      json: { name: 'Another Personal Export', columns: ['barcode', 'position'] },
    })
    expect(postPersonalExp.status).toBe(200)

    const putPersonalExp = await ctx.request('/api/settings/export-configurations/personal', {
      method: 'PUT',
      cookie: ctx.cookies.member,
      json: { configurations: [{ name: 'Updated Personal Export', columns: ['barcode'] }] },
    })
    expect(putPersonalExp.status).toBe(200)

    // 6. Member personal scanner_configurations via PUT /api/settings/scanner_configurations and /personal endpoints
    const memberScan = await ctx.request('/api/settings/scanner_configurations', {
      method: 'PUT',
      cookie: ctx.cookies.member,
      json: {
        configurations: [
          {
            id: 'my-scan',
            name: 'My Scan',
            barcodeColumn: 'BC',
            positionType: 'single',
            positionColumn: 'Pos',
            skipRows: 0,
          },
        ],
      },
    })
    expect(memberScan.status).toBe(200)

    const postPersonalScan = await ctx.request('/api/settings/scanner-configurations/personal', {
      method: 'POST',
      cookie: ctx.cookies.member,
      json: {
        id: 'my-scan-2',
        name: 'My Scan 2',
        barcodeColumn: 'BC',
        positionType: 'single',
        positionColumn: 'Pos',
        skipRows: 0,
      },
    })
    expect(postPersonalScan.status).toBe(200)

    const putPersonalScan = await ctx.request('/api/settings/scanner-configurations/personal', {
      method: 'PUT',
      cookie: ctx.cookies.member,
      json: { configurations: [] },
    })
    expect(putPersonalScan.status).toBe(200)

    const events = await ctx.db.select().from(activityEvents).all()
    expect(events).toHaveLength(0)
  })

  it('records container_type_unit.added and container_type_unit.removed with category settings', async () => {
    const ml = await createTestUnit(ctx.db, { name: 'milliliter', symbol: 'mL', category: 'volume' })

    const addRes = await ctx.request('/api/settings/container-types/cryovial_tube/units', {
      method: 'POST',
      json: { unitId: ml.id },
    })
    expect(addRes.status).toBe(200)

    const delRes = await ctx.request(`/api/settings/container-types/cryovial_tube/units/${ml.id}`, {
      method: 'DELETE',
    })
    expect(delRes.status).toBe(200)

    const events = await ctx.db
      .select()
      .from(activityEvents)
      .orderBy(asc(activityEvents.id))
      .all()

    expect(events.map((e) => e.action)).toEqual([
      'container_type_unit.added',
      'container_type_unit.removed',
    ])
    for (const ev of events) {
      expect(ev.category).toBe('settings')
    }
    expect(events[0].summary).toEqual({
      containerType: 'cryovial_tube',
      unitId: ml.id,
      unitSymbol: 'mL',
    })
    expect(events[1].summary).toEqual({
      containerType: 'cryovial_tube',
      unitId: ml.id,
      unitSymbol: 'mL',
    })

    const targets = await ctx.db.select().from(activityEventTargets).all()
    expect(targets.some((t) => t.entityType === 'unit' && t.entityId === String(ml.id))).toBe(true)
  })

  it('skips recording on idempotent container_type_unit inserts and no-op settings writes (S11)', async () => {
    const ul = await createTestUnit(ctx.db, { name: 'microliter', symbol: 'uL', category: 'volume' })

    // First insert records container_type_unit.added
    const add1 = await ctx.request('/api/settings/container-types/micronix_tube/units', {
      method: 'POST',
      json: { unitId: ul.id },
    })
    expect(add1.status).toBe(200)

    // Duplicate insert succeeds (guard passes) and records nothing
    const add2 = await ctx.request('/api/settings/container-types/micronix_tube/units', {
      method: 'POST',
      json: { unitId: ul.id },
    })
    expect(add2.status).toBe(200)

    const unitEvents = await ctx.db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'container_type_unit.added'))
      .all()
    expect(unitEvents).toHaveLength(1)

    // Scalar setting: first write changes minLength (records), second identical write records nothing
    const pw1 = await ctx.request('/api/settings/password_requirements', {
      method: 'PUT',
      json: { minLength: 14 },
    })
    expect(pw1.status).toBe(200)
    const pw2 = await ctx.request('/api/settings/password_requirements', {
      method: 'PUT',
      json: { minLength: 14 },
    })
    expect(pw2.status).toBe(200)

    // JSON setting: first write records, second identical write (even with reordered keys) records nothing
    const exp1 = await ctx.request('/api/settings/export_configurations', {
      method: 'PUT',
      json: { configurations: [{ name: 'Shared Export', columns: ['barcode', 'position'] }] },
    })
    expect(exp1.status).toBe(200)
    const exp2 = await ctx.request('/api/settings/export_configurations', {
      method: 'PUT',
      json: { configurations: [{ columns: ['barcode', 'position'], name: 'Shared Export' }] },
    })
    expect(exp2.status).toBe(200)

    const settingEvents = await ctx.db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'setting.updated'))
      .all()
    expect(settingEvents).toHaveLength(2)
  })
})
