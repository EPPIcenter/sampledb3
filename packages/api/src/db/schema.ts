import { sqliteTable, text, integer, real, check, primaryKey, unique, uniqueIndex, index } from 'drizzle-orm/sqlite-core'
import { sql, type InferSelectModel } from 'drizzle-orm'

// Type exports for all database tables
export type User = InferSelectModel<typeof users>
export type Session = InferSelectModel<typeof sessions>
export type Tag = InferSelectModel<typeof tag>
export type Unit = InferSelectModel<typeof unit>
export type Study = InferSelectModel<typeof study>
export type StudySubject = InferSelectModel<typeof studySubject>
export type ControlDefinition = InferSelectModel<typeof controlDefinition>
export type ControlBatch = InferSelectModel<typeof controlBatch>
export type Reagent = InferSelectModel<typeof reagent>
export type CellLine = InferSelectModel<typeof cellLine>
export type Plasmid = InferSelectModel<typeof plasmid>
export type Standard = InferSelectModel<typeof standard>
export type SpecimenType = InferSelectModel<typeof specimenType>
export type Specimen = InferSelectModel<typeof specimen>
export type StorageContainer = InferSelectModel<typeof storageContainer>
export type StorageContainerTag = InferSelectModel<typeof storageContainerTag>
export type Location = InferSelectModel<typeof location>
export type MicronixPlate = InferSelectModel<typeof micronixPlate>
export type MicronixTube = InferSelectModel<typeof micronixTube>
export type CryovialBox = InferSelectModel<typeof cryovialBox>
export type CryovialTube = InferSelectModel<typeof cryovialTube>
export type Box = InferSelectModel<typeof box>
export type Bag = InferSelectModel<typeof bag>
export type Sheet = InferSelectModel<typeof sheet>
export type Paper = InferSelectModel<typeof paper>
export type StaticWell = InferSelectModel<typeof staticWell>
export type Strain = InferSelectModel<typeof strain>
export type StorageType = InferSelectModel<typeof storageType>
export type Settings = InferSelectModel<typeof settings>
export type SpecimenTypeContainerType = InferSelectModel<typeof specimenTypeContainerType>
export type ContainerTypeUnit = InferSelectModel<typeof containerTypeUnit>
export type ContainerDerivation = InferSelectModel<typeof containerDerivation>
export type QpcrExperiment = InferSelectModel<typeof qpcrExperiment>
export type QpcrExperimentTarget = InferSelectModel<typeof qpcrExperimentTarget>
export type QpcrExperimentWell = InferSelectModel<typeof qpcrExperimentWell>
export type QpcrRun = InferSelectModel<typeof qpcrRun>
export type QpcrWellResult = InferSelectModel<typeof qpcrWellResult>
export type QpcrAmplificationData = InferSelectModel<typeof qpcrAmplificationData>
export type OAuthClient = InferSelectModel<typeof oauthClients>
export type OAuthAuthorizationCode = InferSelectModel<typeof oauthAuthorizationCodes>
export type ConnectedApp = InferSelectModel<typeof connectedApps>
export type ApiToken = InferSelectModel<typeof apiTokens>

// Users and authentication
export const users = sqliteTable('users', {
  id: integer('id').primaryKey(),
  email: text('email').notNull().unique(),
  username: text('username').unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull(), // 'admin', 'member', 'viewer'
  createdAt: text('created').notNull().default(sql`current_timestamp`),
  lastLogin: text('last_login'),
  deletedAt: text('deleted_at'), // Soft delete timestamp
  approvedAt: text('approved_at'), // null = pending approval; non-null = approved
})

// A session's cookie value is a random token stored only as its SHA-256 hash in token_hash.
// id is a public id for listing and revoking; it does not authenticate.
export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull(),
  userId: integer('user_id').notNull().references(() => users.id),
  expiresAt: integer('expires_at').notNull(),
}, (table) => ({
  tokenHashIdx: uniqueIndex('sessions_token_hash_idx').on(table.tokenHash),
  userIdIdx: index('sessions_user_id_idx').on(table.userId),
}))

// Tags and Units (Standardized System)
export const tag = sqliteTable('tag', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
})

// Unit table - simplified (conversion and compound unit features removed for now)
export const unit = sqliteTable('unit', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  symbol: text('symbol').notNull().unique(),
  name: text('name').notNull(),
  category: text('category').notNull(), // 'volume', 'mass', 'count', 'concentration', 'other'
})

// Studies and subjects (existing tables)
export const study = sqliteTable('study', {
  id: integer('id').primaryKey(),
  title: text('title').notNull().unique(),
  description: text('description'),
  shortCode: text('short_code').notNull().unique(),
  isLongitudinal: integer('is_longitudinal', { mode: 'boolean' }).notNull(),
  leadPerson: text('lead_person').notNull(),
  created: text('created').notNull(),
  lastUpdated: text('last_updated').notNull(),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  titleIdx: index('study_title_idx').on(table.title),
  shortCodeIdx: index('study_short_code_idx').on(table.shortCode),
}))

export const studySubject = sqliteTable('study_subject', {
  id: integer('id').primaryKey(),
  studyId: integer('study_id').notNull().references(() => study.id),
  name: text('name').notNull(),
  created: text('created').notNull(),
  lastUpdated: text('last_updated').notNull(),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  studyIdIdx: index('study_subject_study_id_idx').on(table.studyId),
  nameIdx: index('study_subject_name_idx').on(table.name),
  studyNameUniq: uniqueIndex('study_subject_study_name_idx').on(table.studyId, table.name),
}))

// Control Production Hierarchy
export const controlDefinition = sqliteTable('control_definition', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  controlType: text('control_type').notNull(), // 'blood', 'plasma_positive', 'plasma_negative', 'antibody', 'extraction', 'negative'
  properties: text('properties', { mode: 'json' }), // JSON field - stores type-specific data (strains, density, etc.)
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  controlTypeCheck: check('control_type_check', sql`${table.controlType} IN ('blood', 'plasma_positive', 'plasma_negative', 'antibody', 'extraction', 'negative')`)
}))

export const controlBatch = sqliteTable('control_batch', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  controlDefinitionId: integer('control_definition_id').notNull().references(() => controlDefinition.id),
  name: text('name').notNull().unique(),
  productionDate: text('production_date'), // DATE as text
  properties: text('properties', { mode: 'json' }),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  controlDefinitionIdIdx: index('control_batch_control_definition_id_idx').on(table.controlDefinitionId),
}))

// Other polymorphic source tables
export const reagent = sqliteTable('reagent', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  reagentType: text('reagent_type').notNull(), // 'antibody', 'primer', etc.
  vendor: text('vendor'),
  catalogNumber: text('catalog_number'),
  lotNumber: text('lot_number'),
  receivedDate: text('received_date'),
  expirationDate: text('expiration_date'),
  storageTemp: text('storage_temp'),
  properties: text('properties', { mode: 'json' }),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
})

export const cellLine = sqliteTable('cell_line', {
  id: integer('id').primaryKey(),
  name: text('name').notNull().unique(),
  species: text('species').notNull(),
  strain: text('strain'),
  source: text('source'),
  properties: text('properties', { mode: 'json' }),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
})

export const plasmid = sqliteTable('plasmid', {
  id: integer('id').primaryKey(),
  name: text('name').notNull().unique(),
  backbone: text('backbone'),
  insertName: text('insert_name'),
  insertSizeBp: integer('insert_size_bp'),
  resistance: text('resistance'),
  source: text('source'),
  properties: text('properties', { mode: 'json' }),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
})

export const standard = sqliteTable('standard', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  standardType: text('standard_type').notNull(),
  manufacturer: text('manufacturer'),
  catalogNumber: text('catalog_number'),
  lotNumber: text('lot_number'),
  properties: text('properties', { mode: 'json' }),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
})

// Specimen types (existing)
export const specimenType = sqliteTable('specimen_type', {
  id: integer('id').primaryKey(),
  name: text('name').notNull().unique(),
  created: text('created').notNull(),
  lastUpdated: text('last_updated').notNull(),
})

// Core specimen table (Refactored for explicit sources)
export const specimen = sqliteTable('specimen', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studySubjectId: integer('study_subject_id').references(() => studySubject.id),
  controlBatchId: integer('control_batch_id').references(() => controlBatch.id),
  specimenTypeId: integer('specimen_type_id').notNull().references(() => specimenType.id),
  collectionDate: text('collection_date'),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  specimenSubjectXorControl: check('specimen_subject_xor_control', sql`
    (${table.studySubjectId} IS NOT NULL AND ${table.controlBatchId} IS NULL) OR
    (${table.studySubjectId} IS NULL AND ${table.controlBatchId} IS NOT NULL)
  `),
  studySubjectIdIdx: index('specimen_study_subject_id_idx').on(table.studySubjectId),
  controlBatchIdIdx: index('specimen_control_batch_id_idx').on(table.controlBatchId),
  collectionDateIdx: index('specimen_collection_date_idx').on(table.collectionDate),
  specimenTypeIdIdx: index('specimen_specimen_type_id_idx').on(table.specimenTypeId),
  // One collection event, one Specimen. Production databases that predate these indexes
  // hold duplicates, so migrations do not add them there.
  subjectTypeDateUniq: uniqueIndex('idx_specimen_study_subject_type_date')
    .on(table.studySubjectId, table.specimenTypeId, table.collectionDate)
    .where(sql`${table.studySubjectId} IS NOT NULL`),
  controlBatchTypeDateUniq: uniqueIndex('idx_specimen_control_batch_type_date')
    .on(table.controlBatchId, table.specimenTypeId, table.collectionDate)
    .where(sql`${table.controlBatchId} IS NOT NULL`),
}))

export const storageContainer = sqliteTable('storage_container', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  specimenId: integer('specimen_id').notNull().references(() => specimen.id),
  comment: text('comment'),
  totalQuantity: real('total_quantity').default(1.0),
  remainingQuantity: real('remaining_quantity').default(1.0),
  unitId: integer('unit_id').notNull().references(() => unit.id),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
  // Custody (ADR 0015): set while the Container is an Archived container, cleared on Return to storage.
  archivedAt: text('archived_at'),
  archivedBy: integer('archived_by').references(() => users.id),
  archiveReason: text('archive_reason'),
  // Last-known placement snapshot. No foreign keys, so an emptied Collection can still be deleted.
  archivedFromCollectionType: text('archived_from_collection_type'),
  archivedFromCollectionId: integer('archived_from_collection_id'),
  archivedFromCollectionName: text('archived_from_collection_name'),
  archivedFromPosition: text('archived_from_position'),
  archivedFromLocationPath: text('archived_from_location_path'),
}, (table) => ({
  specimenIdIdx: index('storage_container_specimen_id_idx').on(table.specimenId),
  archivedAtIdx: index('storage_container_archived_at_idx')
    .on(table.archivedAt)
    .where(sql`${table.archivedAt} IS NOT NULL`),
}))

export const storageContainerTag = sqliteTable('storage_container_tag', {
  storageContainerId: integer('storage_container_id').notNull().references(() => storageContainer.id),
  tagId: integer('tag_id').notNull().references(() => tag.id),
}, (t) => ({
  pk: primaryKey(t.storageContainerId, t.tagId),
  tagIdIdx: index('storage_container_tag_tag_id_idx').on(t.tagId),
}))

// Locations (hierarchical parent-child structure)
// Only root locations (parent_id IS NULL) have storage_type_id
// Using type assertion to handle circular reference
const locationTable = sqliteTable('location', {
  id: integer('id').primaryKey(),
  parentId: integer('parent_id').references((): any => locationTable),
  name: text('name').notNull(),
  storageTypeId: text('storage_type_id'), // Only required for root locations (parent_id IS NULL)
  description: text('description'),
  canContainCollections: integer('can_contain_collections', { mode: 'boolean' }).notNull().default(false),
  path: text('path'), // Materialized path for performance
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
  // External Location (#185): set only on a root Location; descendants inherit it.
  isExternal: integer('is_external', { mode: 'boolean' }).notNull().default(false),
}, (table) => ({
  parentNameUnique: unique().on(table.parentId, table.name),
  parentIdIdx: index('idx_location_parent_id').on(table.parentId),
  pathIdx: index('idx_location_path').on(table.path),
  storageTypeConstraint: check('storage_type_constraint', sql`(${table.parentId} IS NULL AND ${table.storageTypeId} IS NOT NULL) OR (${table.parentId} IS NOT NULL AND ${table.storageTypeId} IS NULL)`),
}))

export const location = locationTable

// Container collections
export const micronixPlate = sqliteTable('micronix_plate', {
  id: integer('id').primaryKey(),
  locationId: integer('location_id').notNull().references(() => location.id),
  name: text('name').notNull().unique(),
  barcode: text('barcode').unique(),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  locationIdIdx: index('micronix_plate_location_id_idx').on(table.locationId),
}))

export const micronixTube = sqliteTable('micronix_tube', {
  id: integer('id').primaryKey().references(() => storageContainer.id),
  // NULL only for an Archived container (ADR 0015).
  collectionId: integer('collection_id').references(() => micronixPlate.id),
  barcode: text('barcode').notNull().unique(),
  position: text('position'),
}, (table) => ({
  positionRequiresCollection: check('micronix_tube_position_requires_collection', sql`${table.collectionId} IS NOT NULL OR ${table.position} IS NULL`),
  collectionPositionUniq: uniqueIndex('micronix_tube_collection_position_idx')
    .on(table.collectionId, table.position)
    .where(sql`${table.position} IS NOT NULL`),
  collectionIdIdx: index('micronix_tube_collection_id_idx').on(table.collectionId),
  // Serves the case-insensitive barcode check (findContainersByBarcode with ignoreCase),
  // which compares lower(trim(barcode)); SQLite uses the index only for that exact expression.
  barcodeFoldedIdx: index('micronix_tube_barcode_folded_idx').on(sql`lower(trim(${table.barcode}))`),
}))

export const cryovialBox = sqliteTable('cryovial_box', {
  id: integer('id').primaryKey(),
  locationId: integer('location_id').notNull().references(() => location.id),
  name: text('name').notNull().unique(),
  barcode: text('barcode').unique(),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  locationIdIdx: index('cryovial_box_location_id_idx').on(table.locationId),
}))

export const cryovialTube = sqliteTable('cryovial_tube', {
  id: integer('id').primaryKey().references(() => storageContainer.id),
  // NULL only for an Archived container (ADR 0015).
  collectionId: integer('collection_id').references(() => cryovialBox.id),
  barcode: text('barcode'),
  position: text('position'),
}, (table) => ({
  positionRequiresCollection: check('cryovial_tube_position_requires_collection', sql`${table.collectionId} IS NOT NULL OR ${table.position} IS NULL`),
  collectionPositionUniq: uniqueIndex('cryovial_tube_collection_position_idx')
    .on(table.collectionId, table.position)
    .where(sql`${table.position} IS NOT NULL`),
  collectionIdIdx: index('cryovial_tube_collection_id_idx').on(table.collectionId),
  barcodeIdx: index('cryovial_tube_barcode_idx').on(table.barcode),
  // See micronix_tube_barcode_folded_idx.
  barcodeFoldedIdx: index('cryovial_tube_barcode_folded_idx').on(sql`lower(trim(${table.barcode}))`),
}))

export const box = sqliteTable('box', {
  id: integer('id').primaryKey(),
  locationId: integer('location_id').notNull().references(() => location.id),
  name: text('name').notNull().unique(),
  created: text('created').notNull(),
  lastUpdated: text('last_updated').notNull(),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
})

export const bag = sqliteTable('bag', {
  id: integer('id').primaryKey(),
  locationId: integer('location_id').notNull().references(() => location.id),
  name: text('name').notNull().unique(),
  created: text('created').notNull(),
  lastUpdated: text('last_updated').notNull(),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  locationIdIdx: index('bag_location_id_idx').on(table.locationId),
}))

export const sheet = sqliteTable('sheet', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  boxId: integer('box_id').references(() => box.id),
  bagId: integer('bag_id').references(() => bag.id),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (t) => ({
  sheetParentCheck: check('sheet_parent_check', sql`
    (${t.boxId} IS NOT NULL AND ${t.bagId} IS NULL) OR
    (${t.boxId} IS NULL AND ${t.bagId} IS NOT NULL) OR
    (${t.boxId} IS NULL AND ${t.bagId} IS NULL)
  `),
  unq: unique().on(t.name, t.boxId, t.bagId),
  boxNameUniq: uniqueIndex('sheet_box_name_idx').on(t.boxId, t.name).where(sql`${t.boxId} IS NOT NULL`),
  // Sheets by box use sheet_box_name_idx: `box_id = ?` implies its `box_id IS NOT NULL`.
  bagIdIdx: index('sheet_bag_id_idx').on(t.bagId),
}))

export const paper = sqliteTable('paper', {
  id: integer('id').primaryKey().references(() => storageContainer.id),
  // NULL only for an Archived container (ADR 0015).
  sheetId: integer('sheet_id').references(() => sheet.id),
  sublabel: text('sublabel'),
}, (table) => ({
  sheetIdSublabelIdx: index('paper_sheet_id_sublabel_idx').on(table.sheetId, table.sublabel),
  sublabelIdx: index('paper_sublabel_idx').on(table.sublabel),
}))

export const staticWell = sqliteTable('static_well', {
  id: integer('id').primaryKey().references(() => storageContainer.id),
  // NULL only for an Archived container (ADR 0015).
  collectionId: integer('collection_id').references(() => micronixPlate.id),
  position: text('position'),
}, (table) => ({
  positionRequiresCollection: check('static_well_position_requires_collection', sql`${table.collectionId} IS NOT NULL OR ${table.position} IS NULL`),
  collectionPositionUniq: uniqueIndex('static_well_collection_position_idx')
    .on(table.collectionId, table.position)
    .where(sql`${table.position} IS NOT NULL`),
  collectionIdIdx: index('static_well_collection_id_idx').on(table.collectionId),
}))

// Additional reference tables
export const strain = sqliteTable('strain', {
  id: integer('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description'),
})

export const storageType = sqliteTable('storage_type', {
  id: integer('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description'),
})

export const schemaVersion = sqliteTable('schema_version', {
  version: integer('version').notNull(),
})

// Application settings (user-configurable defaults)
// userId is NULL for system-wide settings, set for user-specific settings
export const settings = sqliteTable('settings', {
  key: text('key').notNull(),
  userId: integer('user_id').references(() => users.id), // nullable for system settings
  value: text('value', { mode: 'json' }).notNull(),
}, (table) => ({
  pk: primaryKey(table.key, table.userId), // Composite primary key
  // Index for efficient user settings lookup
  userIdIdx: index('settings_user_id_idx').on(table.userId),
}))

// Constraint junction tables
export const specimenTypeContainerType = sqliteTable('specimen_type_container_type', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  specimenTypeId: integer('specimen_type_id').notNull().references(() => specimenType.id, { onDelete: 'cascade' }),
  containerType: text('container_type').notNull(), // 'paper', 'cryovial_tube', 'micronix_tube', 'static_well'
  created: text('created').notNull().default(sql`current_timestamp`),
}, (table) => ({
  uniqueCombination: unique().on(table.specimenTypeId, table.containerType),
  containerTypeCheck: check('container_type_check', sql`${table.containerType} IN ('paper', 'cryovial_tube', 'micronix_tube', 'static_well')`)
}))

export const containerTypeUnit = sqliteTable('container_type_unit', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  containerType: text('container_type').notNull(), // 'paper', 'cryovial_tube', 'micronix_tube', 'static_well'
  unitId: integer('unit_id').notNull().references(() => unit.id, { onDelete: 'cascade' }),
  created: text('created').notNull().default(sql`current_timestamp`),
}, (table) => ({
  uniqueCombination: unique().on(table.containerType, table.unitId),
  containerTypeCheck: check('container_type_check', sql`${table.containerType} IN ('paper', 'cryovial_tube', 'micronix_tube', 'static_well')`)
}))

// Container derivations: track parent/child relationships between storage containers
export const containerDerivation = sqliteTable('container_derivation', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  parentContainerId: integer('parent_container_id').notNull().references(() => storageContainer.id),
  childContainerId: integer('child_container_id').notNull().references(() => storageContainer.id),
  derivationType: text('derivation_type').notNull(),
  derivationDate: text('derivation_date'),
  operatorId: integer('operator_id').references(() => users.id),
  protocol: text('protocol'),
  notes: text('notes'),
  properties: text('properties', { mode: 'json' }),
  created: text('created').notNull().default(sql`current_timestamp`),
}, (table) => ({
  parentChildCheck: check(
    'container_derivation_parent_child_check',
    sql`${table.parentContainerId} != ${table.childContainerId}`,
  ),
  childUnique: unique('container_derivation_child_unique').on(table.childContainerId),
  parentIdx: index('idx_container_derivation_parent').on(table.parentContainerId),
  childIdx: index('idx_container_derivation_child').on(table.childContainerId),
  typeIdx: index('idx_container_derivation_type').on(table.derivationType),
  dateIdx: index('idx_container_derivation_date').on(table.derivationDate),
}))

// Error logging table
export const errorLogs = sqliteTable('error_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  timestamp: text('timestamp').notNull().default(sql`current_timestamp`),
  source: text('source').notNull(), // 'frontend' | 'backend'
  level: text('level').notNull(), // 'error' | 'warning' | 'info'
  message: text('message').notNull(),
  errorCode: text('error_code'),
  stack: text('stack'),
  context: text('context', { mode: 'json' }), // JSON field for additional context
  userId: integer('user_id'), // Optional user ID if available
  url: text('url'), // Request URL for backend, page URL for frontend
  userAgent: text('user_agent'),
  resolved: integer('resolved', { mode: 'boolean' }).notNull().default(false),
  resolvedAt: text('resolved_at'),
  resolvedBy: integer('resolved_by'), // User ID who resolved it
}, (table) => ({
  timestampIdx: index('error_logs_timestamp_idx').on(table.timestamp),
  sourceIdx: index('error_logs_source_idx').on(table.source),
  levelIdx: index('error_logs_level_idx').on(table.level),
  resolvedIdx: index('error_logs_resolved_idx').on(table.resolved),
}))

// qPCR experiments: plate layout + template + results workflow
export const qpcrExperiment = sqliteTable('qpcr_experiment', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name'),
  templateFormat: text('template_format').notNull(), // 'biorad' | 'quant_studio'
  status: text('status').notNull(), // 'setup' | 'in_progress' | 'results_uploaded'
  standardLayout: text('standard_layout', { mode: 'json' }), // optional mapping of positions to standard labels / control batch
  plateBarcode: text('plate_barcode'),
  instrumentType: text('instrument_type'),
  created: text('created').notNull().default(sql`current_timestamp`),
  lastUpdated: text('last_updated').notNull().default(sql`current_timestamp`),
  createdBy: integer('created_by').references(() => users.id),
  updatedBy: integer('updated_by').references(() => users.id),
}, (table) => ({
  statusIdx: index('qpcr_experiment_status_idx').on(table.status),
}))

// qPCR experiment targets: multiple targets per experiment (multiplex)
export const qpcrExperimentTarget = sqliteTable(
  'qpcr_experiment_target',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    qpcrExperimentId: integer('qpcr_experiment_id')
      .notNull()
      .references(() => qpcrExperiment.id, { onDelete: 'cascade' }),
    targetName: text('target_name').notNull(),
    fluorophore: text('fluorophore'),
    reporter: text('reporter'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => ({
    experimentTargetUnique: unique('qpcr_experiment_target_unique').on(
      table.qpcrExperimentId,
      table.targetName
    ),
    experimentIdx: index('qpcr_experiment_target_experiment_idx').on(table.qpcrExperimentId),
  })
)

export const qpcrExperimentWell = sqliteTable('qpcr_experiment_well', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  qpcrExperimentId: integer('qpcr_experiment_id').notNull().references(() => qpcrExperiment.id, { onDelete: 'cascade' }),
  wellPosition: text('well_position').notNull(), // e.g. A01
  barcode: text('barcode'),
  storageContainerId: integer('storage_container_id').references(() => storageContainer.id),
  specimenId: integer('specimen_id').references(() => specimen.id),
  // Result fields (filled on results upload)
  contentType: text('content_type'), // 'standard' | 'unknown' | 'negative'
  standardDensity: real('standard_density'),
  cq: real('cq'),
  startingQuantity: real('starting_quantity'),
  cqMean: real('cq_mean'),
  rawSampleName: text('raw_sample_name'),
}, (table) => ({
  experimentWellUnique: unique('qpcr_experiment_well_unique').on(table.qpcrExperimentId, table.wellPosition),
  experimentIdx: index('qpcr_experiment_well_experiment_idx').on(table.qpcrExperimentId),
  specimenIdx: index('qpcr_experiment_well_specimen_idx').on(table.specimenId),
}))

// qPCR run: one per uploaded result file
export const qpcrRun = sqliteTable('qpcr_run', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  qpcrExperimentId: integer('qpcr_experiment_id').notNull().references(() => qpcrExperiment.id, { onDelete: 'cascade' }),
  instrumentType: text('instrument_type').notNull(), // 'Biorad_CFX' | 'QuantStudio'
  runStartedAt: text('run_started_at'),
  runEndedAt: text('run_ended_at'),
  experimentName: text('experiment_name'),
  fileName: text('file_name'),
  created: text('created').notNull().default(sql`current_timestamp`),
  slope: real('slope'),
  yIntercept: real('y_intercept'),
  rSquared: real('r_squared'),
  efficiency: real('efficiency'),
}, (table) => ({
  experimentIdx: index('qpcr_run_experiment_idx').on(table.qpcrExperimentId),
}))

// qPCR well result: per-well, per-target result from a run
export const qpcrWellResult = sqliteTable('qpcr_well_result', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  qpcrRunId: integer('qpcr_run_id').notNull().references(() => qpcrRun.id, { onDelete: 'cascade' }),
  wellPosition: text('well_position').notNull(),
  targetName: text('target_name'),
  sampleBarcode: text('sample_barcode'),
  task: text('task'), // STANDARD | NTC | UNKNOWN
  cq: real('cq'),
  quantity: real('quantity'),
  standardQuantity: real('standard_quantity'),
  ampStatus: text('amp_status'),
}, (table) => ({
  runWellTargetUnique: unique('qpcr_well_result_run_well_target_unique').on(table.qpcrRunId, table.wellPosition, table.targetName),
  runIdx: index('qpcr_well_result_run_idx').on(table.qpcrRunId),
}))

// qPCR amplification data: cycle-by-cycle (QuantStudio); optional
export const qpcrAmplificationData = sqliteTable('qpcr_amplification_data', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  qpcrWellResultId: integer('qpcr_well_result_id').notNull().references(() => qpcrWellResult.id, { onDelete: 'cascade' }),
  cycle: integer('cycle').notNull(),
  rn: real('rn'),
  deltaRn: real('delta_rn'),
}, (table) => ({
  wellResultIdx: index('qpcr_amplification_data_well_result_idx').on(table.qpcrWellResultId),
}))

// Registered OAuth 2.1 public clients (Dynamic Client Registration, loopback redirect URIs only)
export const oauthClients = sqliteTable('oauth_clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  redirectUris: text('redirect_uris', { mode: 'json' }).$type<string[]>().notNull(),
  createdAt: text('created_at').notNull().default(sql`current_timestamp`),
}, (table) => ({
  createdAtIdx: index('oauth_clients_created_at_idx').on(table.createdAt),
}))

// Single-use OAuth 2.1 authorization codes (PKCE S256 required; raw code stored only as SHA-256 hex hash)
export const oauthAuthorizationCodes = sqliteTable('oauth_authorization_codes', {
  id: text('id').primaryKey(),
  codeHash: text('code_hash').notNull(),
  clientId: text('client_id').notNull().references(() => oauthClients.id, { onDelete: 'cascade' }),
  userId: integer('user_id').notNull().references(() => users.id),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  codeChallengeMethod: text('code_challenge_method').notNull(),
  resource: text('resource'),
  scope: text('scope'),
  expiresAt: integer('expires_at').notNull(),
  usedAt: text('used_at'),
  createdAt: text('created_at').notNull().default(sql`current_timestamp`),
}, (table) => ({
  codeHashIdx: uniqueIndex('oauth_authorization_codes_code_hash_idx').on(table.codeHash),
  expiresAtIdx: index('oauth_authorization_codes_expires_at_idx').on(table.expiresAt),
  userIdIdx: index('oauth_authorization_codes_user_id_idx').on(table.userId),
}))

// Connected apps: one connection per approved client + user.
// Access and refresh tokens are stored only as SHA-256 hex hashes; id is the public id logged on MCP requests.
export const connectedApps = sqliteTable('connected_apps', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id),
  clientId: text('client_id').notNull().references(() => oauthClients.id),
  accessTokenHash: text('access_token_hash').notNull(),
  accessTokenExpiresAt: integer('access_token_expires_at').notNull(),
  refreshTokenHash: text('refresh_token_hash'),
  previousRefreshTokenHash: text('previous_refresh_token_hash'),
  refreshTokenExpiresAt: integer('refresh_token_expires_at'),
  scope: text('scope'),
  createdAt: text('created_at').notNull().default(sql`current_timestamp`),
  lastUsedAt: text('last_used_at'),
  revokedAt: text('revoked_at'),
}, (table) => ({
  accessTokenHashIdx: uniqueIndex('connected_apps_access_token_hash_idx').on(table.accessTokenHash),
  refreshTokenHashIdx: uniqueIndex('connected_apps_refresh_token_hash_idx').on(table.refreshTokenHash),
  previousRefreshTokenHashIdx: index('connected_apps_previous_refresh_token_hash_idx').on(table.previousRefreshTokenHash),
  userIdIdx: index('connected_apps_user_id_idx').on(table.userId),
  clientIdIdx: index('connected_apps_client_id_idx').on(table.clientId),
}))

// History of rotated refresh token hashes per Connected app for multi-rotation reuse detection.
export const connectedAppRotatedRefreshTokens = sqliteTable('connected_app_rotated_refresh_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  connectedAppId: text('connected_app_id')
    .notNull()
    .references(() => connectedApps.id, { onDelete: 'cascade' }),
  rotatedAt: text('rotated_at').notNull().default(sql`current_timestamp`),
}, (table) => ({
  connectedAppIdIdx: index('connected_app_rotated_refresh_tokens_app_id_idx').on(table.connectedAppId),
}))

// Short-lived single-file transfer links for MCP export downloads (#153) and uploads (#154, #156).
// Raw transfer tokens (>= 256 bits) are stored only as SHA-256 hex hashes; file bytes live in the
// staging directory beside the database file, never in SQLite.
export const transfers = sqliteTable('transfers', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull(),
  direction: text('direction').notNull(),
  purpose: text('purpose').notNull(),
  userId: integer('user_id').notNull().references(() => users.id),
  connectedAppId: text('connected_app_id').notNull().references(() => connectedApps.id),
  fileName: text('file_name').notNull(),
  contentType: text('content_type').notNull(),
  storageKey: text('storage_key').notNull(),
  sizeBytes: integer('size_bytes'),
  contentSha256: text('content_sha256'),
  validatedContentSha256: text('validated_content_sha256'),
  metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  expiresAt: integer('expires_at').notNull(),
  uploadedAt: text('uploaded_at'),
  consumedAt: text('consumed_at'),
  createdAt: text('created_at').notNull().default(sql`current_timestamp`),
}, (table) => ({
  tokenHashIdx: uniqueIndex('transfers_token_hash_idx').on(table.tokenHash),
  expiresAtIdx: index('transfers_expires_at_idx').on(table.expiresAt),
  userIdIdx: index('transfers_user_id_idx').on(table.userId),
  connectedAppIdIdx: index('transfers_connected_app_id_idx').on(table.connectedAppId),
}))

// Activity log: one row per logical action (data mutations, imports, moves, deletes, reference data,
// security, settings, Connected app events). Written in the same transaction as the change.
// connected_app_id intentionally has no FK so pruning expired Connected apps does not fail or clear history.
export const activityEvents = sqliteTable('activity_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  occurredAt: text('occurred_at').notNull().default(sql`current_timestamp`),
  category: text('category').$type<
    'data' | 'import' | 'move' | 'delete' | 'reference' | 'security' | 'settings' | 'connected_app'
  >().notNull(),
  action: text('action').notNull(),
  outcome: text('outcome').$type<'succeeded' | 'partial' | 'failed' | 'denied'>().notNull().default('succeeded'),
  actorType: text('actor_type').$type<'user' | 'system' | 'anonymous'>().notNull(),
  actorUserId: integer('actor_user_id').references(() => users.id),
  actorName: text('actor_name'),
  actorRole: text('actor_role').$type<'admin' | 'member' | 'viewer'>(),
  channel: text('channel').$type<'web' | 'mcp' | 'transfer' | 'system'>().notNull(),
  connectedAppId: text('connected_app_id'),
  connectedAppName: text('connected_app_name'),
  targetType: text('target_type'),
  targetId: text('target_id'),
  targetLabel: text('target_label'),
  requestId: text('request_id'),
  summary: text('summary', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  redactedAt: text('redacted_at'),
  redactedBy: integer('redacted_by').references(() => users.id),
  count: integer('count').notNull().default(1),
}, (table) => ({
  occurredAtIdIdx: index('idx_activity_events_occurred_at_id').on(table.occurredAt, table.id),
  actorOccurredIdx: index('idx_activity_events_actor_occurred').on(table.actorUserId, table.occurredAt),
  categoryOccurredIdx: index('idx_activity_events_category_occurred').on(table.category, table.occurredAt),
  actionOccurredIdx: index('idx_activity_events_action_occurred').on(table.action, table.occurredAt),
  connectedAppIdx: index('idx_activity_events_connected_app').on(table.connectedAppId, table.id),
  requestIdIdx: index('idx_activity_events_request_id').on(table.requestId),
}))

// Many-to-many links from each Activity event to every record it touched (backs per-record History).
export const activityEventTargets = sqliteTable('activity_event_targets', {
  eventId: integer('event_id').notNull().references(() => activityEvents.id, { onDelete: 'cascade' }),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  relation: text('relation').notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.entityType, table.entityId, table.eventId, table.relation] }),
  eventIdIdx: index('idx_activity_event_targets_event_id').on(table.eventId),
}))

// Service tokens for the read-only integration API (/api/integrations/v1, ADR 0014).
// Raw tokens (>= 256 bits) are stored only as SHA-256 hex hashes; id is a public id for listing,
// revoking, and request logging.
export const apiTokens = sqliteTable('api_tokens', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull(),
  scope: text('scope').notNull().default('integrations:read'),
  createdBy: integer('created_by').references(() => users.id),
  createdAt: text('created_at').notNull().default(sql`current_timestamp`),
  lastUsedAt: text('last_used_at'),
  expiresAt: integer('expires_at'),
  revokedAt: text('revoked_at'),
}, (table) => ({
  tokenHashIdx: uniqueIndex('api_tokens_token_hash_idx').on(table.tokenHash),
  createdByIdx: index('api_tokens_created_by_idx').on(table.createdBy),
}))

// Proposed MCP write change plans (propose_changes -> apply_changes).
// Each plan is bound to the user and Connected app that proposed it, stores validated
// typed operations, a readable diff, and a precondition snapshot for staleness checks.
export const mcpChangePlans = sqliteTable('mcp_change_plans', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id),
  connectedAppId: text('connected_app_id').notNull().references(() => connectedApps.id),
  status: text('status').$type<'pending' | 'approved' | 'rejected' | 'applied'>().notNull().default('pending'),
  operationsJson: text('operations_json').notNull(),
  diffJson: text('diff_json').notNull(),
  preconditionsJson: text('preconditions_json').notNull(),
  expiresAt: integer('expires_at').notNull(),
  createdAt: text('created_at').notNull().default(sql`current_timestamp`),
  approvedAt: text('approved_at'),
  approvedBy: integer('approved_by').references(() => users.id),
  rejectedAt: text('rejected_at'),
  rejectedBy: integer('rejected_by').references(() => users.id),
  appliedAt: text('applied_at'),
}, (table) => ({
  userIdIdx: index('mcp_change_plans_user_id_idx').on(table.userId),
  connectedAppIdIdx: index('mcp_change_plans_connected_app_id_idx').on(table.connectedAppId),
  expiresAtIdx: index('mcp_change_plans_expires_at_idx').on(table.expiresAt),
  statusIdx: index('mcp_change_plans_status_idx').on(table.status),
}))
