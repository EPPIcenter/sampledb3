import { describe, it, expect, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { users } from '../../db/schema'
import { recordActivity } from '../../lib/activity/recorder'
import { MCP_SERVER_INSTRUCTIONS } from '../../lib/mcp/instructions'
import { createTestUser } from '../helpers/auth-helpers'
import {
  createTestCryovialBox,
  createTestCryovialTube,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestStudy,
  createTestStudySubject,
} from '../helpers/factories'
import { setupMcpTest, type McpTestContext } from '../helpers/mcp-test-client'

function parseToolTextJson(result: { content: unknown }): Record<string, unknown> {
  const blocks = result.content as Array<{ type: string; text?: string }>
  const textBlock = blocks.find((b) => b.type === 'text')
  expect(textBlock?.text).toBeDefined()
  return JSON.parse(textBlock!.text!) as Record<string, unknown>
}

describe('MCP list_activity tool', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  it('answers "who imported the Containers in plate X" and "what happened to barcode Y"', async () => {
    let plateId = 0
    let containerId = 0
    let studyId = 0

    ctx = await setupMcpTest({
      user: { email: 'viewer@lab.org', name: 'Vera Viewer', role: 'viewer' },
      seed: async ({ db }) => {
        const maya = await createTestUser(db, {
          email: 'maya@lab.org',
          name: 'Maya Chen',
          role: 'member',
        })
        const alex = await createTestUser(db, {
          email: 'alex@lab.org',
          name: 'Alex Kim',
          role: 'member',
        })

        const storageType = await createTestStorageType(db, { name: 'Freezer' })
        const loc = await createTestLocation(db, {
          name: 'Freezer-1',
          storageTypeId: String(storageType.id),
        })
        const plateX = await createTestMicronixPlate(db, { name: 'Plate-X', locationId: loc.id })
        const plateDest = await createTestMicronixPlate(db, { name: 'Plate-Dest', locationId: loc.id })
        plateId = plateX.id

        const study = await createTestStudy(db, { title: 'Malaria Study', shortCode: 'MAL01' })
        studyId = study.id
        const subject = await createTestStudySubject(db, { studyId: study.id, name: 'SUB-01' })
        const specType = await createTestSpecimenType(db, { name: 'Whole Blood' })
        const spec = await createTestSpecimen(db, specType.id, { studySubjectId: subject.id })
        const container = await createTestStorageContainer(db, { specimenId: spec.id })
        containerId = container.id
        await createTestMicronixTube(db, {
          containerId: container.id,
          collectionId: plateDest.id,
          barcode: 'MT-004129',
          position: 'B02',
        })

        // 1. Maya imported Containers into Plate-X via Claude Code
        await recordActivity(db, {
          action: 'import.bulk_combined',
          targetType: 'study',
          targetId: study.id,
          targetLabel: 'MAL01',
          summary: {
            atomicMode: 'full_file',
            containerType: 'micronix_tube',
            studyShortCodes: ['MAL01'],
            subjectsCreated: 1,
            specimensCreated: 1,
            containersCreated: 96,
            fileName: 'plate-x-import.csv',
          },
          targets: [
            { entityType: 'study', entityId: study.id, relation: 'study' },
            { entityType: 'micronix_plate', entityId: plateX.id, relation: 'target_collection' },
            { entityType: 'container', entityId: container.id, relation: 'created' },
          ],
          occurredAt: '2026-11-01 10:00:00',
          actor: {
            actorType: 'user',
            userId: maya.id,
            actorName: maya.name,
            actorRole: 'member',
            channel: 'mcp',
            connectedAppId: 'conn-cc',
            connectedAppName: 'Claude Code',
          },
        })

        // 2. Alex moved barcode MT-004129 from Plate-X to Plate-Dest in a Scan move
        await recordActivity(db, {
          action: 'scan_move.executed',
          targetType: 'micronix_plate',
          targetId: plateDest.id,
          targetLabel: 'Plate-Dest',
          summary: {
            collectionType: 'micronix_plate',
            movedCount: 96,
            sourceCollections: [{ type: 'micronix_plate', id: plateX.id, name: 'Plate-X' }],
            targetCollections: [{ type: 'micronix_plate', id: plateDest.id, name: 'Plate-Dest' }],
          },
          targets: [
            { entityType: 'micronix_plate', entityId: plateX.id, relation: 'source_collection' },
            { entityType: 'micronix_plate', entityId: plateDest.id, relation: 'target_collection' },
            { entityType: 'container', entityId: container.id, relation: 'moved' },
          ],
          occurredAt: '2026-11-03 14:15:00',
          actor: {
            actorType: 'user',
            userId: alex.id,
            actorName: alex.name,
            actorRole: 'member',
            channel: 'web',
          },
        })

        // 3. Maya edited container MT-004129 quantity
        await recordActivity(db, {
          action: 'container.updated',
          targetType: 'container',
          targetId: container.id,
          targetLabel: 'MT-004129',
          summary: {
            containerType: 'micronix_tube',
            changes: { remainingQuantity: { from: 100, to: 50 } },
          },
          targets: [{ entityType: 'container', entityId: container.id, relation: 'updated' }],
          occurredAt: '2026-11-05 09:30:00',
          actor: {
            actorType: 'user',
            userId: maya.id,
            actorName: maya.name,
            actorRole: 'member',
            channel: 'web',
          },
        })
      },
    })

    // Confirm tool is listed for a viewer and marked readOnlyHint
    const tools = await ctx.client.listTools()
    const def = tools.tools.find((t) => t.name === 'list_activity')
    expect(def).toBeDefined()
    expect(def?.annotations?.readOnlyHint).toBe(true)
    expect(def?.description).toMatch(/who|imported|moved|created/i)

    // Question 1: "who imported the Containers in plate X"
    const plateImports = await ctx.client.callTool({
      name: 'list_activity',
      arguments: {
        collectionName: 'Plate-X',
        category: 'import',
      },
    })
    expect(plateImports.isError).not.toBe(true)
    const plateImportsJson = JSON.stringify(plateImports)
    expect(plateImportsJson).not.toContain('maya@lab.org')
    expect(plateImportsJson).not.toContain('alex@lab.org')
    const platePayload = parseToolTextJson(plateImports) as {
      events: Array<{
        action: string
        actor: { name?: string }
        channel: string
        connectedAppName?: string
        summary?: Record<string, unknown>
      }>
      pagination: { total: number }
    }
    expect(platePayload.events).toHaveLength(1)
    expect(platePayload.events[0]).toMatchObject({
      action: 'import.bulk_combined',
      actor: { name: 'Maya Chen' },
      channel: 'mcp',
      connectedAppName: 'Claude Code',
    })
    expect(platePayload.events[0].summary).toMatchObject({
      containersCreated: 96,
      fileName: 'plate-x-import.csv',
    })

    // Question 2: "what happened to barcode Y" (newest first)
    const barcodeHistory = await ctx.client.callTool({
      name: 'list_activity',
      arguments: {
        containerBarcode: 'mt-004129',
      },
    })
    expect(barcodeHistory.isError).not.toBe(true)
    const barcodePayload = parseToolTextJson(barcodeHistory) as {
      events: Array<{ action: string; actor: { name?: string } }>
      pagination: { total: number }
    }
    expect(barcodePayload.events.map((e) => e.action)).toEqual([
      'container.updated',
      'scan_move.executed',
      'import.bulk_combined',
    ])
    expect(barcodePayload.events.map((e) => e.actor.name)).toEqual([
      'Maya Chen',
      'Alex Kim',
      'Maya Chen',
    ])

    // Filter by person, studyShortCode, action, and date range
    const byPersonAndDate = await ctx.client.callTool({
      name: 'list_activity',
      arguments: {
        person: 'Alex Kim',
        studyShortCode: undefined,
        dateFrom: '2026-11-02',
        dateTo: '2026-11-04',
      },
    })
    expect(byPersonAndDate.isError).not.toBe(true)
    const alexPayload = parseToolTextJson(byPersonAndDate) as {
      events: Array<{ action: string }>
    }
    expect(alexPayload.events.map((e) => e.action)).toEqual(['scan_move.executed'])

    const byStudyAndAction = await ctx.client.callTool({
      name: 'list_activity',
      arguments: {
        studyShortCode: 'mal01',
        action: 'import.bulk_combined',
      },
    })
    expect(byStudyAndAction.isError).not.toBe(true)
    const studyPayload = parseToolTextJson(byStudyAndAction) as {
      events: Array<{ action: string }>
    }
    expect(studyPayload.events).toHaveLength(1)
    expect(plateId).toBeGreaterThan(0)
    expect(containerId).toBeGreaterThan(0)
    expect(studyId).toBeGreaterThan(0)
  })

  it('never returns security, settings, or connected_app events even for an Admin connection', async () => {
    ctx = await setupMcpTest({
      user: { email: 'admin@lab.org', name: 'Ada Admin', role: 'admin' },
      seed: async ({ db }) => {
        const allUsers = await db.select().from(users)
        const actorId = allUsers[0]?.id ?? null

        await recordActivity(db, {
          action: 'study.created',
          targetType: 'study',
          targetId: 1,
          targetLabel: 'PUB01',
          summary: { shortCode: 'PUB01', title: 'Public Study' },
          occurredAt: '2026-11-10 10:00:00',
          actor: { actorType: 'user', userId: actorId, actorName: 'Ada Admin', actorRole: 'admin', channel: 'web' },
        })
        await recordActivity(db, {
          action: 'auth.login_succeeded',
          summary: { method: 'password' },
          occurredAt: '2026-11-10 10:01:00',
          actor: { actorType: 'user', userId: actorId, actorName: 'Ada Admin', actorRole: 'admin', channel: 'web' },
        })
        await recordActivity(db, {
          action: 'setting.updated',
          targetType: 'setting',
          targetId: 'connected_apps',
          targetLabel: 'connected_apps',
          summary: { key: 'connected_apps', scope: 'system' },
          occurredAt: '2026-11-10 10:02:00',
          actor: { actorType: 'user', userId: actorId, actorName: 'Ada Admin', actorRole: 'admin', channel: 'web' },
        })
        await recordActivity(db, {
          action: 'connected_app.authorized',
          targetType: 'connected_app',
          targetId: 'app-1',
          targetLabel: 'Claude Code',
          summary: { clientId: 'c1', clientName: 'Claude Code' },
          occurredAt: '2026-11-10 10:03:00',
          actor: { actorType: 'user', userId: actorId, actorName: 'Ada Admin', actorRole: 'admin', channel: 'web' },
        })
      },
    })

    const res = await ctx.client.callTool({
      name: 'list_activity',
      arguments: {},
    })
    expect(res.isError).not.toBe(true)
    const payload = parseToolTextJson(res) as {
      events: Array<{ category: string; action: string }>
    }
    expect(payload.events).toHaveLength(1)
    expect(payload.events[0]).toMatchObject({ category: 'data', action: 'study.created' })

    // Asking for an admin-only action returns UNKNOWN_NAME and never reveals admin actions
    const secActionRes = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { action: 'auth.login_succeeded' },
    })
    expect(secActionRes.isError).toBe(true)
    const secErr = parseToolTextJson(secActionRes) as {
      error: string
      closestMatches: string[]
    }
    expect(secErr.error).toBe('UNKNOWN_NAME')
    expect(secErr.closestMatches.some((a) => a.startsWith('auth.') || a.startsWith('setting.') || a.startsWith('connected_app.'))).toBe(false)
  })

  it('resolves unknown names with closest matches and supports deactivated users and deleted barcodes', async () => {
    ctx = await setupMcpTest({
      user: { email: 'member@lab.org', name: 'Maya Chen', role: 'member' },
      seed: async ({ db }) => {
        const former = await createTestUser(db, {
          email: 'former@lab.org',
          name: 'Jordan Reed',
          role: 'member',
        })
        await db
          .update(users)
          .set({ deletedAt: '2026-11-01 00:00:00' })
          .where(eq(users.id, former.id))

        await createTestStudy(db, { title: 'Malaria Cohort', shortCode: 'MAL01' })
        const storageType = await createTestStorageType(db, { name: 'Freezer' })
        const loc = await createTestLocation(db, {
          name: 'F1',
          storageTypeId: String(storageType.id),
        })
        const cbox = await createTestCryovialBox(db, { name: 'CryoBox-Alpha', locationId: loc.id })
        const study = await createTestStudy(db, { title: 'Control Study', shortCode: 'CTL01' })
        const subject = await createTestStudySubject(db, { studyId: study.id, name: 'S1' })
        const specType = await createTestSpecimenType(db, { name: 'Plasma' })
        const spec = await createTestSpecimen(db, specType.id, { studySubjectId: subject.id })
        const container = await createTestStorageContainer(db, { specimenId: spec.id })
        await createTestCryovialTube(db, {
          containerId: container.id,
          collectionId: cbox.id,
          barcode: 'CRYO-1001',
          position: 'A01',
        })

        // Event by deactivated user on a deleted container whose barcode survives in targetLabel
        await recordActivity(db, {
          action: 'container.updated',
          targetType: 'container',
          targetId: 99999,
          targetLabel: 'OLD-DEL-77',
          summary: { changes: { comment: { from: null, to: 'last edit' } } },
          occurredAt: '2026-11-02 10:00:00',
          actor: {
            actorType: 'user',
            userId: former.id,
            actorName: former.name,
            actorRole: 'member',
            channel: 'web',
          },
        })
      },
    })

    // Unknown person -> closest match
    const badPerson = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { person: 'Maya Che' },
    })
    expect(badPerson.isError).toBe(true)
    expect(parseToolTextJson(badPerson)).toMatchObject({
      error: 'UNKNOWN_NAME',
      entity: 'person',
      closestMatches: expect.arrayContaining(['Maya Chen']),
    })

    // Unknown Study short code -> closest match
    const badStudy = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { studyShortCode: 'MAL-01' },
    })
    expect(badStudy.isError).toBe(true)
    expect(parseToolTextJson(badStudy)).toMatchObject({
      error: 'UNKNOWN_NAME',
      entity: 'study',
      closestMatches: expect.arrayContaining(['MAL01']),
    })

    // Unknown Collection -> closest match
    const badCollection = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { collectionName: 'CryoBox-Alph' },
    })
    expect(badCollection.isError).toBe(true)
    expect(parseToolTextJson(badCollection)).toMatchObject({
      error: 'UNKNOWN_NAME',
      entity: 'collection',
      closestMatches: expect.arrayContaining(['CryoBox-Alpha']),
    })

    // Unknown Container barcode -> closest match
    const badBarcode = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { containerBarcode: 'CRYO-100' },
    })
    expect(badBarcode.isError).toBe(true)
    expect(parseToolTextJson(badBarcode)).toMatchObject({
      error: 'UNKNOWN_NAME',
      entity: 'container_barcode',
      closestMatches: expect.arrayContaining(['CRYO-1001']),
    })

    // Deactivated user and deleted container barcode still resolve cleanly
    const deletedBarcodeRes = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { person: 'Jordan Reed', containerBarcode: 'OLD-DEL-77' },
    })
    expect(deletedBarcodeRes.isError).not.toBe(true)
    const deletedPayload = parseToolTextJson(deletedBarcodeRes) as {
      events: Array<{ actor: { name?: string; deactivated?: boolean }; target?: { label?: string } }>
    }
    expect(deletedPayload.events).toHaveLength(1)
    expect(deletedPayload.events[0].actor).toMatchObject({ name: 'Jordan Reed', deactivated: true })
    expect(deletedPayload.events[0].target?.label).toBe('OLD-DEL-77')
  })

  it('pages at 20 by default and caps at 50 at most', async () => {
    ctx = await setupMcpTest({
      user: { email: 'member@lab.org', name: 'Maya Chen', role: 'member' },
      seed: async ({ db }) => {
        for (let i = 1; i <= 55; i += 1) {
          await recordActivity(db, {
            action: 'location.created',
            targetType: 'location',
            targetId: i,
            targetLabel: `Loc-${String(i).padStart(2, '0')}`,
            summary: { path: `Loc-${String(i).padStart(2, '0')}` },
            occurredAt: `2026-11-10 10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
            actor: { actorType: 'system', channel: 'system' },
          })
        }
      },
    })

    // Default limit = 20
    const defaultPage = await ctx.client.callTool({
      name: 'list_activity',
      arguments: {},
    })
    expect(defaultPage.isError).not.toBe(true)
    const defaultPayload = parseToolTextJson(defaultPage) as {
      events: unknown[]
      pagination: { page: number; limit: number; total: number; totalPages: number; hasMore: boolean }
    }
    expect(defaultPayload.events).toHaveLength(20)
    expect(defaultPayload.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 55,
      totalPages: 3,
      hasMore: true,
    })

    // Max limit = 50
    const maxPage = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { limit: 50 },
    })
    expect(maxPage.isError).not.toBe(true)
    const maxPayload = parseToolTextJson(maxPage) as {
      events: unknown[]
      pagination: { limit: number; hasMore: boolean }
    }
    expect(maxPayload.events).toHaveLength(50)
    expect(maxPayload.pagination).toMatchObject({ limit: 50, hasMore: true })

    // Limit > 50 rejected by input schema
    const overMax = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { limit: 51 },
    })
    expect(overMax.isError).toBe(true)
  })

  it('documents list_activity in MCP_SERVER_INSTRUCTIONS under 4,096 characters', async () => {
    expect(MCP_SERVER_INSTRUCTIONS.length).toBeLessThan(4096)
    expect(MCP_SERVER_INSTRUCTIONS).toContain('list_activity')
    expect(MCP_SERVER_INSTRUCTIONS).toMatch(/who.*created|imported|moved/i)

    ctx = await setupMcpTest()
    expect(ctx.client.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS)
  })

  it('finds deleted Studies and Collections by recorded targetLabel and suggests them on typos (Spec low)', async () => {
    ctx = await setupMcpTest({
      user: { email: 'member@lab.org', name: 'Maya Chen', role: 'member' },
      seed: async ({ db }) => {
        const allUsers = await db.select().from(users)
        const actorId = allUsers[0]?.id ?? null
        const actor = {
          actorType: 'user' as const,
          userId: actorId,
          actorName: 'Maya Chen',
          actorRole: 'member',
          channel: 'web' as const,
        }

        // Deleted Study (no live row in study table)
        await recordActivity(db, {
          action: 'study.created',
          targetType: 'study',
          targetId: 777,
          targetLabel: 'OLD-99',
          summary: { shortCode: 'OLD-99', title: 'Retired Cohort' },
          occurredAt: '2026-11-10 09:00:00',
          actor,
        })
        await recordActivity(db, {
          action: 'import.bulk_combined',
          targetType: null,
          targetId: null,
          targetLabel: 'retired-import.csv',
          summary: {
            atomicMode: 'full_file',
            studyShortCodes: ['OLD-99'],
            subjectsCreated: 2,
            specimensCreated: 2,
            containersCreated: 2,
            fileName: 'retired-import.csv',
          },
          targets: [{ entityType: 'study', entityId: 777, relation: 'study' }],
          occurredAt: '2026-11-10 09:05:00',
          actor,
        })
        await recordActivity(db, {
          action: 'study.deleted',
          targetType: 'study',
          targetId: 777,
          targetLabel: 'OLD-99',
          summary: {
            shortCode: 'OLD-99',
            subjectsDeleted: 2,
            specimensDeleted: 2,
            containersDeleted: 2,
            destructive: true,
          },
          occurredAt: '2026-11-10 09:10:00',
          actor,
        })

        // Deleted Collection (no live row in micronix_plate table)
        await recordActivity(db, {
          action: 'collection.created',
          targetType: 'micronix_plate',
          targetId: 888,
          targetLabel: 'Plate-Gone',
          summary: { collectionType: 'micronix_plate' },
          occurredAt: '2026-11-10 10:00:00',
          actor,
        })
        await recordActivity(db, {
          action: 'scan_move.executed',
          targetType: null,
          targetId: null,
          targetLabel: null,
          summary: {
            collectionType: 'micronix_plate',
            movedCount: 4,
            sourceCollections: [{ type: 'micronix_plate', id: 888, name: 'Plate-Gone' }],
          },
          targets: [{ entityType: 'micronix_plate', entityId: 888, relation: 'source_collection' }],
          occurredAt: '2026-11-10 10:05:00',
          actor,
        })
        await recordActivity(db, {
          action: 'collection.deleted_with_contents',
          targetType: 'micronix_plate',
          targetId: 888,
          targetLabel: 'Plate-Gone',
          summary: {
            collectionType: 'micronix_plate',
            containersDeleted: 4,
            specimensDeleted: 4,
            destructive: true,
          },
          occurredAt: '2026-11-10 10:10:00',
          actor,
        })
      },
    })

    const deletedStudyRes = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { studyShortCode: 'old-99' },
    })
    expect(deletedStudyRes.isError).not.toBe(true)
    const studyPayload = parseToolTextJson(deletedStudyRes) as {
      events: Array<{ action: string }>
    }
    expect(studyPayload.events.map((e) => e.action)).toEqual([
      'study.deleted',
      'import.bulk_combined',
      'study.created',
    ])

    const deletedCollRes = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { collectionName: 'plate-gone' },
    })
    expect(deletedCollRes.isError).not.toBe(true)
    const collPayload = parseToolTextJson(deletedCollRes) as {
      events: Array<{ action: string }>
    }
    expect(collPayload.events.map((e) => e.action)).toEqual([
      'collection.deleted_with_contents',
      'scan_move.executed',
      'collection.created',
    ])

    // Typos still fail with UNKNOWN_NAME and suggest the historical deleted names
    const typoStudy = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { studyShortCode: 'OLD-98' },
    })
    expect(typoStudy.isError).toBe(true)
    expect((parseToolTextJson(typoStudy) as { closestMatches: string[] }).closestMatches).toContain('OLD-99')

    const typoColl = await ctx.client.callTool({
      name: 'list_activity',
      arguments: { collectionName: 'Plate-Gon' },
    })
    expect(typoColl.isError).toBe(true)
    expect((parseToolTextJson(typoColl) as { closestMatches: string[] }).closestMatches).toContain('Plate-Gone')
  })
})
