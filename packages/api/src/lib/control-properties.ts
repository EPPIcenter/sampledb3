/**
 * Parse and normalize blood control definition properties JSON.
 */
import type { ParsedControlProperties } from '../types/properties'

export function parseControlProperties(
  properties: unknown,
  strainMap?: Map<number, { name: string }>
): ParsedControlProperties {
  if (!properties) {
    return { strains: [], targetDensity: undefined, unitSymbol: undefined, targetDensityUnitId: undefined }
  }

  let parsed: unknown
  try {
    parsed = typeof properties === 'string' ? JSON.parse(properties) : properties
  } catch {
    throw new Error('Invalid control properties JSON')
  }

  if (parsed === null || parsed === undefined) {
    return { strains: [], targetDensity: undefined, unitSymbol: undefined, targetDensityUnitId: undefined }
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid control properties JSON')
  }

  const props = parsed as Record<string, unknown>

  const rawStrains = props.strains
  if (rawStrains !== undefined && rawStrains !== null && !Array.isArray(rawStrains)) {
    throw new Error('Invalid control properties: strains must be an array')
  }

  const strains = (rawStrains ?? []).map((entry: unknown) => {
    if (typeof entry === 'number') {
      if (!Number.isInteger(entry) || entry <= 0) {
        throw new Error('Invalid control properties: strain id must be a positive integer')
      }
      return { id: entry, name: strainMap?.get(entry)?.name ?? `Strain ${entry}` }
    }
    if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>
      const id = obj.id
      if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
        throw new Error('Invalid control properties: strain id must be a positive integer')
      }
      let percentage: number | undefined
      if (obj.percentage !== undefined && obj.percentage !== null) {
        if (
          typeof obj.percentage !== 'number' ||
          !Number.isFinite(obj.percentage) ||
          obj.percentage < 0 ||
          obj.percentage > 100
        ) {
          throw new Error('Invalid control properties: strain percentage must be a number between 0 and 100')
        }
        percentage = obj.percentage
      }
      const storedName = typeof obj.name === 'string' && obj.name.length > 0 ? obj.name : undefined
      return {
        id,
        name: strainMap?.get(id)?.name ?? storedName ?? `Strain ${id}`,
        percentage,
      }
    }
    throw new Error('Invalid control properties: invalid strain entry')
  })

  let targetDensity: number | undefined
  const rawDensity = props.targetDensity
  if (rawDensity !== undefined && rawDensity !== null) {
    let numericDensity: number
    if (typeof rawDensity === 'number') {
      numericDensity = rawDensity
    } else if (typeof rawDensity === 'string') {
      const trimmed = rawDensity.trim()
      numericDensity = trimmed.length > 0 ? Number(trimmed) : Number.NaN
    } else {
      numericDensity = Number.NaN
    }
    if (!Number.isFinite(numericDensity)) {
      throw new Error('Invalid control properties: targetDensity must be a finite number')
    }
    targetDensity = numericDensity
  }

  const rawUnit = props.targetDensityUnit
  const unitObj =
    typeof rawUnit === 'object' && rawUnit !== null && !Array.isArray(rawUnit)
      ? (rawUnit as Record<string, unknown>)
      : null
  const unitObjSymbol =
    unitObj && typeof unitObj.symbol === 'string' && unitObj.symbol.length > 0 ? unitObj.symbol : undefined
  const propUnitSymbol =
    typeof props.targetDensityUnitSymbol === 'string' && props.targetDensityUnitSymbol.length > 0
      ? props.targetDensityUnitSymbol
      : undefined
  const stringUnitSymbol = typeof rawUnit === 'string' && rawUnit.length > 0 ? rawUnit : undefined
  const unitSymbol = unitObjSymbol ?? propUnitSymbol ?? stringUnitSymbol

  const rawUnitId =
    props.targetDensityUnitId !== undefined && props.targetDensityUnitId !== null
      ? props.targetDensityUnitId
      : unitObj?.id
  let targetDensityUnitId: number | undefined
  if (rawUnitId !== undefined && rawUnitId !== null) {
    let parsedUnitId: number
    if (typeof rawUnitId === 'number') {
      parsedUnitId = rawUnitId
    } else if (typeof rawUnitId === 'string') {
      const trimmed = rawUnitId.trim()
      parsedUnitId = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
    } else {
      parsedUnitId = Number.NaN
    }
    if (!Number.isInteger(parsedUnitId) || parsedUnitId <= 0) {
      throw new Error('Invalid control properties: targetDensityUnitId must be a positive integer')
    }
    targetDensityUnitId = parsedUnitId
  }

  return {
    strains,
    targetDensity,
    unitSymbol,
    targetDensityUnitId,
  }
}
