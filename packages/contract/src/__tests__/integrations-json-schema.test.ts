import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_PROVENANCE_IDS_PER_KIND,
  MAX_RESOLVE_ROWS,
  authVerifyRequestSchema,
  containersResolveRequestSchema,
  generateIntegrationV1JsonSchemas,
  provenanceLookupRequestSchema,
} from '../integrations'

const __dirname = dirname(fileURLToPath(import.meta.url))
const schemasDir = join(__dirname, '..', '..', 'schemas', 'integrations', 'v1')

describe('integrations/v1 JSON Schema exports', () => {
  it('committed JSON Schema files match generated output from Zod contract', () => {
    const generated = generateIntegrationV1JsonSchemas()
    const committedFiles = readdirSync(schemasDir)
      .filter((name) => name.endsWith('.json'))
      .sort()
    const expectedFiles = generated.map((file) => file.filename).sort()

    // Run `cd packages/contract && bun run generate:schemas` if this fails.
    expect(committedFiles).toEqual(expectedFiles)

    for (const file of generated) {
      const committed = readFileSync(join(schemasDir, file.filename), 'utf-8')
      expect(committed).toBe(file.content)
      expect(() => JSON.parse(committed)).not.toThrow()
    }
  })

  it('validates auth-verify requests strictly', () => {
    expect(
      authVerifyRequestSchema.safeParse({ emailOrUsername: 'alice', password: 'secret' }).success,
    ).toBe(true)
    expect(
      authVerifyRequestSchema.safeParse({ emailOrUsername: '', password: 'secret' }).success,
    ).toBe(false)
    expect(
      authVerifyRequestSchema.safeParse({
        emailOrUsername: 'alice',
        password: 'secret',
        extra: true,
      }).success,
    ).toBe(false)
  })

  it('rejects sequencing-specific keys and no_template_control in containers-resolve and provenance-lookup', () => {
    expect(
      containersResolveRequestSchema.safeParse({
        rows: [{ rowKey: 'A01', identifier: { type: 'no_template_control' } }],
      }).success,
    ).toBe(false)

    expect(
      containersResolveRequestSchema.safeParse({
        rows: [
          { rowKey: 'A01', identifier: { type: 'barcode', barcode: 'MX001' } },
          { rowKey: 'A02', identifier: { type: 'paper', sheetId: 12 } },
          { rowKey: 'A03', identifier: { type: 'paper', sheetId: 12, sublabel: 'S1' } },
          { rowKey: 'A04', identifier: { type: 'position', collectionName: 'Plate-1', position: 'A01' } },
          {
            rowKey: 'A05',
            identifier: {
              type: 'position',
              collectionName: 'Plate-1',
              collectionType: 'micronix_plate',
              position: 'B02',
            },
          },
          { rowKey: 'A06', identifier: { type: 'container_id', containerId: 5 } },
          {
            rowKey: 'A07',
            identifier: { type: 'subject', studyShortCode: 'ST1', subjectName: 'SUB-1' },
          },
        ],
      }).success,
    ).toBe(true)

    expect(
      containersResolveRequestSchema.safeParse({
        rows: Array.from({ length: MAX_RESOLVE_ROWS + 1 }, (_, i) => ({
          rowKey: `R${i}`,
          identifier: { type: 'container_id', containerId: i + 1 },
        })),
      }).success,
    ).toBe(false)

    expect(
      provenanceLookupRequestSchema.safeParse({
        studyIds: [1],
        librarySampleIds: [2],
      }).success,
    ).toBe(false)

    expect(
      provenanceLookupRequestSchema.safeParse({
        studyIds: Array.from({ length: MAX_PROVENANCE_IDS_PER_KIND + 1 }, (_, i) => i + 1),
      }).success,
    ).toBe(false)
  })
})
