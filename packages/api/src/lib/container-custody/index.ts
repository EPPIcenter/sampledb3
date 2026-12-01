/**
 * Container custody (ADR 0015): the one module that archives Containers and returns them to storage.
 * Every write runs in `withWriteTransaction` and records an Activity event.
 */
export { archiveContainer, type ArchiveContainerInput } from './archive-container'
export { restoreContainer, type RestoreContainerInput } from './restore-container'
export {
  executeBulkArchive,
  previewBulkArchive,
  type BulkArchiveInput,
  type BulkArchivePreviewInput,
} from './bulk-archive'
