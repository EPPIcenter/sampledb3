import { z } from 'zod'
import {
  authVerifyRequestSchema,
  authVerifyResponseSchema,
  containersResolveRequestSchema,
  containersResolveResponseSchema,
  integrationErrorBodySchema,
  provenanceLookupRequestSchema,
  provenanceLookupResponseSchema,
  userGetResponseSchema,
} from './v1'

const SCHEMA_BASE_ID = 'https://sampledb.eppi.center/schemas/integrations/v1'

interface IntegrationSchemaEntry {
  filename: string
  title: string
  description: string
  schema: z.ZodType
  io: 'input' | 'output'
}

const INTEGRATION_V1_SCHEMA_ENTRIES: readonly IntegrationSchemaEntry[] = [
  {
    filename: 'error.schema.json',
    title: 'SampleDB /api/integrations/v1 error body',
    description:
      'Error response envelope for /api/integrations/v1 endpoints (ADR 0004, ADR 0014). Never contains null.',
    schema: integrationErrorBodySchema,
    io: 'output',
  },
  {
    filename: 'auth-verify.request.schema.json',
    title: 'POST /api/integrations/v1/auth/verify request body',
    description: 'Verify a SampleDB user email or username and password without creating a session.',
    schema: authVerifyRequestSchema,
    io: 'input',
  },
  {
    filename: 'auth-verify.response.schema.json',
    title: 'POST /api/integrations/v1/auth/verify 200 response body',
    description: 'Verified active user returned when credentials succeed.',
    schema: authVerifyResponseSchema,
    io: 'output',
  },
  {
    filename: 'users-get.response.schema.json',
    title: 'GET /api/integrations/v1/users/:id 200 response body',
    description: 'User record including role and active/pending/deleted status.',
    schema: userGetResponseSchema,
    io: 'output',
  },
  {
    filename: 'containers-resolve.request.schema.json',
    title: 'POST /api/integrations/v1/containers/resolve request body',
    description: 'Batch-resolve plate-map identifiers to SampleDB Containers.',
    schema: containersResolveRequestSchema,
    io: 'input',
  },
  {
    filename: 'containers-resolve.response.schema.json',
    title: 'POST /api/integrations/v1/containers/resolve 200 response body',
    description: 'Per-row Container resolution outcomes with Specimen, Source, and optional qPCR summary.',
    schema: containersResolveResponseSchema,
    io: 'output',
  },
  {
    filename: 'provenance-lookup.request.schema.json',
    title: 'POST /api/integrations/v1/provenance/lookup request body',
    description: 'Batch lookup of Study, Subject, Specimen, and Container provenance records by id.',
    schema: provenanceLookupRequestSchema,
    io: 'input',
  },
  {
    filename: 'provenance-lookup.response.schema.json',
    title: 'POST /api/integrations/v1/provenance/lookup 200 response body',
    description: 'Found provenance records ordered by ascending id, with current parent names and Container ids.',
    schema: provenanceLookupResponseSchema,
    io: 'output',
  },
] as const

export interface GeneratedJsonSchemaFile {
  filename: string
  content: string
}

/**
 * Generate deterministic Draft 2020-12 JSON Schema files for the `/api/integrations/v1` contract.
 */
export function generateIntegrationV1JsonSchemas(): GeneratedJsonSchemaFile[] {
  return INTEGRATION_V1_SCHEMA_ENTRIES.map((entry) => {
    const raw = z.toJSONSchema(entry.schema, {
      target: 'draft-2020-12',
      io: entry.io,
    }) as Record<string, unknown>

    const { $schema, ...rest } = raw
    const ordered: Record<string, unknown> = {
      $schema: $schema ?? 'https://json-schema.org/draft/2020-12/schema',
      $id: `${SCHEMA_BASE_ID}/${entry.filename}`,
      title: entry.title,
      description: entry.description,
      ...rest,
    }

    return {
      filename: entry.filename,
      content: `${JSON.stringify(ordered, null, 2)}\n`,
    }
  })
}
