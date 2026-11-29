import { afterEach, describe, expect, it } from 'vitest'
import {
  BULK_IMPORT_CONTAINER_TYPES,
  getBulkImportRequiredColumns,
  getBulkImportTemplateColumns,
  mapBulkImportTemplateCsv,
  type BulkImportFormatDescription,
} from '@sampledb/contract'
import { setupMcpTest, type McpTestContext } from '../helpers/mcp-test-client'

function parseToolJson<T>(result: Awaited<ReturnType<McpTestContext['client']['callTool']>>): {
  text: string
  payload: T
} {
  const textBlock = (result.content as Array<{ type: string; text?: string }>).find(
    (c) => c.type === 'text',
  )
  expect(textBlock?.text).toBeDefined()
  const text = textBlock!.text!
  return { text, payload: JSON.parse(text) as T }
}

describe('MCP describe_import_format tool', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  it('carries the read-only annotation and works for a viewer', async () => {
    ctx = await setupMcpTest({
      user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
    })

    const listed = await ctx.client.listTools()
    const tool = listed.tools.find((t) => t.name === 'describe_import_format')
    expect(tool).toBeDefined()
    expect(tool?.annotations?.readOnlyHint).toBe(true)

    const result = await ctx.client.callTool({
      name: 'describe_import_format',
      arguments: {},
    })
    expect(result.isError).not.toBe(true)

    const { text, payload } = parseToolJson<BulkImportFormatDescription>(result)
    expect(payload.containerTypes.map((c) => c.containerType)).toEqual([...BULK_IMPORT_CONTAINER_TYPES])
    expect(text.length).toBeLessThan(16_000)
  })

  it('lists the same required and template columns per container type as the template generator', async () => {
    ctx = await setupMcpTest()

    const result = await ctx.client.callTool({
      name: 'describe_import_format',
      arguments: {},
    })
    expect(result.isError).not.toBe(true)

    const { payload } = parseToolJson<BulkImportFormatDescription>(result)
    expect(payload.containerTypes).toHaveLength(5)

    for (const entry of payload.containerTypes) {
      expect(entry.templateColumns).toEqual(
        getBulkImportTemplateColumns({ containerType: entry.containerType }),
      )
      expect(entry.requiredColumns).toEqual(
        getBulkImportRequiredColumns({ containerType: entry.containerType }),
      )
      expect(entry.requiredColumnsWithDefaultStudy).toEqual(
        getBulkImportRequiredColumns({
          containerType: entry.containerType,
          defaultStudyShortCode: 'ST1',
        }),
      )
    }

    // Independent known-good checks so assertions are not purely derived from the contract helper.
    const byType = new Map(payload.containerTypes.map((c) => [c.containerType, c]))
    expect(byType.get('micronix_tube')?.requiredColumns).toEqual([
      'study_short_code',
      'subject_name',
      'specimen_type_name',
      'plate_name',
      'barcode',
      'position',
    ])
    expect(byType.get('paper')?.requiredColumns).toEqual([
      'study_short_code',
      'subject_name',
      'specimen_type_name',
      'box_name or bag_name',
      'sheet_name',
    ])
  })

  it('returns storage rules and example CSVs that each pass through the shared template mapper without error', async () => {
    ctx = await setupMcpTest()

    const result = await ctx.client.callTool({
      name: 'describe_import_format',
      arguments: {},
    })
    expect(result.isError).not.toBe(true)

    const { payload } = parseToolJson<BulkImportFormatDescription>(result)

    const rulesText = [
      payload.storageRules.hierarchy,
      ...payload.storageRules.rules,
      ...payload.storageRules.modelingAdvice,
    ].join('\n')
    expect(rulesText).toMatch(/Paper.*Sheet/i)
    expect(rulesText).toMatch(/Sheet.*one box or one bag/i)
    expect(rulesText).toMatch(/cannot hold each other/i)
    expect(rulesText).toMatch(/unique per Collection type across the entire instance/i)
    expect(rulesText).toMatch(/physical box that holds bags.*Location/i)

    for (const entry of payload.containerTypes) {
      const mapped = mapBulkImportTemplateCsv(entry.exampleCsv, {
        containerType: entry.containerType,
      })
      expect(mapped.ok).toBe(true)
    }
  })

  it('can filter the description to a single containerType', async () => {
    ctx = await setupMcpTest()

    const result = await ctx.client.callTool({
      name: 'describe_import_format',
      arguments: { containerType: 'paper' },
    })
    expect(result.isError).not.toBe(true)

    const { payload } = parseToolJson<BulkImportFormatDescription>(result)
    expect(payload.containerTypes.map((c) => c.containerType)).toEqual(['paper'])
    expect(payload.containerTypes[0]?.collection).toEqual({
      immediateCollectionType: 'sheet',
      parentCollectionTypes: ['box', 'bag'],
      nameColumns: ['box_name', 'bag_name'],
      sheetNameColumn: 'sheet_name',
    })
    expect(payload.storageRules.rules.length).toBeGreaterThan(0)
  })
})
