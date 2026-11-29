import { asc, eq } from 'drizzle-orm'
import type { Database } from '../db/client'
import {
  containerTypeUnit,
  specimenType,
  specimenTypeContainerType,
  storageType,
  tag,
  unit,
} from '../db/schema'
import type { ContainerType } from './container-creation'
import { getContainerDefaults } from './settings'

export const REFERENCE_CONTAINER_TYPES: readonly ContainerType[] = [
  'micronix_tube',
  'cryovial_tube',
  'paper',
  'static_well',
] as const

export interface ReferenceUnit {
  id: number
  symbol: string
  name: string
  category: string
}

export interface ReferenceSpecimenType {
  id: number
  name: string
  allowedContainerTypes: ContainerType[]
}

export interface ReferenceTag {
  id: number
  name: string
}

export interface ReferenceStorageType {
  id: number
  name: string
  description?: string
}

export interface ReferenceContainerTypeInfo {
  type: ContainerType
  allowedUnits: ReferenceUnit[]
  defaultUnit?: string
  defaultTotalQuantity?: number
  defaultRemainingQuantity?: number
}

export interface ReferenceDataCatalog {
  specimenTypes: ReferenceSpecimenType[]
  units: ReferenceUnit[]
  tags: ReferenceTag[]
  storageTypes: ReferenceStorageType[]
  containerTypes: ReferenceContainerTypeInfo[]
}

/**
 * List allowed units for a single container type.
 * Shared by `GET /api/settings/container-types/:containerType/units`, its alias, and MCP reference-data tools.
 */
export async function listAllowedUnitsForContainerType(
  database: Database,
  containerType: ContainerType,
): Promise<ReferenceUnit[]> {
  return database
    .select({
      id: unit.id,
      symbol: unit.symbol,
      name: unit.name,
      category: unit.category,
    })
    .from(containerTypeUnit)
    .innerJoin(unit, eq(containerTypeUnit.unitId, unit.id))
    .where(eq(containerTypeUnit.containerType, containerType))
    .orderBy(asc(unit.symbol))
}

/**
 * List allowed container types for a single specimen type.
 * Shared by `GET /api/specimen-types/:id/container-types` and MCP reference-data tools.
 */
export async function listAllowedContainerTypesForSpecimenType(
  database: Database,
  specimenTypeId: number,
): Promise<ContainerType[]> {
  const rows = await database
    .select({ containerType: specimenTypeContainerType.containerType })
    .from(specimenTypeContainerType)
    .where(eq(specimenTypeContainerType.specimenTypeId, specimenTypeId))
  return rows.map((row) => row.containerType as ContainerType)
}

/**
 * Read the full Reference data catalog: specimen types (with allowed container types),
 * units, Tags, storage types, and container types with their allowed and default units.
 */
export async function getReferenceDataCatalog(database: Database): Promise<ReferenceDataCatalog> {
  const [
    specimenTypeRows,
    specimenTypeContainerRows,
    unitRows,
    tagRows,
    storageTypeRows,
    containerTypeUnitRows,
    containerDefaults,
  ] = await Promise.all([
    database
      .select({ id: specimenType.id, name: specimenType.name })
      .from(specimenType)
      .orderBy(asc(specimenType.name)),
    database
      .select({
        specimenTypeId: specimenTypeContainerType.specimenTypeId,
        containerType: specimenTypeContainerType.containerType,
      })
      .from(specimenTypeContainerType),
    database
      .select({ id: unit.id, symbol: unit.symbol, name: unit.name, category: unit.category })
      .from(unit)
      .orderBy(asc(unit.symbol)),
    database.select({ id: tag.id, name: tag.name }).from(tag).orderBy(asc(tag.name)),
    database
      .select({
        id: storageType.id,
        name: storageType.name,
        description: storageType.description,
      })
      .from(storageType)
      .orderBy(asc(storageType.name)),
    database
      .select({
        containerType: containerTypeUnit.containerType,
        id: unit.id,
        symbol: unit.symbol,
        name: unit.name,
        category: unit.category,
      })
      .from(containerTypeUnit)
      .innerJoin(unit, eq(containerTypeUnit.unitId, unit.id))
      .orderBy(asc(unit.symbol)),
    getContainerDefaults(database),
  ])

  const containerTypesBySpecimenType = new Map<number, ContainerType[]>()
  for (const row of specimenTypeContainerRows) {
    const list = containerTypesBySpecimenType.get(row.specimenTypeId) ?? []
    list.push(row.containerType as ContainerType)
    containerTypesBySpecimenType.set(row.specimenTypeId, list)
  }

  const allowedUnitsByContainerType = new Map<ContainerType, ReferenceUnit[]>()
  for (const row of containerTypeUnitRows) {
    const ct = row.containerType as ContainerType
    const list = allowedUnitsByContainerType.get(ct) ?? []
    list.push({ id: row.id, symbol: row.symbol, name: row.name, category: row.category })
    allowedUnitsByContainerType.set(ct, list)
  }

  const specimenTypes: ReferenceSpecimenType[] = specimenTypeRows.map((row) => ({
    id: row.id,
    name: row.name,
    allowedContainerTypes: (containerTypesBySpecimenType.get(row.id) ?? []).sort(),
  }))

  const storageTypes: ReferenceStorageType[] = storageTypeRows.map((row) => ({
    id: row.id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
  }))

  const containerTypes: ReferenceContainerTypeInfo[] = REFERENCE_CONTAINER_TYPES.map((type) => {
    const defaults = containerDefaults?.[type]
    return {
      type,
      allowedUnits: allowedUnitsByContainerType.get(type) ?? [],
      ...(defaults?.defaultUnitSymbol ? { defaultUnit: defaults.defaultUnitSymbol } : {}),
      ...(defaults?.totalQuantity !== undefined
        ? { defaultTotalQuantity: defaults.totalQuantity }
        : {}),
      ...(defaults?.remainingQuantity !== undefined
        ? { defaultRemainingQuantity: defaults.remainingQuantity }
        : {}),
    }
  })

  return {
    specimenTypes,
    units: unitRows,
    tags: tagRows,
    storageTypes,
    containerTypes,
  }
}
