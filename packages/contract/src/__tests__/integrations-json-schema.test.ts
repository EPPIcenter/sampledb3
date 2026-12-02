import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_PROVENANCE_IDS_PER_KIND,
  MAX_RESOLVE_ROWS,
  authVerifyRequestSchema,
  containersResolveRequestSchema,
  controlSourceWireSchema,
  generateIntegrationV1JsonSchemas,
  integrationContainerWireSchema,
  provenanceLookupRequestSchema,
  resolveIssueCodeSchema,
  resolveIssueSchema,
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

  it('validates structured positive-control strain composition and propertiesError on controlSourceWireSchema', () => {
    expect(
      controlSourceWireSchema.safeParse({
        type: 'control',
        id: 1,
        name: 'Batch-1',
        controlType: 'blood',
        targetDensity: 10000,
        targetDensityUnit: 'p/uL',
        targetDensityUnitId: 3,
        strainComposition: '3D7 (60%); Dd2 (40%)',
        strains: [
          { strainId: 1, name: '3D7', percentage: 60 },
          { strainId: 2, name: 'Dd2', percentage: 40 },
        ],
      }).success,
    ).toBe(true)

    // Legacy strain-id-only entry omits percentage
    expect(
      controlSourceWireSchema.safeParse({
        type: 'control',
        id: 2,
        name: 'Legacy-Batch',
        controlType: 'blood',
        strainComposition: '3D7',
        strains: [{ strainId: 1, name: '3D7' }],
      }).success,
    ).toBe(true)

    // Unparseable control properties carries propertiesError and omits strains
    expect(
      controlSourceWireSchema.safeParse({
        type: 'control',
        id: 3,
        name: 'Corrupt-Batch',
        controlType: 'blood',
        propertiesError: 'Invalid control properties JSON',
      }).success,
    ).toBe(true)

    // Rejects invalid strainId, out-of-range percentage, empty strains/propertiesError, and null values
    expect(
      controlSourceWireSchema.safeParse({
        type: 'control',
        id: 4,
        name: 'Bad-StrainId',
        controlType: 'blood',
        strains: [{ strainId: 0, name: '3D7', percentage: 100 }],
      }).success,
    ).toBe(false)
    expect(
      controlSourceWireSchema.safeParse({
        type: 'control',
        id: 5,
        name: 'Bad-Pct',
        controlType: 'blood',
        strains: [{ strainId: 1, name: '3D7', percentage: 101 }],
      }).success,
    ).toBe(false)
    expect(
      controlSourceWireSchema.safeParse({
        type: 'control',
        id: 6,
        name: 'Empty-Strains',
        controlType: 'blood',
        strains: [],
      }).success,
    ).toBe(false)
    expect(
      controlSourceWireSchema.safeParse({
        type: 'control',
        id: 7,
        name: 'Empty-Err',
        controlType: 'blood',
        propertiesError: '',
      }).success,
    ).toBe(false)
    expect(
      controlSourceWireSchema.safeParse({
        type: 'control',
        id: 8,
        name: 'Null-Pct',
        controlType: 'blood',
        strains: [{ strainId: 1, name: '3D7', percentage: null }],
      }).success,
    ).toBe(false)
  })

  it('accepts optional archive fields on a Container and rejects their nulls (ADR 0015)', () => {
    const archived = {
      id: 7,
      containerType: 'cryovial_tube',
      barcode: 'CV-1',
      archivedAt: '2026-11-30 12:00:00',
      archiveReason: 'shipped',
      archivedByUser: { id: 3, name: 'Ada', deactivated: true },
      lastPlacement: { collectionType: 'cryovial_box', collectionId: 2, collectionName: 'Box 2', position: 'A1' },
    }
    expect(integrationContainerWireSchema.safeParse(archived).success).toBe(true)
    expect(integrationContainerWireSchema.safeParse({ ...archived, archiveReason: 'gone' }).success).toBe(false)
    for (const key of ['archivedAt', 'archiveReason', 'archivedByUser', 'lastPlacement'] as const) {
      expect(integrationContainerWireSchema.safeParse({ ...archived, [key]: null }).success).toBe(false)
    }
    expect(
      integrationContainerWireSchema.safeParse({
        ...archived,
        lastPlacement: { ...archived.lastPlacement, extra: true },
      }).success,
    ).toBe(false)
  })

  it('accepts container_archived in resolveIssueCodeSchema and resolveIssueSchema (ADR 0014, ADR 0015)', () => {
    expect(resolveIssueCodeSchema.safeParse('container_archived').success).toBe(true)
    expect(
      resolveIssueSchema.safeParse({
        code: 'container_archived',
        message: 'Container 7 is archived.',
        rowIndex: 0,
        storageContainerId: 7,
      }).success,
    ).toBe(true)
    expect(resolveIssueCodeSchema.safeParse('unknown_issue_code').success).toBe(false)
  })
})
