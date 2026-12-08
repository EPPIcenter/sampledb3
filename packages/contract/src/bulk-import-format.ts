/**
 * Bulk import format description: template columns derived directly from `bulk-import-template.ts`,
 * hand-written storage rules, and runnable example CSVs for each container type.
 */
import {
  BULK_IMPORT_BASE_OPTIONAL_COLUMNS,
  BULK_IMPORT_BASE_TEMPLATE_COLUMNS,
  BULK_IMPORT_CONTAINER_TEMPLATES,
  BULK_IMPORT_HEADER_ALIASES,
  getBulkImportOptionalColumns,
  getBulkImportRequiredColumns,
  getBulkImportTemplateColumns,
  type BulkImportCollectionType,
  type BulkImportColumnName,
  type BulkImportContainerType,
} from './bulk-import-template'
import { escapeCsvCell } from './csv'
import { gridPositionRange } from './grid-position'

export const BULK_IMPORT_CONTAINER_TYPES = [
  'micronix_tube',
  'cryovial_tube',
  'paper',
  'static_well',
  'none',
] as const satisfies readonly BulkImportContainerType[]

export interface BulkImportCollectionFormat {
  /** Direct Collection holding the Container: plate/box for tubes and wells, sheet for paper; omitted for none. */
  immediateCollectionType?: 'micronix_plate' | 'cryovial_box' | 'sheet'
  /** Top-level Collection type(s) stored at a Location (for paper, the sheet's parent box or bag). */
  parentCollectionTypes: BulkImportCollectionType[]
  /** Template column(s) that name the top-level Collection. */
  nameColumns: BulkImportColumnName[]
  /** Template column naming the Sheet (paper only). */
  sheetNameColumn?: 'sheet_name'
  /** Extra column identifying the Collection by barcode (plates and cryovial boxes only). */
  barcodeColumn?: 'collection_barcode'
  /** Valid Grid position range for grid-based Collections. */
  gridPositionRange?: string
}

export interface BulkImportContainerFormatDescription {
  containerType: BulkImportContainerType
  summary: string
  templateColumns: BulkImportColumnName[]
  requiredColumns: string[]
  requiredColumnsWithDefaultStudy: string[]
  optionalColumns: BulkImportColumnName[]
  acceptedExtraColumns: BulkImportColumnName[]
  collection: BulkImportCollectionFormat
  notes: string[]
  exampleCsv: string
}

export interface BulkImportCsvConventions {
  baseColumns: BulkImportColumnName[]
  headerAliases: Record<string, BulkImportColumnName>
  defaultStudyNote: string
  dateFormats: string
  locationNote: string
}

export interface BulkImportStorageRules {
  hierarchy: string
  rules: readonly string[]
  modelingAdvice: readonly string[]
}

/**
 * Hand-written storage rules kept beside the bulk import template definitions.
 * Verified against the database schema, Specimen registration planner, and CONTEXT.md.
 */
export const BULK_IMPORT_STORAGE_RULES: Readonly<BulkImportStorageRules> = {
  hierarchy: 'Specimen -> Container -> Collection -> Location',
  rules: [
    'Container placement by type: micronix_tube and static_well sit in a micronix_plate (plate_name or collection_barcode); cryovial_tube sits in a cryovial_box (box_name or collection_barcode); paper sits on a Sheet (sheet_name) inside one box (box_name) or one bag (bag_name); none registers Specimens without Containers.',
    'A Paper Container always sits on a Sheet (sheet_name is required on import; a Paper cannot be placed directly in a box or bag without a Sheet).',
    'A Sheet belongs to one box or one bag, never both. Multiple Papers can share one Sheet and may use an optional sublabel (unique within that Sheet); never use barcode or grid position for Paper.',
    'Boxes, bags, micronix plates, and cryovial boxes are stored directly at a Location (one with canContainCollections=true) and cannot hold each other — a box cannot contain bags and a bag cannot contain boxes.',
    'Top-level Collection names (micronix_plate, cryovial_box, box, bag) are unique per Collection type across the entire instance, not scoped to a Location. Two bags in different Locations cannot share the same name (for example, use BoxA-Bag-1 and BoxB-Bag-1 instead of Bag-1).',
    'Sheet names are scoped to their parent box or bag, not unique across the instance: different boxes or bags may each have a Sheet-1, and rows naming the same sheet_name in the same box or bag place Papers on that same Sheet.',
    'Tube barcodes (micronix_tube and cryovial_tube) are unique across all tube types in the instance, ignoring case and whitespace. Grid positions (A01–H12 on micronix plates, A01–J10 on cryovial boxes) hold at most one Container per cell.',
    'Subject names are unique within a Study ignoring ASCII case. Repeating (Subject, specimen_type_name, collection_date) adds Containers (aliquots) to the same Specimen rather than creating a second Specimen.',
  ],
  modelingAdvice: [
    'A physical box that holds bags (such as a box of DBS bags on a bench or shelf) is modeled as a Location (with canContainCollections=true), and each bag inside it is a bag Collection stored at that Location with an instance-unique name (for example, prefixed with the box name).',
    'If lab staff do not track separate sheets inside a bag of Papers, confirm a Sheet name convention with them (such as one Sheet per bag, e.g. Sheet-1) before building the CSV.',
    'If a needed Location does not exist yet, create the Location path (with canContainCollections=true on the leaf Location) before assigning new Collections to it.',
  ],
}

export interface BulkImportFormatDescription {
  csvConventions: BulkImportCsvConventions
  storageRules: BulkImportStorageRules
  containerTypes: BulkImportContainerFormatDescription[]
}

function buildExampleCsv(
  containerType: BulkImportContainerType,
  rows: readonly (readonly string[])[],
): string {
  const header = getBulkImportTemplateColumns({ containerType })
  const lines = [
    header.map((cell) => escapeCsvCell(cell)).join(','),
    ...rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(',')),
  ]
  return lines.join('\n')
}

/**
 * Runnable example CSV for each container type, using the exact header columns from
 * `getBulkImportTemplateColumns`. Every example passes `mapBulkImportTemplateCsv` without error.
 */
export const BULK_IMPORT_EXAMPLE_CSVS: Readonly<Record<BulkImportContainerType, string>> = {
  micronix_tube: buildExampleCsv('micronix_tube', [
    ['STUDY1', 'SUBJ-001', 'Plasma', '2024-01-15', 'PLATE-001', 'MTX-10001', 'A01', ''],
    ['STUDY1', 'SUBJ-002', 'Plasma', '2024-01-15', 'PLATE-001', 'MTX-10002', 'A02', 'hemolyzed'],
  ]),
  cryovial_tube: buildExampleCsv('cryovial_tube', [
    ['STUDY1', 'SUBJ-001', 'Whole Blood', '2024-01-15', 'CRYO-BOX-001', '', 'A01', ''],
    ['STUDY1', 'SUBJ-002', 'Whole Blood', '2024-01-15', 'CRYO-BOX-001', 'CRYO-10002', 'A02', 'aliquot 2'],
  ]),
  paper: buildExampleCsv('paper', [
    ['STUDY1', 'SUBJ-001', 'Dried Blood Spot', '2024-01-15', 'DBS-BOX-001', '', 'Sheet-1', 'Spot-A', ''],
    ['STUDY1', 'SUBJ-002', 'Dried Blood Spot', '2024-01-15', '', 'BoxA-Bag-001', 'Sheet-1', '', 'in bag inside BoxA Location'],
  ]),
  static_well: buildExampleCsv('static_well', [
    ['STUDY1', 'SUBJ-001', 'DNA', '2024-01-15', 'PLATE-002', 'A01', ''],
    ['STUDY1', 'SUBJ-002', 'DNA', '2024-01-15', 'PLATE-002', 'A02', 'extracted'],
  ]),
  none: buildExampleCsv('none', [
    ['STUDY1', 'SUBJ-001', 'Whole Blood', '2024-01-15'],
    ['STUDY1', 'SUBJ-002', 'Plasma', ''],
  ]),
}

const CONTAINER_SUMMARIES: Readonly<Record<BulkImportContainerType, string>> = {
  micronix_tube: 'Micronix tube stored in a micronix_plate Collection at an 8x12 grid position.',
  cryovial_tube: 'Cryovial tube stored in a cryovial_box Collection at a 10x10 grid position.',
  paper: 'Paper (e.g. DBS card) stored on a Sheet Collection inside one box or one bag.',
  static_well: 'Static well stored in a micronix_plate Collection at an 8x12 grid position.',
  none: 'Specimens without Containers (registers Subjects and Specimens only).',
}

const CONTAINER_NOTES: Readonly<Record<BulkImportContainerType, readonly string[]>> = {
  micronix_tube: [
    'Named by plate_name (or collection_barcode). A new plate given only collection_barcode takes that barcode as its name.',
    'Tube barcode is required and must be unique across all tubes in the instance (ignoring case and whitespace).',
    'Grid position is required (A01–H12; shorthand like a1 or A1 normalizes to A01).',
  ],
  cryovial_tube: [
    'Named by box_name (or collection_barcode). A new cryovial box given only collection_barcode takes that barcode as its name.',
    'Tube barcode is optional; when provided, it must be unique across all tubes in the instance (ignoring case and whitespace).',
    'Grid position is required (A01–J10; shorthand like a1 or A1 normalizes to A01).',
  ],
  paper: [
    'Every Paper sits on a Sheet (sheet_name is required).',
    'Provide either box_name or bag_name on each row, never both.',
    'Use sublabel (optional, unique within its Sheet) for spot identifiers — never barcode or position.',
    'collection_barcode does not apply to boxes, bags, or sheets.',
  ],
  static_well: [
    'Named by plate_name (or collection_barcode). Shares grid occupancy on a micronix_plate with micronix_tube.',
    'Grid position is required (A01–H12; shorthand like a1 or A1 normalizes to A01).',
  ],
  none: [
    'Creates or reuses Subjects and Specimens with no Containers or Collections.',
  ],
}

function buildCollectionFormat(containerType: BulkImportContainerType): BulkImportCollectionFormat {
  const def = BULK_IMPORT_CONTAINER_TEMPLATES[containerType]
  if (containerType === 'none') {
    return {
      parentCollectionTypes: [],
      nameColumns: [],
    }
  }

  if (containerType === 'paper') {
    return {
      immediateCollectionType: 'sheet',
      parentCollectionTypes: [...def.collectionTypes],
      nameColumns: ['box_name', 'bag_name'],
      sheetNameColumn: 'sheet_name',
    }
  }

  const gridType = containerType === 'cryovial_tube' ? 'cryovial_box' : 'micronix_plate'
  const hasBarcodeColumn = def.acceptedExtraColumns.includes('collection_barcode')

  return {
    immediateCollectionType: gridType,
    parentCollectionTypes: [...def.collectionTypes],
    nameColumns: def.collectionNameColumn ? [def.collectionNameColumn] : [],
    ...(hasBarcodeColumn ? { barcodeColumn: 'collection_barcode' as const } : {}),
    gridPositionRange: gridPositionRange(gridType),
  }
}

export function describeBulkImportFormat(options?: {
  containerType?: BulkImportContainerType
}): BulkImportFormatDescription {
  const selectedTypes: readonly BulkImportContainerType[] = options?.containerType
    ? [options.containerType]
    : BULK_IMPORT_CONTAINER_TYPES

  return {
    csvConventions: {
      baseColumns: [...BULK_IMPORT_BASE_TEMPLATE_COLUMNS],
      headerAliases: { ...BULK_IMPORT_HEADER_ALIASES },
      defaultStudyNote:
        'study_short_code is required on every Subject row unless a default Study is supplied; a non-blank per-row study_short_code overrides the default so one file can span multiple Studies. To import Control Specimens instead of Subject Specimens, include a control_batch_name column (mutually exclusive with study_short_code and subject_name on each row).',
      dateFormats:
        'collection_date is optional. Accepts YYYY-MM-DD (preferred), YYYY/MM/DD, M/D/YYYY, or ISO timestamp (date part kept). Future dates are rejected.',
      locationNote:
        'The CSV template has no Location column. Existing Collections match by name (or collection_barcode); missing Collections are assigned Locations during validation and import.',
    },
    storageRules: {
      hierarchy: BULK_IMPORT_STORAGE_RULES.hierarchy,
      rules: [...BULK_IMPORT_STORAGE_RULES.rules],
      modelingAdvice: [...BULK_IMPORT_STORAGE_RULES.modelingAdvice],
    },
    containerTypes: selectedTypes.map((containerType) => {
      const def = BULK_IMPORT_CONTAINER_TEMPLATES[containerType]
      return {
        containerType,
        summary: CONTAINER_SUMMARIES[containerType],
        templateColumns: getBulkImportTemplateColumns({ containerType }),
        requiredColumns: getBulkImportRequiredColumns({ containerType }),
        requiredColumnsWithDefaultStudy: getBulkImportRequiredColumns({
          containerType,
          defaultStudyShortCode: 'DEFAULT',
        }),
        optionalColumns: [
          ...BULK_IMPORT_BASE_OPTIONAL_COLUMNS,
          ...getBulkImportOptionalColumns(containerType),
        ],
        acceptedExtraColumns: [...def.acceptedExtraColumns],
        collection: buildCollectionFormat(containerType),
        notes: [...CONTAINER_NOTES[containerType]],
        exampleCsv: BULK_IMPORT_EXAMPLE_CSVS[containerType],
      }
    }),
  }
}
