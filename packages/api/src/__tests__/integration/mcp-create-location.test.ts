import { describe, it, expect, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { location, users } from '../../db/schema'
import { createTestLocation, createTestStorageType } from '../helpers/factories'
import { createTestUser } from '../helpers/auth-helpers'
import { setupMcpTest, type McpTestContext } from '../helpers/mcp-test-client'

function getToolText(result: { content?: unknown }): string {
  const blocks = result.content as Array<{ type: string; text?: string }>
  const textBlock = blocks.find((b) => b.type === 'text')
  expect(textBlock?.text).toBeDefined()
  return textBlock!.text!
}

function parseToolJson(result: { content?: unknown }): Record<string, unknown> {
  return JSON.parse(getToolText(result)) as Record<string, unknown>
}

describe('MCP create_location tool', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  describe('tool discovery, forced permission prompt metadata, and role gating', () => {
    it('lists create_location with anthropic/requiresUserInteraction metadata for member and admin, and hides and blocks it for viewer', async () => {
      ctx = await setupMcpTest({
        user: { email: 'member@lab.org', name: 'Member', role: 'member' },
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Freezer' })
        },
      })

      const adminUser = await createTestUser(ctx.db, {
        email: 'admin@lab.org',
        name: 'Admin',
        password: 'password123',
        role: 'admin',
      })
      const viewerUser = await createTestUser(ctx.db, {
        email: 'viewer@lab.org',
        name: 'Viewer',
        password: 'password123',
        role: 'viewer',
      })

      const adminConn = await ctx.connectAs(adminUser.id)
      const viewerConn = await ctx.connectAs(viewerUser.id)

      // Member sees create_location with forced user-interaction metadata
      const memberTools = await ctx.client.listTools()
      const memberTool = memberTools.tools.find((t) => t.name === 'create_location')
      expect(memberTool).toBeDefined()
      expect(memberTool?._meta).toEqual({
        'anthropic/requiresUserInteraction': true,
      })

      // Admin also sees create_location with the same metadata
      const adminTools = await adminConn.client.listTools()
      const adminTool = adminTools.tools.find((t) => t.name === 'create_location')
      expect(adminTool).toBeDefined()
      expect(adminTool?._meta).toEqual({
        'anthropic/requiresUserInteraction': true,
      })

      // Viewer does NOT see create_location and cannot call it
      const viewerTools = await viewerConn.client.listTools()
      expect(viewerTools.tools.map((t) => t.name)).not.toContain('create_location')

      let viewerCallFailed = false
      try {
        const res = await viewerConn.client.callTool({
          name: 'create_location',
          arguments: {
            path: 'New Freezer',
            storageType: 'Freezer',
            canContainCollections: true,
          },
        })
        viewerCallFailed = res.isError === true
      } catch {
        viewerCallFailed = true
      }
      expect(viewerCallFailed).toBe(true)

      const allLocations = await ctx.db.select().from(location)
      expect(allLocations).toHaveLength(0)
    })
  })

  describe('creating missing levels along a path', () => {
    it('creates the missing two levels of a four-level path and leaves the existing two completely unchanged', async () => {
      ctx = await setupMcpTest({
        user: { email: 'member@lab.org', name: 'Member', role: 'member' },
      })

      const originalOwner = await createTestUser(ctx.db, {
        email: 'owner@lab.org',
        name: 'Original Owner',
        password: 'password123',
        role: 'admin',
      })
      const freezerType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const root = await createTestLocation(ctx.db, {
        name: 'Freezer 1',
        storageTypeId: String(freezerType.id),
        description: 'Main -80',
        canContainCollections: false,
        path: 'Freezer 1',
        createdBy: originalOwner.id,
      })
      const shelf = await createTestLocation(ctx.db, {
        name: 'Shelf A',
        parentId: root.id,
        description: 'Top shelf',
        canContainCollections: true,
        path: 'Freezer 1 → Shelf A',
        createdBy: originalOwner.id,
      })

      const rootBefore = await ctx.db.select().from(location).where(eq(location.id, root.id)).get()
      const shelfBefore = await ctx.db.select().from(location).where(eq(location.id, shelf.id)).get()

      const res = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: 'Freezer 1 → Shelf A → Rack 2 → Box 1',
          canContainCollections: true,
          description: 'DBS bags box',
        },
      })

      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res) as {
        location: { id: number; parentId?: number; name: string; path: string; canContainCollections: boolean; storageType?: string }
        created: Array<{ id: number; parentId?: number; name: string; path: string; canContainCollections: boolean; storageType?: string }>
        existing: Array<{ id: number; parentId?: number; name: string; path: string; canContainCollections: boolean; storageType?: string }>
      }

      expect(res.structuredContent).toEqual(payload)

      expect(payload.existing).toEqual([
        {
          id: root.id,
          name: 'Freezer 1',
          path: 'Freezer 1',
          canContainCollections: false,
          storageType: 'Freezer',
        },
        {
          id: shelf.id,
          parentId: root.id,
          name: 'Shelf A',
          path: 'Freezer 1 → Shelf A',
          canContainCollections: true,
        },
      ])

      expect(payload.created).toHaveLength(2)
      const [createdRack, createdBox] = payload.created
      expect(createdRack).toMatchObject({
        parentId: shelf.id,
        name: 'Rack 2',
        path: 'Freezer 1 → Shelf A → Rack 2',
        canContainCollections: false,
      })
      expect(createdRack.storageType).toBeUndefined()
      expect(createdBox).toMatchObject({
        parentId: createdRack.id,
        name: 'Box 1',
        path: 'Freezer 1 → Shelf A → Rack 2 → Box 1',
        canContainCollections: true,
      })
      expect(createdBox.storageType).toBeUndefined()
      expect(payload.location).toEqual(createdBox)

      // Existing two levels must be completely unchanged in the database
      const rootAfter = await ctx.db.select().from(location).where(eq(location.id, root.id)).get()
      const shelfAfter = await ctx.db.select().from(location).where(eq(location.id, shelf.id)).get()
      expect(rootAfter).toEqual(rootBefore)
      expect(shelfAfter).toEqual(shelfBefore)

      // Newly created levels record the connected member as creator and have proper fields
      const rackRow = await ctx.db.select().from(location).where(eq(location.id, createdRack.id)).get()
      const boxRow = await ctx.db.select().from(location).where(eq(location.id, createdBox.id)).get()
      expect(rackRow).toMatchObject({
        parentId: shelf.id,
        name: 'Rack 2',
        storageTypeId: null,
        description: null,
        canContainCollections: false,
        path: 'Freezer 1 → Shelf A → Rack 2',
        createdBy: ctx.user.id,
        updatedBy: ctx.user.id,
      })
      expect(boxRow).toMatchObject({
        parentId: createdRack.id,
        name: 'Box 1',
        storageTypeId: null,
        description: 'DBS bags box',
        canContainCollections: true,
        path: 'Freezer 1 → Shelf A → Rack 2 → Box 1',
        createdBy: ctx.user.id,
        updatedBy: ctx.user.id,
      })
    })

    it('creates a brand-new root and descendant levels when given a valid storageType (case-insensitive)', async () => {
      ctx = await setupMcpTest({
        user: { email: 'member@lab.org', name: 'Member', role: 'member' },
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Freezer' })
          await createTestStorageType(db, { name: 'Room' })
        },
      })

      const res = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: 'Room 325 -> Bench 2 -> Cardboard Box A',
          storageType: 'room',
          canContainCollections: true,
        },
      })

      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res) as {
        location: { id: number; name: string; path: string; canContainCollections: boolean; storageType?: string }
        created: Array<{ id: number; name: string; path: string; canContainCollections: boolean; storageType?: string }>
        existing: unknown[]
      }

      expect(payload.existing).toEqual([])
      expect(payload.created).toHaveLength(3)
      expect(payload.created[0]).toMatchObject({
        name: 'Room 325',
        path: 'Room 325',
        canContainCollections: false,
        storageType: 'Room',
      })
      expect(payload.created[1]).toMatchObject({
        name: 'Bench 2',
        path: 'Room 325 → Bench 2',
        canContainCollections: false,
      })
      expect(payload.created[2]).toMatchObject({
        name: 'Cardboard Box A',
        path: 'Room 325 → Bench 2 → Cardboard Box A',
        canContainCollections: true,
      })
      expect(payload.location).toEqual(payload.created[2])

      const allLocations = await ctx.db.select().from(location)
      expect(allLocations).toHaveLength(3)
    })

    it('never marks a new root external, even when the request asks for it (#185: admin only)', async () => {
      ctx = await setupMcpTest({
        user: { email: 'admin@lab.org', name: 'Admin', role: 'admin' },
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Room' })
        },
      })

      const res = await ctx.client.callTool({
        name: 'create_location',
        arguments: { path: 'Collaborator Lab', storageType: 'Room', isExternal: true },
      })

      expect(res.isError).not.toBe(true)
      const [root] = await ctx.db.select().from(location).where(eq(location.name, 'Collaborator Lab'))
      expect(root).toMatchObject({ parentId: null, isExternal: false })
    })

    it('defaults canContainCollections to false when omitted', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Room' })
        },
      })

      const res = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: 'Room 101 > Shelf B',
          storageType: 'Room',
        },
      })

      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res) as {
        location: { canContainCollections: boolean; path: string }
        created: Array<{ canContainCollections: boolean }>
      }
      expect(payload.location.path).toBe('Room 101 → Shelf B')
      expect(payload.location.canContainCollections).toBe(false)
      expect(payload.created.every((l) => l.canContainCollections === false)).toBe(true)
    })

    it('accepts "/" as a path separator and normalizes the stored path to " → "', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Room' })
        },
      })

      const res = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: 'Room 200 / Bench 1 / Tray A',
          storageType: 'Room',
          canContainCollections: true,
        },
      })

      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res) as {
        location: { name: string; path: string; canContainCollections: boolean }
        created: Array<{ name: string; path: string }>
      }
      expect(payload.location.name).toBe('Tray A')
      expect(payload.location.path).toBe('Room 200 → Bench 1 → Tray A')
      expect(payload.location.canContainCollections).toBe(true)
      expect(payload.created.map((l) => l.path)).toEqual([
        'Room 200',
        'Room 200 → Bench 1',
        'Room 200 → Bench 1 → Tray A',
      ])
    })

    it('leaves all levels untouched and returns created: [] when the full path already exists', async () => {
      ctx = await setupMcpTest()
      const roomType = await createTestStorageType(ctx.db, { name: 'Room' })
      const freezerType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const root = await createTestLocation(ctx.db, {
        name: 'Room 325',
        storageTypeId: String(roomType.id),
        description: 'Existing room',
        canContainCollections: false,
        path: 'Room 325',
      })
      const bench = await createTestLocation(ctx.db, {
        name: 'Bench 1',
        parentId: root.id,
        description: 'Existing bench',
        canContainCollections: false,
        path: 'Room 325 → Bench 1',
      })

      const rootBefore = await ctx.db.select().from(location).where(eq(location.id, root.id)).get()
      const benchBefore = await ctx.db.select().from(location).where(eq(location.id, bench.id)).get()

      const res = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: 'Room 325 → Bench 1',
          canContainCollections: true,
          storageType: freezerType.name,
          description: 'Attempted overwrite',
        },
      })

      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res) as {
        location: { id: number; canContainCollections: boolean }
        created: unknown[]
        existing: Array<{ id: number }>
      }
      expect(payload.created).toEqual([])
      expect(payload.existing.map((l) => l.id)).toEqual([root.id, bench.id])
      expect(payload.location.id).toBe(bench.id)
      expect(payload.location.canContainCollections).toBe(false)

      expect(await ctx.db.select().from(location).where(eq(location.id, root.id)).get()).toEqual(rootBefore)
      expect(await ctx.db.select().from(location).where(eq(location.id, bench.id)).get()).toEqual(benchBefore)
    })
  })

  describe('refusals, validation, and transaction atomicity', () => {
    it('refuses a new root without a storage type and creates nothing', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Freezer' })
          await createTestStorageType(db, { name: 'Room' })
        },
      })

      const res = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: 'New Freezer → Shelf 1',
          canContainCollections: true,
        },
      })

      expect(res.isError).toBe(true)
      const message = getToolText(res)
      expect(message).toContain('Storage type is required')
      expect(message).toContain('Freezer')
      expect(message).toContain('Room')

      expect(await ctx.db.select().from(location)).toHaveLength(0)
    })

    it('refuses a new root with an unknown storage type and suggests the closest matches', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Freezer' })
          await createTestStorageType(db, { name: 'Refrigerator' })
          await createTestStorageType(db, { name: 'Room' })
        },
      })

      const res = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: 'New Freezer → Shelf 1',
          storageType: 'Frezzer',
          canContainCollections: true,
        },
      })

      expect(res.isError).toBe(true)
      const errPayload = parseToolJson(res) as {
        error: string
        entity: string
        input: string
        message: string
        closestMatches: string[]
      }
      expect(errPayload).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'storage_type',
        input: 'Frezzer',
        closestMatches: expect.arrayContaining(['Freezer']),
      })
      expect(errPayload.message).toContain('Unknown storage type "Frezzer"')
      expect(errPayload.message).toContain('Closest matches:')
      expect(errPayload.message).toContain('Freezer')

      expect(await ctx.db.select().from(location)).toHaveLength(0)
    })

    it('refuses paths exceeding MAX_LOCATION_PATH_DEPTH before inserting anything (A9)', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Freezer' })
        },
      })

      // 21 levels exceeds MAX_LOCATION_PATH_DEPTH (20) -> refused with nothing inserted
      const tooDeepPath = Array.from({ length: 21 }, (_, i) => `Level ${i + 1}`).join(' → ')
      const tooDeepRes = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: tooDeepPath,
          storageType: 'Freezer',
          canContainCollections: true,
        },
      })
      expect(tooDeepRes.isError).toBe(true)
      expect(getToolText(tooDeepRes)).toMatch(/20|depth|levels/i)
      expect(await ctx.db.select().from(location)).toHaveLength(0)

      // Exactly 20 levels succeeds and every row has a non-null materialized path
      const maxPath = Array.from({ length: 20 }, (_, i) => `Level ${i + 1}`).join(' → ')
      const okRes = await ctx.client.callTool({
        name: 'create_location',
        arguments: {
          path: maxPath,
          storageType: 'Freezer',
          canContainCollections: true,
        },
      })
      expect(okRes.isError).not.toBe(true)
      const allRows = await ctx.db.select().from(location)
      expect(allRows).toHaveLength(20)
      expect(allRows.every((r) => r.path !== null)).toBe(true)

      // Adding a 21st level under the 20th via createLocation directly also throws ValidationError
      const leaf = allRows.find((r) => r.name === 'Level 20')!
      const { createLocation } = await import('../../lib/location-creation')
      const { ValidationError } = await import('../../lib/error-handler')
      await expect(
        createLocation(ctx.db, {
          parentId: leaf.id,
          name: 'Level 21',
        }),
      ).rejects.toThrow(ValidationError)
      expect(await ctx.db.select().from(location)).toHaveLength(20)
    })

    it('refuses empty or malformed paths and creates nothing', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Freezer' })
        },
      })

      for (const badPath of ['', '   ', 'Freezer 1 → → Shelf A', 'Freezer 1 →', '→ Shelf A']) {
        const res = await ctx.client.callTool({
          name: 'create_location',
          arguments: {
            path: badPath,
            storageType: 'Freezer',
          },
        })
        expect(res.isError).toBe(true)
      }

      expect(await ctx.db.select().from(location)).toHaveLength(0)
    })

    it('rolls back earlier new levels in the same transaction when a later level fails', async () => {
      ctx = await setupMcpTest()
      const freezerType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const root = await createTestLocation(ctx.db, {
        name: 'Freezer 1',
        storageTypeId: String(freezerType.id),
        path: 'Freezer 1',
      })
      const shelf = await createTestLocation(ctx.db, {
        name: 'Shelf A',
        parentId: root.id,
        path: 'Freezer 1 → Shelf A',
      })

      // Abort the 4th-level insert inside SQLite to prove the 3rd-level insert rolls back too.
      ctx.sqlite.exec(`
        CREATE TRIGGER abort_fourth_level
        BEFORE INSERT ON location
        WHEN NEW.name = 'Broken Box'
        BEGIN
          SELECT RAISE(ABORT, 'simulated failure on fourth level');
        END;
      `)

      let failed = false
      try {
        const res = await ctx.client.callTool({
          name: 'create_location',
          arguments: {
            path: 'Freezer 1 → Shelf A → Rack 9 → Broken Box',
            canContainCollections: true,
          },
        })
        failed = res.isError === true
      } catch {
        failed = true
      }

      expect(failed).toBe(true)

      // Only the pre-existing two levels should remain; Rack 9 must have rolled back.
      const remaining = await ctx.db.select().from(location)
      expect(remaining.map((r) => r.id).sort((a, b) => a - b)).toEqual(
        [root.id, shelf.id].sort((a, b) => a - b),
      )
    })

    it('hides and blocks create_location immediately after a member is demoted to viewer', async () => {
      ctx = await setupMcpTest({
        user: { email: 'staff@lab.org', name: 'Staff', role: 'member' },
        seed: async ({ db }) => {
          await createTestStorageType(db, { name: 'Freezer' })
        },
      })

      const toolsBefore = await ctx.client.listTools()
      expect(toolsBefore.tools.map((t) => t.name)).toContain('create_location')

      await ctx.db.update(users).set({ role: 'viewer' }).where(eq(users.id, ctx.user.id))

      const toolsAfter = await ctx.client.listTools()
      expect(toolsAfter.tools.map((t) => t.name)).not.toContain('create_location')

      let failed = false
      try {
        const res = await ctx.client.callTool({
          name: 'create_location',
          arguments: { path: 'After Demotion', storageType: 'Freezer' },
        })
        failed = res.isError === true
      } catch {
        failed = true
      }
      expect(failed).toBe(true)
      expect(await ctx.db.select().from(location)).toHaveLength(0)
    })
  })
})
