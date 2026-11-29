import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database } from '../../../db/client'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createTestLocation,
  createTestSpecimenType,
  createTestStorageType,
  createTestStudy,
  createTestTag,
} from '../../../__tests__/helpers/factories'
import {
  UnknownNameError,
  resolveLocationByPath,
  resolveSpecimenTypeByName,
  resolveSpecimenTypesByName,
  resolveStudyByShortCode,
  resolveTagByName,
  resolveTagsByName,
} from '../name-resolvers'

describe('MCP name resolvers', () => {
  let db: Database
  let sqlite: SQLiteDatabase

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  describe('resolveStudyByShortCode', () => {
    it('resolves Study short code case-insensitively and ignores surrounding whitespace', async () => {
      const created = await createTestStudy(db, {
        shortCode: 'MAL01',
        title: 'Malaria Cohort 2026',
        leadPerson: 'Dr. Rivera',
      })

      expect(await resolveStudyByShortCode(db, 'MAL01')).toEqual({
        id: created.id,
        shortCode: 'MAL01',
        title: 'Malaria Cohort 2026',
      })
      expect(await resolveStudyByShortCode(db, ' mal01 ')).toEqual({
        id: created.id,
        shortCode: 'MAL01',
        title: 'Malaria Cohort 2026',
      })
    })

    it('throws UnknownNameError with closest matches and MCP tool result shape when not found', async () => {
      await createTestStudy(db, { shortCode: 'MAL01', title: 'Malaria 1' })
      await createTestStudy(db, { shortCode: 'MAL02', title: 'Malaria 2' })
      await createTestStudy(db, { shortCode: 'COV99', title: 'Covid 99' })

      let caught: unknown
      try {
        await resolveStudyByShortCode(db, 'MAL-01')
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(UnknownNameError)
      const error = caught as UnknownNameError
      expect(error.entity).toBe('study')
      expect(error.input).toBe('MAL-01')
      expect(error.closestMatches[0]).toBe('MAL01')
      expect(error.message).toContain('MAL-01')
      expect(error.message).toContain('MAL01')

      const toolResult = error.toToolResult()
      expect(toolResult.isError).toBe(true)
      const text = (toolResult.content[0] as { type: string; text: string }).text
      expect(JSON.parse(text)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'study',
        input: 'MAL-01',
        closestMatches: expect.arrayContaining(['MAL01']),
      })
    })
  })

  describe('resolveSpecimenTypeByName', () => {
    it('resolves specimen type name case-insensitively and resolves batches', async () => {
      const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
      const dbs = await createTestSpecimenType(db, { name: 'DBS' })

      expect(await resolveSpecimenTypeByName(db, 'plasma')).toEqual({
        id: plasma.id,
        name: 'Plasma',
      })
      expect(await resolveSpecimenTypesByName(db, ['DBS', 'plasma'])).toEqual([
        { id: dbs.id, name: 'DBS' },
        { id: plasma.id, name: 'Plasma' },
      ])
    })

    it('throws UnknownNameError with closest matches for a misspelled specimen type', async () => {
      await createTestSpecimenType(db, { name: 'Plasma' })
      await createTestSpecimenType(db, { name: 'Whole Blood' })
      await createTestSpecimenType(db, { name: 'DBS' })

      let caught: unknown
      try {
        await resolveSpecimenTypeByName(db, 'Plasna')
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(UnknownNameError)
      const error = caught as UnknownNameError
      expect(error.entity).toBe('specimen_type')
      expect(error.input).toBe('Plasna')
      expect(error.closestMatches[0]).toBe('Plasma')
    })
  })

  describe('resolveTagByName', () => {
    it('resolves Tag name case-insensitively and resolves batches', async () => {
      const qc = await createTestTag(db, { name: 'QC' })
      const hold = await createTestTag(db, { name: 'Hold' })

      expect(await resolveTagByName(db, 'qc')).toEqual({ id: qc.id, name: 'QC' })
      expect(await resolveTagsByName(db, ['hold', 'QC'])).toEqual([
        { id: hold.id, name: 'Hold' },
        { id: qc.id, name: 'QC' },
      ])
    })

    it('throws UnknownNameError with closest matches for an unknown Tag', async () => {
      await createTestTag(db, { name: 'Priority' })
      await createTestTag(db, { name: 'Hold' })

      let caught: unknown
      try {
        await resolveTagByName(db, 'Priorty')
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(UnknownNameError)
      const error = caught as UnknownNameError
      expect(error.entity).toBe('tag')
      expect(error.input).toBe('Priorty')
      expect(error.closestMatches[0]).toBe('Priority')
    })
  })

  describe('resolveLocationByPath', () => {
    it('resolves canonical, ASCII-arrow, and slash Location paths even when child path column is unmaterialized', async () => {
      const st = await createTestStorageType(db, { name: '-80C Freezer' })
      const freezer = await createTestLocation(db, {
        name: 'Freezer 1',
        storageTypeId: String(st.id),
        canContainCollections: false,
      })
      // Deliberately omit `path` so factory stores only 'Shelf A' — resolver derives full path from parentId
      const shelf = await createTestLocation(db, {
        name: 'Shelf A',
        parentId: freezer.id,
        canContainCollections: true,
      })

      for (const variant of [
        'Freezer 1 → Shelf A',
        'Freezer 1 -> Shelf A',
        'Freezer 1 / Shelf A',
        'freezer 1 -> shelf a',
      ]) {
        expect(await resolveLocationByPath(db, variant)).toEqual({
          id: shelf.id,
          name: 'Shelf A',
          path: 'Freezer 1 → Shelf A',
          parentId: freezer.id,
          canContainCollections: true,
        })
      }
    })

    it('throws UnknownNameError with canonical closest Location paths when not found', async () => {
      const st = await createTestStorageType(db, { name: '-80C Freezer' })
      const freezer = await createTestLocation(db, {
        name: 'Freezer 1',
        storageTypeId: String(st.id),
        canContainCollections: false,
      })
      await createTestLocation(db, {
        name: 'Shelf A',
        parentId: freezer.id,
        canContainCollections: true,
      })
      await createTestLocation(db, {
        name: 'Shelf B',
        parentId: freezer.id,
        canContainCollections: true,
      })

      let caught: unknown
      try {
        await resolveLocationByPath(db, 'Freezer 1 -> Shelf Z')
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(UnknownNameError)
      const error = caught as UnknownNameError
      expect(error.entity).toBe('location')
      expect(error.input).toBe('Freezer 1 -> Shelf Z')
      expect(error.closestMatches).toEqual(
        expect.arrayContaining(['Freezer 1 → Shelf A', 'Freezer 1 → Shelf B']),
      )
    })
  })
})
