import { CONTAINER_SUBTYPES, type ContainerSubtype } from '../container-placement'
import { ValidationError } from '../error-handler'
import { CUSTODY_STATUSES, type CustodyStatus, type SpecimenSourceType } from './types'

/**
 * Narrow wire container types to the Container types filter. No values means every type;
 * unrecognised values are dropped, so a list of only unrecognised values matches nothing.
 */
export function containerTypesFilter(values: readonly string[] | undefined): ContainerSubtype[] | undefined {
  if (!values || values.length === 0) return undefined
  return CONTAINER_SUBTYPES.filter((type) => values.includes(type))
}

/** Narrow a wire source type; anything other than `'subject'` or `'control'` means both. */
export function specimenSourceType(value: string | undefined): SpecimenSourceType | undefined {
  return value === 'subject' || value === 'control' ? value : undefined
}

/** Type guard for a valid CustodyStatus string. */
export function isCustodyStatus(value: string): value is CustodyStatus {
  return (CUSTODY_STATUSES as readonly string[]).includes(value)
}

/**
 * Parse a `custody` query parameter from repeated (`custody=on_site&custody=archived`),
 * bracket (`custody[]=...`), or comma-separated (`custody=on_site,archived`) values.
 * Omitted or all-empty returns `undefined`; any unrecognised value throws `ValidationError`.
 */
export function parseCustodyQueryParam(
  values: readonly string[] | null | undefined,
  name = 'custody',
): CustodyStatus[] | undefined {
  const tokens = (values ?? [])
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value !== '')
  if (tokens.length === 0) return undefined
  const result: CustodyStatus[] = []
  for (const token of tokens) {
    if (!isCustodyStatus(token)) {
      throw new ValidationError(`Invalid ${name} '${token}': use one of ${CUSTODY_STATUSES.join(', ')}.`)
    }
    if (!result.includes(token)) result.push(token)
  }
  return result
}

/** The part of a Hono request that reads repeated query parameters. */
export interface QueryParamsReader {
  queries(key: string): string[] | undefined
}

/**
 * Read and parse the Custody filter from a request's `custody` and `custody[]` query parameters
 * (see `parseCustodyQueryParam`). Shared by the containers list, Container export, and statistics.
 */
export function readCustodyQueryParams(request: QueryParamsReader): CustodyStatus[] | undefined {
  return parseCustodyQueryParam([...(request.queries('custody') ?? []), ...(request.queries('custody[]') ?? [])])
}
