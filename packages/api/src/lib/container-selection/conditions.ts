import { count, gte, inArray, isNotNull, isNull, not, or, sql, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import {
  bag,
  box,
  cryovialBox,
  cryovialTube,
  location,
  micronixPlate,
  micronixTube,
  paper,
  sheet,
  specimen,
  staticWell,
  storageContainer,
  storageContainerTag,
} from '../../db/schema'
import type { ContainerSubtype } from '../container-placement'
import { dateToUpperBound, isCalendarDate } from '../sql-helpers'
import type { ContainerSelectionFilters, CustodyStatus, DateRange, SpecimenSourceType } from './types'

/**
 * A Container's type, from the subtype table holding it, in the precedence
 * `resolveContainerPlacements` uses. 'unknown' when no subtype table holds it.
 */
export const containerTypeSql = sql<ContainerSubtype>`CASE
  WHEN EXISTS (SELECT 1 FROM ${micronixTube} WHERE ${micronixTube.id} = ${storageContainer.id}) THEN 'micronix_tube'
  WHEN EXISTS (SELECT 1 FROM ${cryovialTube} WHERE ${cryovialTube.id} = ${storageContainer.id}) THEN 'cryovial_tube'
  WHEN EXISTS (SELECT 1 FROM ${paper} WHERE ${paper.id} = ${storageContainer.id}) THEN 'paper'
  WHEN EXISTS (SELECT 1 FROM ${staticWell} WHERE ${staticWell.id} = ${storageContainer.id}) THEN 'static_well'
  ELSE 'unknown'
END`

/** Conditions for an inclusive date range on a date or timestamp column. */
export function dateRangeConditions(column: SQLiteColumn, range: DateRange | undefined): SQL[] {
  return [
    ...(range?.from ? [gte(column, range.from)] : []),
    ...(range?.to ? [dateToUpperBound(column, range.to)] : []),
  ]
}

/**
 * Conditions for an inclusive range on the Specimen collection date. A bound also excludes a
 * collection date that is not a real YYYY-MM-DD date (see `isCalendarDate`).
 */
export function collectionDateConditions(range: DateRange | undefined): SQL[] {
  const conditions = dateRangeConditions(specimen.collectionDate, range)
  return conditions.length > 0 ? [...conditions, isCalendarDate(specimen.collectionDate)] : []
}

/** Specimens of the given source type; undefined, every Specimen. */
export function sourceTypeCondition(sourceType: SpecimenSourceType | undefined): SQL | undefined {
  if (sourceType === undefined) return undefined
  const sources: Record<SpecimenSourceType, SQL> = {
    subject: isNotNull(specimen.studySubjectId),
    control: isNotNull(specimen.controlBatchId),
  }
  return sources[sourceType]
}

/**
 * Conditions on the Specimen row other than its collection date, which depends on the
 * selection: specimen types and Specimen created.
 */
export function specimenFilterConditions(filters: ContainerSelectionFilters): SQL[] {
  const conditions: SQL[] = []
  if (filters.specimenTypeIds && filters.specimenTypeIds.length > 0) {
    conditions.push(inArray(specimen.specimenTypeId, [...new Set(filters.specimenTypeIds)]))
  }
  conditions.push(...dateRangeConditions(specimen.created, filters.specimenCreated))
  return conditions
}

/**
 * Container-level filters: Container created, container types, Tags and Location. With any
 * of them set, only Specimens with a matching Container are selected.
 */
export function containerFilterConditions(filters: ContainerSelectionFilters): SQL[] {
  const conditions = [...dateRangeConditions(storageContainer.created, filters.containerCreated)]
  if (filters.containerTypes) {
    conditions.push(
      filters.containerTypes.length > 0 ? inArray(containerTypeSql, [...new Set(filters.containerTypes)]) : sql`0`,
    )
  }
  const tags = containerHasAllTags(filters.tagIds ?? [])
  if (tags) conditions.push(tags)
  if (filters.locationId !== undefined) conditions.push(containerAtLocation(filters.locationId))
  return conditions
}

/**
 * Containers stored in a Location or any Location under it: tubes and static wells on
 * micronix plates, tubes in cryovial boxes, and papers on sheets in boxes or bags there. A
 * condition on `storage_container`, so a caller can page and count in SQL.
 */
export function containerAtLocation(locationId: number): SQL {
  return sql`${storageContainer.id} IN (${containerIdsUnderLocations(
    sql`SELECT ${location.id} FROM ${location} WHERE ${location.id} = ${locationId}`,
  )})`
}

/**
 * Containers whose Collection sits under an External Location (#185): a root Location with
 * `is_external` set, or any Location under one. Only a root Location holds the flag, so a
 * child Location flagged directly does not count.
 */
export function containerOffSite(): SQL {
  return sql`${storageContainer.id} IN (${containerIdsUnderLocations(
    sql`SELECT ${location.id} FROM ${location} WHERE ${location.parentId} IS NULL AND ${location.isExternal} = 1`,
  )})`
}

/**
 * The ids of Containers stored in the given Locations or any Location under them, for use in
 * an `IN (...)` subquery. `roots` selects the starting Location ids.
 */
function containerIdsUnderLocations(roots: SQL): SQL {
  const here = sql`SELECT id FROM selected_location`
  return sql`WITH RECURSIVE selected_location(id) AS (
      ${roots}
      UNION
      SELECT child.id FROM ${location} AS child JOIN selected_location ON child.parent_id = selected_location.id
    )
    SELECT ${micronixTube.id} FROM ${micronixTube}
      JOIN ${micronixPlate} ON ${micronixPlate.id} = ${micronixTube.collectionId}
      WHERE ${micronixPlate.locationId} IN (${here})
    UNION ALL
    SELECT ${staticWell.id} FROM ${staticWell}
      JOIN ${micronixPlate} ON ${micronixPlate.id} = ${staticWell.collectionId}
      WHERE ${micronixPlate.locationId} IN (${here})
    UNION ALL
    SELECT ${cryovialTube.id} FROM ${cryovialTube}
      JOIN ${cryovialBox} ON ${cryovialBox.id} = ${cryovialTube.collectionId}
      WHERE ${cryovialBox.locationId} IN (${here})
    UNION ALL
    SELECT ${paper.id} FROM ${paper}
      JOIN ${sheet} ON ${sheet.id} = ${paper.sheetId}
      LEFT JOIN ${box} ON ${box.id} = ${sheet.boxId}
      LEFT JOIN ${bag} ON ${bag.id} = ${sheet.bagId}
      WHERE coalesce(${box.locationId}, ${bag.locationId}) IN (${here})`
}

/**
 * The Tag rule (ADR 0011): a Container matches when it carries every selected Tag. A
 * condition on `storage_container`, so a caller can page and count in SQL. Undefined when no
 * Tag is selected; an unknown Tag id matches nothing.
 */
export function containerHasAllTags(tagIds: readonly number[]): SQL | undefined {
  const unique = [...new Set(tagIds)]
  if (unique.length === 0) return undefined
  return sql`${storageContainer.id} IN (
    SELECT ${storageContainerTag.storageContainerId} FROM ${storageContainerTag}
    WHERE ${inArray(storageContainerTag.tagId, unique)}
    GROUP BY ${storageContainerTag.storageContainerId}
    HAVING ${count()} = ${unique.length}
  )`
}

/**
 * The Custody rule (ADR 0011, ADR 0015): a Container matches when its derived Custody status
 * is in the requested set. Archived: `archived_at` set. Off-site: not Archived, and its
 * Collection sits under an External Location (`containerOffSite`). On-site: every other
 * Container, including one with no Collection Location such as a paper on a legacy Sheet with
 * no box or bag. Omitted or every status means no condition; an empty list matches nothing.
 */
export function containerHasCustody(custody: readonly CustodyStatus[] | undefined): SQL | undefined {
  if (custody === undefined) return undefined
  const selected = new Set(custody)
  if (selected.size === 0) return sql`0`
  const onSite = selected.has('on_site')
  const offSite = selected.has('off_site')
  const archived = selected.has('archived')
  if (onSite && offSite && archived) return undefined
  if (onSite && offSite) return isNull(storageContainer.archivedAt)
  const conditions: SQL[] = []
  if (onSite) conditions.push(containerOnSite())
  if (offSite) conditions.push(sql`(${isNull(storageContainer.archivedAt)} AND ${containerOffSite()})`)
  if (archived) conditions.push(isNotNull(storageContainer.archivedAt))
  return or(...conditions)
}

/**
 * On-site Containers (ADR 0015, #185): not Archived and not under an External Location. The
 * stock Control inventory counts read.
 */
export function containerOnSite(): SQL {
  return sql`(${isNull(storageContainer.archivedAt)} AND ${not(containerOffSite())})`
}
