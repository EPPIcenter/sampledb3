import { z } from 'zod'
import {
  parseContainerDetailWire as parseContainerDetailWireSchema,
  parseContainersListWire,
  enrichedContainerWireSchema,
  specimenSummaryWireSchema,
  type ContainerDetailWire,
  type EnrichedContainerWire,
  type SpecimenSummaryWire,
} from '@sampledb/contract/wire'

/** Thrown when a response body does not match the expected API contract. */
export class ApiContractError extends Error {
  readonly issues: z.ZodIssue[]

  constructor(message: string, issues: z.ZodIssue[] = []) {
    super(message)
    this.name = 'ApiContractError'
    this.issues = issues
  }
}

function formatIssues(issues: z.ZodIssue[]): string {
  return issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
}

export function parseWithSchema<T>(schema: z.ZodType<T>, body: unknown, label: string): T {
  const result = schema.safeParse(body)
  if (!result.success) {
    throw new ApiContractError(`Invalid ${label}: ${formatIssues(result.error.issues)}`, result.error.issues)
  }
  return result.data
}

const paginationMetaSchema = z.object({
  page: z.number(),
  limit: z.number(),
  total: z.number(),
  totalPages: z.number(),
})

/** Zod 4 treats missing keys with `z.unknown()` as optional — require `data` explicitly. */
const apiResponseSchema = z
  .object({
    data: z.unknown(),
    meta: z
      .object({
        pagination: paginationMetaSchema.optional(),
        filters: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
  })
  .strict()
  .refine((o) => 'data' in o, { message: 'ApiResponse requires a data field' })

/** Validate CRUD list envelope `{ data, meta? }` and return `data`. */
export function parseApiResponseData<T>(body: unknown, label = 'ApiResponse'): T {
  const parsed = parseWithSchema(apiResponseSchema, body, label)
  return parsed.data as T
}

const settingsEnvelopeSchema = z.object({
  key: z.string(),
  value: z.unknown().nullable(),
  userId: z.number().nullable().optional(),
})

export function parseSettingsEnvelope<T>(
  body: unknown,
  expectedKey: string,
  label = 'settings envelope',
): { key: string; value: T; userId?: number | null } {
  const parsed = parseWithSchema(settingsEnvelopeSchema, body, label)
  if (parsed.key !== expectedKey) {
    throw new ApiContractError(`Invalid ${label}: expected key "${expectedKey}", received "${parsed.key}"`)
  }
  return { key: parsed.key, value: parsed.value as T, userId: parsed.userId }
}

export type ParsedContainerDetailWire = ContainerDetailWire

export function parseContainerDetailWire(body: unknown): ParsedContainerDetailWire {
  try {
    return parseContainerDetailWireSchema(body)
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new ApiContractError(`Invalid GET /containers/:id: ${formatIssues(error.issues)}`, error.issues)
    }
    throw error
  }
}

const containerUpdateWireSchema = z.object({ container: enrichedContainerWireSchema })

/** Parse the PATCH /containers/:id body and return the updated container. */
export function parseContainerUpdate(body: unknown): EnrichedContainerWire {
  return parseWithSchema(containerUpdateWireSchema, body, 'PATCH /containers/:id').container
}

/** Parse the POST /containers/:id/archive body and return the Archived container. */
export function parseContainerArchive(body: unknown): EnrichedContainerWire {
  return parseWithSchema(containerUpdateWireSchema, body, 'POST /containers/:id/archive').container
}

/** Parse the POST /containers/:id/restore body and return the restored Container. */
export function parseContainerRestore(body: unknown): EnrichedContainerWire {
  return parseWithSchema(containerUpdateWireSchema, body, 'POST /containers/:id/restore').container
}

export type ContainersListResult = {
  containers: EnrichedContainerWire[]
  pagination?: { page: number; limit: number; total: number; totalPages: number }
}

export function parseContainersList(body: unknown): ContainersListResult {
  try {
    const parsed = parseContainersListWire(body)
    return {
      containers: parsed.containers,
      pagination: parsed.pagination,
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new ApiContractError(`Invalid GET /containers list: ${formatIssues(error.issues)}`, error.issues)
    }
    throw error
  }
}

const derivationRecordWireSchema = z
  .object({
    id: z.number(),
    parentContainerId: z.number(),
    childContainerId: z.number(),
    derivationType: z.string(),
    derivationDate: z.string().optional(),
    protocol: z.string().optional(),
    notes: z.string().optional(),
    properties: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .passthrough()

export type ParsedDerivationRecord = z.infer<typeof derivationRecordWireSchema>

const derivationChainItemWireSchema = z.object({
  container: enrichedContainerWireSchema.nullable().optional(),
  derivation: derivationRecordWireSchema,
})

const derivationChainWireSchema = z.object({
  ancestors: z.array(derivationChainItemWireSchema),
  descendants: z.array(derivationChainItemWireSchema),
  current: enrichedContainerWireSchema.nullable().optional(),
})

export interface ParsedDerivationChain {
  ancestors: Array<{ container: EnrichedContainerWire | null; derivation: ParsedDerivationRecord }>
  descendants: Array<{ container: EnrichedContainerWire | null; derivation: ParsedDerivationRecord }>
  current: EnrichedContainerWire | null
}

/** Parse GET /derivations/containers/:id/derivation-chain body at runtime. */
export function parseDerivationChain(body: unknown): ParsedDerivationChain {
  const parsed = parseWithSchema(
    derivationChainWireSchema,
    body,
    'GET /derivations/containers/:id/derivation-chain',
  )
  return {
    ancestors: parsed.ancestors.map((row) => ({
      container: row.container ?? null,
      derivation: row.derivation,
    })),
    descendants: parsed.descendants.map((row) => ({
      container: row.container ?? null,
      derivation: row.derivation,
    })),
    current: parsed.current ?? null,
  }
}

const derivationWarningWireSchema = z.union([
  z.string(),
  z.object({ code: z.string(), message: z.string() }),
])

const createDerivationWireSchema = z.object({
  derivation: derivationRecordWireSchema,
  parentContainer: enrichedContainerWireSchema,
  childContainer: enrichedContainerWireSchema,
  specimen: specimenSummaryWireSchema.nullable().optional(),
  warnings: z.array(derivationWarningWireSchema).optional(),
})

export interface ParsedCreateDerivation {
  derivation: ParsedDerivationRecord
  parentContainer: EnrichedContainerWire
  childContainer: EnrichedContainerWire
  specimen: SpecimenSummaryWire | null
  warnings: string[]
}

/** Parse POST /derivations/containers/:id/derive body at runtime. */
export function parseCreateDerivation(body: unknown): ParsedCreateDerivation {
  const parsed = parseWithSchema(
    createDerivationWireSchema,
    body,
    'POST /derivations/containers/:id/derive',
  )
  return {
    derivation: parsed.derivation,
    parentContainer: parsed.parentContainer,
    childContainer: parsed.childContainer,
    specimen: parsed.specimen ?? null,
    warnings: (parsed.warnings ?? []).map((w) => (typeof w === 'string' ? w : w.message)),
  }
}

const containerSourceWireSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('derivation'),
    derivation: derivationRecordWireSchema,
    parentContainer: enrichedContainerWireSchema,
    parentSpecimen: specimenSummaryWireSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('original'),
    source: z.unknown(),
    container: enrichedContainerWireSchema,
    specimen: specimenSummaryWireSchema,
  }),
])

export type ParsedContainerSource =
  | {
      type: 'derivation'
      derivation: ParsedDerivationRecord
      parentContainer: EnrichedContainerWire
      parentSpecimen: SpecimenSummaryWire | null
    }
  | {
      type: 'original'
      source: unknown
      container: EnrichedContainerWire
      specimen: SpecimenSummaryWire
    }

/** Parse GET /derivations/containers/:id/source body at runtime. */
export function parseContainerSource(body: unknown): ParsedContainerSource {
  const parsed = parseWithSchema(
    containerSourceWireSchema,
    body,
    'GET /derivations/containers/:id/source',
  )
  if (parsed.type === 'derivation') {
    return {
      type: 'derivation',
      derivation: parsed.derivation,
      parentContainer: parsed.parentContainer,
      parentSpecimen: parsed.parentSpecimen ?? null,
    }
  }
  return parsed
}
