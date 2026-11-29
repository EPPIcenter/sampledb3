import { z } from 'zod'
import {
  BULK_IMPORT_CONTAINER_TYPES,
  describeBulkImportFormat,
  type BulkImportFormatDescription,
} from '@sampledb/contract'
import { defineMcpTool } from '../types'

const containerTypeSchema = z.enum(BULK_IMPORT_CONTAINER_TYPES)

const describeImportFormatInputSchema = z.object({
  containerType: containerTypeSchema
    .optional()
    .describe(
      'Optional container type to narrow the template and example CSV (omit to return all container types).',
    ),
})

const describeImportFormatOutputSchema = z.object({
  csvConventions: z.object({
    baseColumns: z.array(z.string()),
    headerAliases: z.record(z.string(), z.string()),
    defaultStudyNote: z.string(),
    dateFormats: z.string(),
    locationNote: z.string(),
  }),
  storageRules: z.object({
    hierarchy: z.string(),
    rules: z.array(z.string()),
    modelingAdvice: z.array(z.string()),
  }),
  containerTypes: z.array(
    z.object({
      containerType: containerTypeSchema,
      summary: z.string(),
      templateColumns: z.array(z.string()),
      requiredColumns: z.array(z.string()),
      requiredColumnsWithDefaultStudy: z.array(z.string()),
      optionalColumns: z.array(z.string()),
      acceptedExtraColumns: z.array(z.string()),
      collection: z.object({
        immediateCollectionType: z
          .enum(['micronix_plate', 'cryovial_box', 'sheet'])
          .optional(),
        parentCollectionTypes: z.array(
          z.enum(['micronix_plate', 'cryovial_box', 'box', 'bag']),
        ),
        nameColumns: z.array(z.string()),
        sheetNameColumn: z.literal('sheet_name').optional(),
        barcodeColumn: z.literal('collection_barcode').optional(),
        gridPositionRange: z.string().optional(),
      }),
      notes: z.array(z.string()),
      exampleCsv: z.string(),
    }),
  ),
})

export const describeImportFormatTool = defineMcpTool({
  name: 'describe_import_format',
  title: 'Describe Import Format',
  description:
    'Return the bulk import CSV template columns for each container type, the SampleDB storage modeling rules, and a runnable example CSV for each container type.',
  access: 'read',
  inputSchema: describeImportFormatInputSchema,
  outputSchema: describeImportFormatOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: (args) => {
    const payload: BulkImportFormatDescription = describeBulkImportFormat(
      args.containerType ? { containerType: args.containerType } : undefined,
    )

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(payload, null, 2),
        },
      ],
      structuredContent: payload as unknown as Record<string, unknown>,
    }
  },
})
