import { EXPORT_ENTRY_COLUMNS } from '@sampledb/contract'
import { z } from 'zod'
import type { Database } from '../../db/client'
import { ValidationError } from '../error-handler'
import type {
  ContainerExportSelection,
  ContainerExportSelectionFilters,
  ContainerExportSelectionSummary,
  MultiStudyExportEntry,
} from '../export/types'
import { findClosestMatches } from './closest-matches'
import {
  resolveLocationByPath,
  resolveSpecimenTypesByName,
  resolveStudyByShortCode,
  resolveTagsByName,
  UnknownNameError,
} from './name-resolvers'
import { listEffectiveExportConfigurations } from './tools/list-export-columns'

export const MAX_INLINE_SELECTION_ENTRIES = 500

export const mcpContainerTypeFilterSchema = z.enum([
  'micronix_tube',
  'cryovial_tube',
  'paper',
  'static_well',
])

export const containerSelectionFiltersInputSchema = z
  .strictObject({
    specimenTypes: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Specimen type names (resolved case-insensitively; fails with closest matches if unknown).',
      ),
    collectionDateFrom: z
      .string()
      .optional()
      .describe(
        'Inclusive collection date lower bound (YYYY-MM-DD). Ignored for Subjects with per-Subject dates.',
      ),
    collectionDateTo: z
      .string()
      .optional()
      .describe(
        'Inclusive collection date upper bound (YYYY-MM-DD). Ignored for Subjects with per-Subject dates.',
      ),
    containerTypes: z
      .array(mcpContainerTypeFilterSchema)
      .optional()
      .describe('Container types to include (micronix_tube, cryovial_tube, paper, static_well).'),
    tags: z
      .array(z.string().min(1))
      .optional()
      .describe('Tag names; matching Containers must carry every listed Tag (AND semantics).'),
    containerCreatedFrom: z
      .string()
      .optional()
      .describe('Inclusive Container created lower bound (YYYY-MM-DD or ISO-8601 timestamp).'),
    containerCreatedTo: z
      .string()
      .optional()
      .describe('Inclusive Container created upper bound (YYYY-MM-DD or ISO-8601 timestamp).'),
    locationPath: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Full Location path (e.g. "Freezer 1 → Shelf A"; also accepts "->", "/", ">"). Matches Containers in that Location or any descendant Location.',
      ),
  })
  .describe('Optional Container selection filters.')

export const subjectSelectionEntryInputSchema = z.strictObject({
  studyShortCode: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Study short code for this Subject. Required unless top-level studyShortCode is set on the selection.',
    ),
  subjectName: z.string().min(1).describe('Subject name within the Study.'),
  collectionDate: z
    .string()
    .optional()
    .describe('Optional exact per-Subject collection date (YYYY-MM-DD), widened by dateTolerance.'),
  dateFrom: z
    .string()
    .optional()
    .describe(
      'Optional per-Subject collection date range start (YYYY-MM-DD). Cannot be combined with collectionDate.',
    ),
  dateTo: z
    .string()
    .optional()
    .describe(
      'Optional per-Subject collection date range end (YYYY-MM-DD). Cannot be combined with collectionDate.',
    ),
})

/**
 * Shared MCP Container selection input schema (reused by count_containers, preview_containers,
 * and export_containers). Supports the three Container export selection kinds from ADR 0011
 * (study, subjects, micronix_barcodes); the statistics-only whole-database kind is omitted.
 */
export const containerSelectionInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('study'),
    studyShortCode: z.string().min(1).describe('Study short code (resolved case-insensitively).'),
    filters: containerSelectionFiltersInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('subjects'),
    studyShortCode: z
      .string()
      .min(1)
      .optional()
      .describe('Optional default Study short code for entries that omit studyShortCode.'),
    subjects: z
      .array(subjectSelectionEntryInputSchema)
      .describe(
        `Inline Subject list (1 to ${MAX_INLINE_SELECTION_ENTRIES} entries; list a Subject multiple times for multiple visits). For larger lists, upload an Export filter file with upload_filter_file.`,
      ),
    dateTolerance: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Days either side of each exact per-Subject collectionDate (default 0; ranges are not widened).',
      ),
    filters: containerSelectionFiltersInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('micronix_barcodes'),
    barcodes: z
      .array(z.string().min(1))
      .describe(
        `Inline micronix tube barcode list (1 to ${MAX_INLINE_SELECTION_ENTRIES} entries). Takes no filters. For larger lists, upload an Export filter file with upload_filter_file.`,
      ),
  }),
])

export type ContainerSelectionInput = z.infer<typeof containerSelectionInputSchema>
export type ContainerSelectionFiltersInput = z.infer<typeof containerSelectionFiltersInputSchema>

export const mcpExportSummarySchema = z.object({
  totalContainers: z.number(),
  study: z
    .object({
      shortCode: z.string(),
      title: z.string(),
      leadPerson: z.string(),
    })
    .optional(),
  studies: z
    .array(
      z.object({
        studyShortCode: z.string(),
        studyTitle: z.string(),
        studyLeadPerson: z.string(),
        containers: z.number(),
        subjectsWithResults: z.array(
          z.object({
            name: z.string(),
            count: z.number(),
          }),
        ),
        subjectsNoResults: z.array(z.string()),
        subjectsNotFound: z.array(z.string()),
      }),
    )
    .optional(),
  barcodesFound: z.array(z.string()).optional(),
  barcodesNotFound: z.array(z.string()).optional(),
})

export type McpExportSummary = z.infer<typeof mcpExportSummarySchema>

export function formatMcpExportSummary(
  summary: ContainerExportSelectionSummary,
): McpExportSummary {
  switch (summary.kind) {
    case 'study':
      return {
        totalContainers: summary.total_containers,
        study: {
          shortCode: summary.study_code,
          title: summary.study_title,
          leadPerson: summary.study_lead_person,
        },
      }
    case 'subjects':
      return {
        totalContainers: summary.total_containers,
        studies: summary.studies.map((s) => ({
          studyShortCode: s.study_code,
          studyTitle: s.study_title,
          studyLeadPerson: s.study_lead_person,
          containers: s.containers,
          subjectsWithResults: s.subjects_with_results,
          subjectsNoResults: s.subjects_no_results,
          subjectsNotFound: s.subjects_not_found,
        })),
      }
    case 'micronix_barcodes':
      return {
        totalContainers: summary.total_containers,
        barcodesFound: summary.barcodes_found,
        barcodesNotFound: summary.barcodes_not_found,
      }
  }
}

async function resolveMcpSelectionFilters(
  db: Database,
  filters: ContainerSelectionFiltersInput | undefined,
): Promise<ContainerExportSelectionFilters> {
  if (!filters) return {}

  const resolved: ContainerExportSelectionFilters = {}

  if (filters.specimenTypes && filters.specimenTypes.length > 0) {
    const types = await resolveSpecimenTypesByName(db, filters.specimenTypes)
    resolved.specimen_type_ids = types.map((t) => t.id)
  }

  if (filters.containerTypes && filters.containerTypes.length > 0) {
    resolved.container_types = [...filters.containerTypes]
  }

  if (filters.tags && filters.tags.length > 0) {
    const tags = await resolveTagsByName(db, filters.tags)
    resolved.tag_ids = tags.map((t) => t.id)
  }

  if (filters.locationPath !== undefined) {
    const loc = await resolveLocationByPath(db, filters.locationPath)
    resolved.location_id = loc.id
  }

  if (filters.collectionDateFrom !== undefined) {
    resolved.date_from = filters.collectionDateFrom
  }
  if (filters.collectionDateTo !== undefined) {
    resolved.date_to = filters.collectionDateTo
  }
  if (filters.containerCreatedFrom !== undefined) {
    resolved.created_from = filters.containerCreatedFrom
  }
  if (filters.containerCreatedTo !== undefined) {
    resolved.created_to = filters.containerCreatedTo
  }

  return resolved
}

/**
 * Resolve an MCP `ContainerSelectionInput` (using Study short codes, specimen type names,
 * Tag names, and Location paths) into a `ContainerExportSelection` ready for the Container
 * export runners. Fails with `UnknownNameError` (with closest matches) on unknown names, or
 * `ValidationError` on invalid list sizes or malformed entries.
 */
export async function resolveMcpContainerSelection(
  db: Database,
  input: ContainerSelectionInput,
): Promise<ContainerExportSelection> {
  switch (input.kind) {
    case 'study': {
      const resolvedStudy = await resolveStudyByShortCode(db, input.studyShortCode)
      const filters = await resolveMcpSelectionFilters(db, input.filters)
      return {
        kind: 'study',
        studyCode: resolvedStudy.shortCode,
        filters,
      }
    }

    case 'subjects': {
      if (input.subjects.length === 0) {
        throw new ValidationError('subjects must contain at least one Subject entry.')
      }
      if (input.subjects.length > MAX_INLINE_SELECTION_ENTRIES) {
        throw new ValidationError(
          `Inline subject lists are limited to ${MAX_INLINE_SELECTION_ENTRIES} entries (received ${input.subjects.length}). Upload an Export filter file with upload_filter_file for larger lists.`,
        )
      }

      const studyCodeCache = new Map<string, string>()
      const resolveStudyCode = async (rawCode: string): Promise<string> => {
        const key = rawCode.trim().toLowerCase()
        const cached = studyCodeCache.get(key)
        if (cached !== undefined) return cached
        const resolved = await resolveStudyByShortCode(db, rawCode)
        studyCodeCache.set(key, resolved.shortCode)
        return resolved.shortCode
      }

      const defaultStudyCode =
        input.studyShortCode !== undefined ? await resolveStudyCode(input.studyShortCode) : undefined

      const entries: MultiStudyExportEntry[] = []
      for (const item of input.subjects) {
        const subjectName = item.subjectName.trim()
        if (subjectName.length === 0) {
          throw new ValidationError('Each Subject entry must have a non-empty subjectName.')
        }

        const rawStudyCode = item.studyShortCode ?? defaultStudyCode
        if (!rawStudyCode) {
          throw new ValidationError(
            `Subject "${subjectName}" is missing studyShortCode (provide it on each entry or at the selection level).`,
          )
        }
        const canonicalStudyCode =
          item.studyShortCode !== undefined ? await resolveStudyCode(item.studyShortCode) : rawStudyCode

        const collectionDate = item.collectionDate?.trim() || undefined
        const dateFrom = item.dateFrom?.trim() || undefined
        const dateTo = item.dateTo?.trim() || undefined

        if (collectionDate !== undefined && (dateFrom !== undefined || dateTo !== undefined)) {
          throw new ValidationError(
            `Subject "${subjectName}" cannot combine collectionDate with dateFrom/dateTo.`,
          )
        }

        entries.push({
          study_short_code: canonicalStudyCode,
          subject_name: subjectName,
          ...(collectionDate !== undefined ? { collection_date: collectionDate } : {}),
          ...(dateFrom !== undefined ? { date_from: dateFrom } : {}),
          ...(dateTo !== undefined ? { date_to: dateTo } : {}),
        })
      }

      const filters = await resolveMcpSelectionFilters(db, input.filters)
      return {
        kind: 'subjects',
        entries,
        filters,
        dateTolerance: input.dateTolerance ?? 0,
      }
    }

    case 'micronix_barcodes': {
      if (input.barcodes.length === 0) {
        throw new ValidationError('barcodes must contain at least one micronix barcode.')
      }
      if (input.barcodes.length > MAX_INLINE_SELECTION_ENTRIES) {
        throw new ValidationError(
          `Inline barcode lists are limited to ${MAX_INLINE_SELECTION_ENTRIES} entries (received ${input.barcodes.length}). Upload an Export filter file with upload_filter_file for larger lists.`,
        )
      }

      const barcodes = input.barcodes.map((raw) => raw.trim())
      if (barcodes.some((b) => b.length === 0)) {
        throw new ValidationError('barcodes must not contain blank entries.')
      }

      return {
        kind: 'micronix_barcodes',
        barcodes,
      }
    }
  }
}

export interface ResolvedMcpExportColumns {
  columns: string[] | undefined
  configurationName?: string
  source: 'configuration' | 'explicit' | 'default_configuration' | 'all'
}

const VALID_EXPORT_COLUMN_KEYS = EXPORT_ENTRY_COLUMNS.map((c) => c.key)

/**
 * Resolve Container export columns for an MCP tool call:
 * - Named Export configuration (personal takes priority over shared, matching the web app)
 * - Explicit list of Export column keys (validated against EXPORT_ENTRY_COLUMNS)
 * - Neither -> user's default Export configuration (personal default overrides shared default),
 *   or all Export columns when no default configuration is set.
 */
export async function resolveMcpExportColumns(
  db: Database,
  userId: number,
  options: { configurationName?: string; columns?: readonly string[] },
): Promise<ResolvedMcpExportColumns> {
  if (options.configurationName !== undefined && options.columns !== undefined) {
    throw new ValidationError('Specify either configurationName or columns, not both.')
  }

  if (options.configurationName !== undefined) {
    const { configurations } = await listEffectiveExportConfigurations(db, userId)
    const trimmed = options.configurationName.trim()

    // Personal takes precedence over shared, matching getExportConfigurationByName
    const personal = configurations.filter((c) => c.scope === 'personal')
    const shared = configurations.filter((c) => c.scope === 'shared')
    const ordered = [...personal, ...shared]

    const exact = ordered.find((c) => c.name === trimmed)
    const lowered = trimmed.toLowerCase()
    const matched = exact ?? ordered.find((c) => c.name.toLowerCase() === lowered)

    if (!matched) {
      const uniqueNames = [...new Set(configurations.map((c) => c.name))]
      throw new UnknownNameError(
        'export_configuration',
        options.configurationName,
        findClosestMatches(trimmed, uniqueNames),
      )
    }

    return {
      columns: matched.columns,
      configurationName: matched.name,
      source: 'configuration',
    }
  }

  if (options.columns !== undefined) {
    if (options.columns.length === 0) {
      throw new ValidationError('columns must contain at least one Export column key.')
    }

    const resolvedKeys = options.columns.map((raw) => {
      const trimmed = raw.trim()
      const exact = VALID_EXPORT_COLUMN_KEYS.find((k) => k === trimmed)
      if (exact) return exact
      const lowered = trimmed.toLowerCase()
      const ci = VALID_EXPORT_COLUMN_KEYS.find((k) => k.toLowerCase() === lowered)
      if (ci) return ci
      throw new UnknownNameError(
        'export_column',
        raw,
        findClosestMatches(trimmed, VALID_EXPORT_COLUMN_KEYS),
      )
    })

    return {
      columns: resolvedKeys,
      source: 'explicit',
    }
  }

  const { configurations } = await listEffectiveExportConfigurations(db, userId)
  const defaultConfig = configurations.find((c) => c.isDefault)
  if (defaultConfig) {
    return {
      columns: defaultConfig.columns,
      configurationName: defaultConfig.name,
      source: 'default_configuration',
    }
  }

  return {
    columns: undefined,
    source: 'all',
  }
}
