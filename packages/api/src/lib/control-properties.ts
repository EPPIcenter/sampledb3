/**
 * Parse and normalize blood control definition properties JSON.
 */
import type { ParsedControlProperties } from '../types/properties'

export interface ParseControlPropertiesOptions {
  /**
   * When true, malformed property shapes (non-array strains, unsafe/non-positive IDs,
   * duplicate strain IDs, out-of-range percentages, non-finite/negative densities, or
   * invalid unit IDs) throw an Error instead of degrading gracefully.
   * Used by `resolveSpecimenSources` so anomalies surface via `propertiesError`.
   */
  strict?: boolean
}

const EMPTY_PROPERTIES: ParsedControlProperties = {
  strains: [],
  targetDensity: undefined,
  unitSymbol: undefined,
  targetDensityUnitId: undefined,
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function parsePositiveSafeInt(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return isPositiveSafeInt(raw) ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return isPositiveSafeInt(parsed) ? parsed : null
  }
  return null
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function parseControlProperties(
  properties: unknown,
  strainMap?: Map<number, { name: string }>,
  options?: ParseControlPropertiesOptions,
): ParsedControlProperties {
  const strict = options?.strict === true

  if (properties === null || properties === undefined) {
    return { ...EMPTY_PROPERTIES, strains: [] }
  }
  if (typeof properties === 'string' && properties.trim() === '') {
    return { ...EMPTY_PROPERTIES, strains: [] }
  }

  let parsed: unknown
  try {
    parsed = typeof properties === 'string' ? JSON.parse(properties) : properties
    // Unwrap a single double-encoded JSON object layer (legacy SQLite rows written as JSON-in-JSON)
    // so raw-text reads match Drizzle `mode: 'json'` callers.
    if (typeof parsed === 'string') {
      const unwrapped: unknown = JSON.parse(parsed)
      parsed = unwrapped
    }
  } catch {
    throw new Error('Invalid control properties JSON')
  }

  if (parsed === null || parsed === undefined) {
    return { ...EMPTY_PROPERTIES, strains: [] }
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid control properties JSON')
  }

  const props = parsed as Record<string, unknown>

  const rawStrains = props.strains
  const strains: Array<{ id: number; name: string; percentage?: number }> = []
  if (rawStrains !== undefined && rawStrains !== null) {
    if (!Array.isArray(rawStrains)) {
      if (strict) {
        throw new Error('Invalid control properties: strains must be an array')
      }
    } else {
      const seenIds = new Set<number>()
      for (const entry of rawStrains) {
        if (typeof entry === 'number') {
          if (!isPositiveSafeInt(entry)) {
            if (strict) {
              throw new Error('Invalid control properties: strain id must be a positive integer')
            }
            continue
          }
          if (seenIds.has(entry)) {
            if (strict) {
              throw new Error(`Invalid control properties: duplicate strain id ${entry}`)
            }
          }
          seenIds.add(entry)
          strains.push({ id: entry, name: strainMap?.get(entry)?.name ?? `Strain ${entry}` })
          continue
        }

        if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
          const obj = entry as Record<string, unknown>
          const id = obj.id
          if (!isPositiveSafeInt(id)) {
            if (strict) {
              throw new Error('Invalid control properties: strain id must be a positive integer')
            }
            continue
          }
          if (seenIds.has(id)) {
            if (strict) {
              throw new Error(`Invalid control properties: duplicate strain id ${id}`)
            }
          }
          seenIds.add(id)

          let percentage: number | undefined
          if (obj.percentage !== undefined && obj.percentage !== null) {
            if (
              typeof obj.percentage === 'number' &&
              Number.isFinite(obj.percentage) &&
              obj.percentage >= 0 &&
              obj.percentage <= 100
            ) {
              percentage = obj.percentage
            } else if (strict) {
              throw new Error('Invalid control properties: strain percentage must be a number between 0 and 100')
            }
          }

          const storedName = nonEmptyTrimmed(obj.name)
          strains.push({
            id,
            name: strainMap?.get(id)?.name ?? storedName ?? `Strain ${id}`,
            percentage,
          })
          continue
        }

        if (strict) {
          throw new Error('Invalid control properties: invalid strain entry')
        }
      }
    }
  }

  let targetDensity: number | undefined
  const rawDensity = props.targetDensity
  if (rawDensity !== undefined && rawDensity !== null && !(typeof rawDensity === 'string' && rawDensity.trim() === '')) {
    let numericDensity = Number.NaN
    if (typeof rawDensity === 'number') {
      numericDensity = rawDensity
    } else if (typeof rawDensity === 'string') {
      numericDensity = Number(rawDensity.trim())
    }
    if (Number.isFinite(numericDensity) && numericDensity >= 0) {
      targetDensity = numericDensity
    } else if (strict) {
      throw new Error('Invalid control properties: targetDensity must be a non-negative finite number')
    }
  }

  const rawUnit = props.targetDensityUnit
  const unitObj =
    typeof rawUnit === 'object' && rawUnit !== null && !Array.isArray(rawUnit)
      ? (rawUnit as Record<string, unknown>)
      : null
  const propUnitSymbol = nonEmptyTrimmed(props.targetDensityUnitSymbol)
  const unitObjSymbol = unitObj ? nonEmptyTrimmed(unitObj.symbol) : undefined
  const stringUnitSymbol = nonEmptyTrimmed(rawUnit)
  // Prefer top-level `targetDensityUnitSymbol` (updated on PATCH) over legacy nested `targetDensityUnit.symbol`.
  const unitSymbol = propUnitSymbol ?? unitObjSymbol ?? stringUnitSymbol

  const hasTopLevelUnitId =
    props.targetDensityUnitId !== undefined &&
    props.targetDensityUnitId !== null &&
    !(typeof props.targetDensityUnitId === 'string' && props.targetDensityUnitId.trim() === '')
  const rawUnitId = hasTopLevelUnitId ? props.targetDensityUnitId : unitObj?.id
  let targetDensityUnitId: number | undefined
  if (rawUnitId !== undefined && rawUnitId !== null && !(typeof rawUnitId === 'string' && rawUnitId.trim() === '')) {
    const parsedUnitId = parsePositiveSafeInt(rawUnitId)
    if (parsedUnitId !== null) {
      targetDensityUnitId = parsedUnitId
    } else if (strict) {
      throw new Error('Invalid control properties: targetDensityUnitId must be a positive integer')
    }
  }

  return {
    strains,
    targetDensity,
    unitSymbol,
    targetDensityUnitId,
  }
}
