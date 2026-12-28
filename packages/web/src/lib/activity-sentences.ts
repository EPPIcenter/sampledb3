import type { Tone } from '@eppicenter/ui/react'
import type {
  ActivityCategoryWire,
  ActivityEventWire,
  ActivityOutcomeWire,
} from '@sampledb/contract/wire'

type SummaryRecord = Record<string, unknown>

function asRecord(value: unknown): SummaryRecord | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as SummaryRecord
  }
  return null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
}

interface CollectionRefLike {
  type?: string
  name: string
}

function asCollectionRefs(value: unknown): CollectionRefLike[] {
  if (!Array.isArray(value)) return []
  const result: CollectionRefLike[] = []
  for (const item of value) {
    const rec = asRecord(item)
    const name = rec ? asString(rec.name) : undefined
    if (name) {
      result.push({ type: asString(rec?.type), name })
    }
  }
  return result
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : pluralForm}`
}

function humanizeIdentifier(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .trim()
}

const COLLECTION_TYPE_LABELS: Record<string, string> = {
  micronix_plate: 'micronix plate',
  cryovial_box: 'cryovial box',
  box: 'box',
  bag: 'bag',
  sheet: 'Sheet',
}

function formatCollectionType(type: string | undefined): string {
  if (!type) return 'Collection'
  return COLLECTION_TYPE_LABELS[type] ?? humanizeIdentifier(type)
}

const FIELD_LABELS: Record<string, string> = {
  remainingQuantity: 'remaining quantity',
  totalQuantity: 'total quantity',
  collectionDate: 'collection date',
  shortCode: 'short code',
  leadPerson: 'lead person',
  isLongitudinal: 'longitudinal',
  canContainCollections: 'can hold Collections',
  isExternal: 'external / off-site',
  productionDate: 'production date',
  targetDensity: 'target density',
  storageTypeId: 'storage type',
  locationId: 'Location',
  parentId: 'parent Location',
  derivationDate: 'derivation date',
  derivationType: 'derivation type',
}

function formatScalarValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return 'empty'
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  return String(value)
}

/**
 * Format an edit event's `summary.changes` map into a compact list of `field from → to` phrases.
 */
export function formatFieldChanges(changes: unknown): string | null {
  const record = asRecord(changes)
  if (!record) return null
  const parts: string[] = []
  for (const [key, rawDiff] of Object.entries(record)) {
    const diff = asRecord(rawDiff)
    if (!diff) continue
    const label = FIELD_LABELS[key] ?? humanizeIdentifier(key).toLowerCase()
    const hasFrom = 'from' in diff
    const hasTo = 'to' in diff
    if (hasFrom && hasTo) {
      parts.push(`${label} ${formatScalarValue(diff.from)} → ${formatScalarValue(diff.to)}`)
    } else if (hasTo) {
      parts.push(`${label} → ${formatScalarValue(diff.to)}`)
    } else if (hasFrom) {
      parts.push(`cleared ${label} (was ${formatScalarValue(diff.from)})`)
    }
  }
  return parts.length > 0 ? parts.join(', ') : null
}

function joinList(items: readonly string[], maxShown = 3): string {
  if (items.length === 0) return ''
  if (items.length <= maxShown) return items.join(', ')
  const shown = items.slice(0, maxShown).join(', ')
  return `${shown} and ${items.length - maxShown} more`
}

/**
 * A bulk `container.archived` event: counts, reason and the source Collections (capped, with the
 * total when truncated). Its summary never holds identifiers.
 */
function formatBulkArchive(summary: Record<string, unknown>, archivedCount: number, contextType: string | undefined): string {
  const sources = asCollectionRefs(summary.sourceCollections)
  const total = asNumber(summary.sourceCollectionsTotal) ?? sources.length
  let fromText = ''
  if (sources.length === 1 && total === 1) {
    fromText = ` from ${formatCollectionType(sources[0].type)} ${sources[0].name}`
  } else if (sources.length > 0) {
    const hidden = total - sources.length
    const shown = sources.length > 3 ? sources.slice(0, 3) : sources
    const more = hidden + (sources.length - shown.length)
    fromText = ` from ${shown.map((source) => source.name).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
  }
  const zeroedCount = asNumber(summary.zeroedCount)
  const skippedCount = asNumber(summary.skippedCount)
  const details = [
    asString(summary.reason),
    zeroedCount ? `remaining quantity set to 0 on ${zeroedCount.toLocaleString()}` : undefined,
    skippedCount ? `${skippedCount.toLocaleString()} skipped` : undefined,
  ].filter((part): part is string => part != null)
  const detailText = details.length > 0 ? ` (${details.join('; ')})` : ''
  if (contextType === 'container') {
    return `Archived${fromText} in a bulk archive of ${plural(archivedCount, 'Container')}${detailText}`
  }
  const unplaced = summary.scope === 'unplaced' ? 'Unplaced ' : ''
  return `Archived ${archivedCount.toLocaleString()} ${unplaced}${archivedCount === 1 ? 'Container' : 'Containers'}${fromText}${detailText}`
}

export function formatActivityActor(actor: ActivityEventWire['actor']): string {
  if (actor.type === 'system') return actor.name ?? 'System'
  if (actor.name) {
    return actor.deactivated ? `${actor.name} (deactivated)` : actor.name
  }
  if (actor.type === 'anonymous') return 'Anonymous'
  return 'Unknown'
}

export interface FormatActivitySentenceOptions {
  /** Entity type of the record whose History panel is rendering this event, if any. */
  contextEntityType?: string
}

/**
 * Render an Activity event as a single plain-language sentence using SampleDB domain vocabulary.
 * Falls back gracefully to a generic sentence for unknown actions so newly added actions always render cleanly.
 */
export function formatActivitySentence(
  event: ActivityEventWire,
  options?: FormatActivitySentenceOptions,
): string {
  const summary = asRecord(event.summary) ?? {}
  const targetLabel = event.target?.label
  const contextType = options?.contextEntityType
  const changesText = formatFieldChanges(summary.changes)

  switch (event.action) {
    case 'import.bulk_combined': {
      const containers = asNumber(summary.containersCreated) ?? 0
      const specimens = asNumber(summary.specimensCreated) ?? 0
      const subjects = asNumber(summary.subjectsCreated) ?? 0
      const failed = asNumber(summary.failedSubjectsCount) ?? 0
      const studyCodes = asStringArray(summary.studyShortCodes)
      const fileName = asString(summary.fileName)

      const counts: string[] = []
      if (containers > 0) counts.push(plural(containers, 'Container'))
      if (specimens > 0) counts.push(plural(specimens, 'Specimen'))
      if (subjects > 0) counts.push(plural(subjects, 'Subject'))
      const countText = counts.length > 0 ? counts.join(', ') : 'records'

      let sentence = `Imported ${countText}`
      if (studyCodes.length > 0) {
        sentence += ` into ${joinList(studyCodes)}`
      } else if (targetLabel && targetLabel !== fileName) {
        sentence += ` into ${targetLabel}`
      }
      if (fileName) sentence += ` from ${fileName}`
      if (event.outcome === 'partial' && failed > 0) {
        sentence += ` (${plural(failed, 'Subject')} failed)`
      }
      return sentence
    }

    case 'import.specimens_bulk': {
      const specimens = asNumber(summary.specimensCreated) ?? 0
      const containers = asNumber(summary.containersCreated) ?? 0
      const studyCodes = asStringArray(summary.studyShortCodes)
      const fileName = asString(summary.fileName)
      const studyText =
        studyCodes.length > 0
          ? joinList(studyCodes)
          : asString(summary.studyShortCode) ??
            (targetLabel && targetLabel !== fileName ? targetLabel : undefined)
      const counts = [plural(specimens, 'Specimen')]
      if (containers > 0) counts.push(plural(containers, 'Container'))
      let sentence = `Imported ${counts.join(' and ')}`
      if (studyText) sentence += ` into ${studyText}`
      if (fileName) sentence += ` from ${fileName}`
      return sentence
    }

    case 'import.subjects_bulk': {
      const subjects = asNumber(summary.subjectsCreated) ?? 0
      const studyCodes = asStringArray(summary.studyShortCodes)
      const fileName = asString(summary.fileName)
      const studyText =
        studyCodes.length > 0
          ? joinList(studyCodes)
          : asString(summary.studyShortCode) ??
            (targetLabel && targetLabel !== fileName ? targetLabel : undefined)
      let sentence = `Imported ${plural(subjects, 'Subject')}`
      if (studyText) sentence += ` into ${studyText}`
      if (fileName) sentence += ` from ${fileName}`
      return sentence
    }

    case 'import.subjects_with_specimens': {
      const subjects = asNumber(summary.subjectsCreated) ?? 0
      const specimens = asNumber(summary.specimensCreated) ?? 0
      const containers = asNumber(summary.containersCreated) ?? 0
      const studyCode = asString(summary.studyShortCode) ?? asStringArray(summary.studyShortCodes)[0]
      const counts: string[] = []
      if (subjects > 0) counts.push(plural(subjects, 'Subject'))
      if (specimens > 0) counts.push(plural(specimens, 'Specimen'))
      if (containers > 0) counts.push(plural(containers, 'Container'))
      const label = targetLabel ? ` ${targetLabel}` : ''
      const countText = counts.length > 0 ? ` (${counts.join(', ')})` : ''
      return `Registered Subject${label}${studyCode ? ` in ${studyCode}` : ''}${countText}`
    }

    case 'import.derivations_csv': {
      const derivations = asNumber(summary.derivationsCreated) ?? 0
      const fileName = asString(summary.fileName)
      return `Imported ${plural(derivations, 'Derivation')}${fileName ? ` from ${fileName}` : ''}`
    }

    case 'control_batch.created_with_specimens': {
      const specimens = asNumber(summary.specimensCreated) ?? 0
      const containers = asNumber(summary.containersCreated) ?? 0
      const label = targetLabel ? ` ${targetLabel}` : ''
      return `Created Control batch${label} with ${plural(specimens, 'Specimen')} and ${plural(containers, 'Container')}`
    }

    case 'scan_move.executed': {
      const movedCount = asNumber(summary.movedCount) ?? 0
      const sources = asCollectionRefs(summary.sourceCollections).map((c) => c.name)
      const targets = asCollectionRefs(summary.targetCollections).map((c) => c.name)
      const fromText = sources.length > 0 ? ` from ${joinList(sources)}` : ''
      const toText = targets.length > 0 ? ` to ${joinList(targets)}` : targetLabel ? ` to ${targetLabel}` : ''

      if (summary.collectionType === 'sheet') {
        if (contextType === 'container') {
          return `Moved${fromText}${toText} (${plural(movedCount, 'paper')})`
        }
        return `Moved ${plural(movedCount, 'paper')}${fromText}${toText}`
      }

      const unitLabel = summary.collectionType === 'cryovial_box' ? 'cryovial' : 'tube'
      if (contextType === 'container') {
        return `Moved${fromText}${toText} in a Scan move of ${plural(movedCount, unitLabel)}`
      }
      return `Moved ${plural(movedCount, unitLabel)}${fromText}${toText} in a Scan move`
    }

    case 'paper.moved': {
      const movedCount = asNumber(summary.movedCount) ?? 0
      const sources = asCollectionRefs(summary.sourceCollections).map((c) => c.name)
      const targets = asCollectionRefs(summary.targetCollections).map((c) => c.name)
      const fromText = sources.length > 0 ? ` from ${joinList(sources)}` : ''
      const toText = targets.length > 0 ? ` to ${joinList(targets)}` : targetLabel ? ` to ${targetLabel}` : ''

      if (contextType === 'container') {
        return `Moved${fromText}${toText} (${plural(movedCount, 'paper')})`
      }
      return `Moved ${plural(movedCount, 'paper')}${fromText}${toText}`
    }

    case 'collection.moved': {
      const movedCount = asNumber(summary.movedCount) ?? 1
      const fromPath = asString(summary.fromLocationPath)
      const toPath = asString(summary.toLocationPath)
      const fromText = fromPath ? ` from ${fromPath}` : ''
      const toText = toPath ? ` to ${toPath}` : ''
      if (movedCount === 1 && targetLabel) {
        return `Moved ${formatCollectionType(asString(summary.collectionType))} ${targetLabel}${fromText}${toText}`
      }
      return `Moved ${plural(movedCount, 'Collection')}${fromText}${toText}`
    }

    case 'sheet.moved': {
      const movedCount = asNumber(summary.movedCount) ?? 1
      const destType = formatCollectionType(asString(summary.targetCollectionType))
      const destName = asString(summary.targetCollectionName)
      const destText = destName ? ` to ${destType} ${destName}` : ` to ${destType}`
      return `Moved ${plural(movedCount, 'Sheet')}${destText}`
    }

    case 'container.archived': {
      const archivedCount = asNumber(summary.archivedCount)
      if (archivedCount != null) return formatBulkArchive(summary, archivedCount, contextType)
      const label = contextType !== 'container' && targetLabel ? ` Container ${targetLabel}` : ''
      const source = asRecord(summary.sourceCollection)
      const sourceName = source ? asString(source.name) : undefined
      const position = asString(summary.sourcePosition)
      const fromText = sourceName
        ? ` from ${formatCollectionType(asString(source?.type))} ${sourceName}${position ? ` at ${position}` : ''}`
        : ''
      const details = [
        asString(summary.reason),
        asRecord(summary.remainingQuantity) ? 'remaining quantity set to 0' : undefined,
      ].filter((part): part is string => part != null)
      const detailText = details.length > 0 ? ` (${details.join('; ')})` : ''
      return `Archived${label}${fromText}${detailText}`
    }

    case 'container.restored': {
      const label = contextType !== 'container' && targetLabel ? ` Container ${targetLabel}` : ''
      const target = asRecord(summary.targetCollection)
      const targetName = target ? asString(target.name) : undefined
      const position = asString(summary.targetPosition)
      const toText = targetName
        ? ` to ${formatCollectionType(asString(target?.type))} ${targetName}${position ? ` at ${position}` : ''}`
        : ' to storage'
      const qtyDiff = asRecord(summary.remainingQuantity)
      const qtyText =
        qtyDiff && 'to' in qtyDiff
          ? ` (remaining quantity ${formatScalarValue(qtyDiff.from)} → ${formatScalarValue(qtyDiff.to)})`
          : ''
      return `Returned${label}${toText}${qtyText}`
    }

    case 'location.created': {
      const path = asString(summary.path) ?? targetLabel
      const noun = summary.isExternal === true ? 'External Location' : 'Location'
      return path ? `Created ${noun} ${path}` : `Created ${noun}`
    }
    case 'location.updated': {
      const path = asString(summary.path) ?? targetLabel
      const base = path ? `Updated Location ${path}` : 'Updated Location'
      return changesText ? `${base} (${changesText})` : base
    }
    case 'location.deleted': {
      const path = asString(summary.path) ?? targetLabel
      return path ? `Deleted Location ${path}` : 'Deleted Location'
    }

    case 'study.created': {
      const code = asString(summary.shortCode) ?? targetLabel
      return code ? `Created Study ${code}` : 'Created Study'
    }
    case 'study.updated': {
      const code = asString(summary.shortCode) ?? targetLabel
      const base = code ? `Updated Study ${code}` : 'Updated Study'
      return changesText ? `${base} (${changesText})` : base
    }
    case 'study.deleted': {
      const code = asString(summary.shortCode) ?? targetLabel
      const subjects = asNumber(summary.subjectsDeleted) ?? 0
      const specimens = asNumber(summary.specimensDeleted) ?? 0
      const containers = asNumber(summary.containersDeleted) ?? 0
      return `Deleted Study ${code ?? ''} with ${plural(subjects, 'Subject')}, ${plural(specimens, 'Specimen')}, and ${plural(containers, 'Container')}`.replace(/\s+/g, ' ')
    }

    case 'subject.created': {
      const studyCode = asString(summary.studyShortCode)
      const label = targetLabel ? ` ${targetLabel}` : ''
      return `Created Subject${label}${studyCode ? ` in ${studyCode}` : ''}`
    }
    case 'subject.updated': {
      const base = targetLabel ? `Updated Subject ${targetLabel}` : 'Updated Subject'
      return changesText ? `${base} (${changesText})` : base
    }
    case 'subject.merged': {
      const source = asString(summary.sourceSubjectName)
      const target = asString(summary.targetSubjectName) ?? targetLabel
      const moved = asNumber(summary.specimensMoved)
      const detail = moved !== undefined ? ` (${plural(moved, 'Specimen')} moved)` : ''
      if (source && target) return `Merged Subject ${source} into ${target}${detail}`
      return `Merged Subject${detail}`
    }

    case 'specimen.registered': {
      const specType = asString(summary.specimenType)
      const containers = asNumber(summary.containersCreated) ?? 0
      const reused = summary.specimenReused === true
      const collection = asString(summary.collectionName)
      const verb = reused ? 'Added Containers to existing' : 'Registered'
      const subjectPart = specType ? `${specType} Specimen` : 'Specimen'
      const containerPart = containers > 0 ? ` with ${plural(containers, 'Container')}` : ''
      const collectionPart = collection ? ` in ${collection}` : ''
      return `${verb} ${subjectPart}${containerPart}${collectionPart}`
    }

    case 'container.updated': {
      const base =
        contextType === 'container'
          ? 'Updated Container'
          : targetLabel
            ? `Updated Container ${targetLabel}`
            : 'Updated Container'
      return changesText ? `${base} (${changesText})` : base
    }
    case 'container.tag_added': {
      const tagName = asString(summary.tagName)
      const base = tagName ? `Added Tag ${tagName}` : 'Added Tag'
      return contextType !== 'container' && targetLabel
        ? `${base} to Container ${targetLabel}`
        : base
    }
    case 'container.tag_removed': {
      const tagName = asString(summary.tagName)
      const base = tagName ? `Removed Tag ${tagName}` : 'Removed Tag'
      return contextType !== 'container' && targetLabel
        ? `${base} from Container ${targetLabel}`
        : base
    }

    case 'collection.created': {
      const colType = formatCollectionType(asString(summary.collectionType))
      const locPath = asString(summary.locationPath)
      return `Created ${colType}${targetLabel ? ` ${targetLabel}` : ''}${locPath ? ` at ${locPath}` : ''}`
    }
    case 'collection.updated': {
      const colType = formatCollectionType(asString(summary.collectionType))
      const base = `Updated ${colType}${targetLabel ? ` ${targetLabel}` : ''}`
      return changesText ? `${base} (${changesText})` : base
    }
    case 'collection.deleted_with_contents': {
      const colType = formatCollectionType(asString(summary.collectionType))
      const containers = asNumber(summary.containersDeleted) ?? 0
      const sheets = asNumber(summary.sheetsDeleted)
      const details: string[] = []
      if (sheets && sheets > 0) details.push(plural(sheets, 'Sheet'))
      details.push(plural(containers, 'Container'))
      return `Deleted ${colType}${targetLabel ? ` ${targetLabel}` : ''} with ${details.join(' and ')}`
    }
    case 'collection.deleted_empty': {
      const count = asNumber(summary.emptyCollectionsDeleted) ?? 1
      if (count === 1 && targetLabel) {
        const colType = formatCollectionType(asString(summary.collectionType))
        return `Deleted empty ${colType} ${targetLabel}`
      }
      return `Deleted ${plural(count, 'empty Collection')}`
    }

    case 'derivation.created': {
      const derivType = asString(summary.derivationType)
      const parent = asString(summary.parentContainerLabel)
      const child = asString(summary.childContainerLabel)
      const typeText = derivType ? `${humanizeIdentifier(derivType)} ` : ''
      if (parent && child) return `Created ${typeText}Derivation from ${parent} to ${child}`
      return `Created ${typeText}Derivation`
    }
    case 'derivation.updated': {
      return changesText ? `Updated Derivation (${changesText})` : 'Updated Derivation'
    }
    case 'derivation.deleted': {
      return 'Deleted Derivation'
    }

    case 'control_definition.created':
      return `Created Control definition${targetLabel ? ` ${targetLabel}` : ''}`
    case 'control_definition.updated': {
      const base = `Updated Control definition${targetLabel ? ` ${targetLabel}` : ''}`
      return changesText ? `${base} (${changesText})` : base
    }
    case 'control_batch.created':
      return `Created Control batch${targetLabel ? ` ${targetLabel}` : ''}`
    case 'control_batch.updated': {
      const base = `Updated Control batch${targetLabel ? ` ${targetLabel}` : ''}`
      return changesText ? `${base} (${changesText})` : base
    }
    case 'control_batch.deleted': {
      const specimens = asNumber(summary.specimensDeleted) ?? 0
      const containers = asNumber(summary.containersDeleted) ?? 0
      return `Deleted Control batch${targetLabel ? ` ${targetLabel}` : ''} with ${plural(specimens, 'Specimen')} and ${plural(containers, 'Container')}`
    }
    case 'control_batch.specimen_deleted': {
      const containers = asNumber(summary.containersDeleted) ?? 0
      return `Deleted Specimen from Control batch${targetLabel ? ` ${targetLabel}` : ''} (${plural(containers, 'Container')} removed)`
    }

    case 'reference_data.created': {
      const name = asString(summary.name) ?? targetLabel
      return `Created ${humanizeIdentifier(asString(summary.entityType) ?? 'reference data')}${name ? ` ${name}` : ''}`
    }
    case 'reference_data.updated': {
      const base = `Updated ${humanizeIdentifier(asString(summary.entityType) ?? 'reference data')}${targetLabel ? ` ${targetLabel}` : ''}`
      return changesText ? `${base} (${changesText})` : base
    }
    case 'reference_data.deleted': {
      const name = asString(summary.name) ?? targetLabel
      return `Deleted ${humanizeIdentifier(asString(summary.entityType) ?? 'reference data')}${name ? ` ${name}` : ''}`
    }

    case 'qpcr_experiment.created':
      return `Created qPCR experiment${targetLabel ? ` ${targetLabel}` : ''}`
    case 'qpcr_experiment.updated': {
      const base = `Updated qPCR experiment${targetLabel ? ` ${targetLabel}` : ''}`
      return changesText ? `${base} (${changesText})` : base
    }
    case 'qpcr_experiment.deleted':
      return `Deleted qPCR experiment${targetLabel ? ` ${targetLabel}` : ''}`
    case 'qpcr_experiment.plate_saved': {
      const wellCount = asNumber(summary.wellCount) ?? 0
      return `Saved plate layout for qPCR experiment${targetLabel ? ` ${targetLabel}` : ''} (${plural(wellCount, 'well')})`
    }
    case 'qpcr_experiment.wells_updated': {
      const updatedCount = asNumber(summary.updatedCount) ?? 0
      return `Updated ${plural(updatedCount, 'well')} on qPCR experiment${targetLabel ? ` ${targetLabel}` : ''}`
    }
    case 'qpcr_experiment.results_uploaded': {
      const fileName = asString(summary.fileName)
      return `Uploaded qPCR results${targetLabel ? ` for ${targetLabel}` : ''}${fileName ? ` from ${fileName}` : ''}`
    }

    case 'reagent.created':
      return `Created reagent${targetLabel ? ` ${targetLabel}` : ''}`
    case 'reagent.updated': {
      const base = `Updated reagent${targetLabel ? ` ${targetLabel}` : ''}`
      return changesText ? `${base} (${changesText})` : base
    }

    case 'specimen_type.container_type_added': {
      const specType = asString(summary.specimenTypeName) ?? targetLabel
      const containerType = humanizeIdentifier(asString(summary.containerType) ?? 'container')
      return `Allowed ${containerType} for Specimen type${specType ? ` ${specType}` : ''}`
    }
    case 'specimen_type.container_type_removed': {
      const specType = asString(summary.specimenTypeName) ?? targetLabel
      const containerType = humanizeIdentifier(asString(summary.containerType) ?? 'container')
      return `Removed ${containerType} from Specimen type${specType ? ` ${specType}` : ''}`
    }

    case 'activity.redacted': {
      const redactedId = asNumber(summary.redactedEventId)
      return redactedId ? `Redacted text from Activity event #${redactedId}` : 'Redacted Activity event text'
    }

    case 'auth.login_succeeded':
      return 'Signed in'
    case 'auth.login_failed': {
      const target = summary.unknownAccount === true ? 'unknown account' : targetLabel ?? 'account'
      const attempts = event.count > 1 ? ` (${event.count.toLocaleString()} attempts)` : ''
      return `Failed sign-in for ${target}${attempts}`
    }
    case 'auth.logout':
      return 'Signed out'
    case 'auth.user_switched': {
      const toName = asString(summary.toUserName) ?? targetLabel
      return toName ? `Switched account to ${toName}` : 'Switched account'
    }
    case 'auth.self_registered':
      return `Self-registered account${targetLabel ? ` ${targetLabel}` : ''}`

    case 'user.created': {
      const role = asString(summary.role)
      return `Created user${targetLabel ? ` ${targetLabel}` : ''}${role ? ` (${role})` : ''}`
    }
    case 'user.approved':
      return `Approved user${targetLabel ? ` ${targetLabel}` : ''}`
    case 'user.updated': {
      const base = `Updated user${targetLabel ? ` ${targetLabel}` : ''}`
      return changesText ? `${base} (${changesText})` : base
    }
    case 'user.password_changed':
      return 'Changed password'
    case 'user.password_reset':
      return `Reset password${targetLabel ? ` for ${targetLabel}` : ''}`
    case 'user.deleted':
      return `Deleted user${targetLabel ? ` ${targetLabel}` : ''}`
    case 'user.restored':
      return `Restored user${targetLabel ? ` ${targetLabel}` : ''}`

    case 'session.revoked': {
      const targetUser = asString(summary.targetUserName) ?? targetLabel
      return targetUser ? `Ended session for ${targetUser}` : 'Ended session'
    }

    case 'setting.updated': {
      const key = humanizeIdentifier(asString(summary.key) ?? targetLabel ?? 'setting')
      const base = `Updated setting ${key}`
      return changesText ? `${base} (${changesText})` : base
    }
    case 'container_type_unit.added': {
      const unitSymbol = asString(summary.unitSymbol)
      const containerType = humanizeIdentifier(asString(summary.containerType) ?? 'container')
      return `Added unit${unitSymbol ? ` ${unitSymbol}` : ''} to ${containerType}`
    }
    case 'container_type_unit.removed': {
      const unitSymbol = asString(summary.unitSymbol)
      const containerType = humanizeIdentifier(asString(summary.containerType) ?? 'container')
      return `Removed unit${unitSymbol ? ` ${unitSymbol}` : ''} from ${containerType}`
    }

    case 'connected_app.authorized': {
      const client = asString(summary.clientName) ?? targetLabel
      return `Authorized Connected app${client ? ` ${client}` : ''}`
    }
    case 'connected_app.authorization_denied': {
      const client = asString(summary.clientName) ?? targetLabel
      return `Denied Connected app${client ? ` ${client}` : ''}`
    }
    case 'connected_app.revoked': {
      const client = asString(summary.clientName) ?? targetLabel
      return `Disconnected Connected app${client ? ` ${client}` : ''}`
    }
    case 'connected_app.revoked_all': {
      const count = asNumber(summary.count) ?? 0
      return `Disconnected ${plural(count, 'Connected app')}`
    }
    case 'connected_app.refresh_reused': {
      const client = asString(summary.clientName) ?? targetLabel
      return `Revoked Connected app${client ? ` ${client}` : ''} after reused refresh token`
    }

    case 'transfer.refused': {
      const reason = asString(summary.reason)
      return reason ? `Refused Transfer link (${humanizeIdentifier(reason)})` : 'Refused Transfer link'
    }

    case 'system.initialized':
      return 'Initialized SampleDB'

    case 'error_log.resolved': {
      const errorLogId = asNumber(summary.errorLogId)
      return errorLogId ? `Resolved error log #${errorLogId}` : 'Resolved error log'
    }
    case 'error_log.cleaned_up': {
      const deletedCount = asNumber(summary.deletedCount) ?? 0
      return `Cleaned up ${plural(deletedCount, 'error log')}`
    }
    case 'api_token.created': {
      const tokenName = asString(summary.name) ?? targetLabel
      return `Created Service token${tokenName ? ` ${tokenName}` : ''}`
    }
    case 'api_token.revoked': {
      const tokenName = asString(summary.name) ?? targetLabel
      return `Revoked Service token${tokenName ? ` ${tokenName}` : ''}`
    }

    default: {
      // Generic fallback for any new or future actions added in parallel tickets
      const parts = event.action.split('.')
      const rawDomain = parts.length > 1 ? humanizeIdentifier(parts[0]) : ''
      const rawVerb = humanizeIdentifier(parts.length > 1 ? parts.slice(1).join(' ') : event.action)
      const capitalizedVerb = rawVerb.charAt(0).toUpperCase() + rawVerb.slice(1)
      let sentence = rawDomain ? `${capitalizedVerb} ${rawDomain}` : capitalizedVerb
      if (targetLabel) sentence += ` ${targetLabel}`
      if (changesText) sentence += ` (${changesText})`
      return sentence
    }
  }
}

/**
 * Render an Activity event with its actor leading the sentence, e.g.
 * "Maya Chen imported 96 Containers into MAL-01".
 * Anonymous events (such as failed sign-ins) keep the standalone sentence.
 */
export function formatActivityActorSentence(
  event: ActivityEventWire,
  options?: FormatActivitySentenceOptions,
): string {
  const sentence = formatActivitySentence(event, options)
  if (event.actor.type === 'anonymous') {
    return sentence
  }
  const actorLabel = formatActivityActor(event.actor)
  const lowered = sentence.length > 0 ? sentence.charAt(0).toLowerCase() + sentence.slice(1) : sentence
  return `${actorLabel} ${lowered}`
}

/**
 * Resolve a clickable in-app route for an Activity event's primary target, or null when
 * the target was deleted or has no dedicated detail route.
 */
export function getActivityTargetUrl(event: ActivityEventWire): string | null {
  if (event.category === 'delete') return null
  const target = event.target
  if (!target?.id) return null
  const id = encodeURIComponent(target.id)
  switch (target.type) {
    case 'study':
      return `/studies/${id}`
    case 'subject':
      return `/subjects/${id}`
    case 'specimen':
      return `/specimens/${id}`
    case 'container':
      return `/containers/${id}`
    case 'micronix_plate':
      return `/collections/micronix-plates/${id}`
    case 'cryovial_box':
      return `/collections/cryovial-boxes/${id}`
    case 'box':
      return `/collections/boxes/${id}`
    case 'bag':
      return `/collections/bags/${id}`
    case 'sheet':
      return `/collections/sheets/${id}`
    case 'location':
      return `/locations/${id}`
    case 'control_batch':
      return `/blood-controls/batches/${id}`
    case 'control_definition':
      return `/blood-controls/${id}`
    case 'qpcr_experiment':
      return `/qpcr-experiments/${id}`
    default:
      return null
  }
}

export const ACTIVITY_CATEGORY_LABELS: Record<ActivityCategoryWire, string> = {
  data: 'Data',
  import: 'Import',
  move: 'Move',
  delete: 'Delete',
  reference: 'Reference data',
  security: 'Security',
  settings: 'Settings',
  connected_app: 'Connected apps',
}

export function formatActivityCategoryLabel(category: ActivityCategoryWire): string {
  return ACTIVITY_CATEGORY_LABELS[category]
}

/**
 * Each Activity category's @eppicenter/ui tone. Deletes take the danger tone and security events the
 * info tone; the other six take the six category hues, so no two categories share a colour.
 */
const ACTIVITY_CATEGORY_TONES: Record<ActivityCategoryWire, Tone> = {
  data: 'category-1',
  import: 'category-2',
  move: 'category-3',
  reference: 'category-4',
  settings: 'category-5',
  connected_app: 'category-6',
  delete: 'danger',
  security: 'info',
}

export function getActivityCategoryTone(category: ActivityCategoryWire): Tone {
  return ACTIVITY_CATEGORY_TONES[category]
}

const ACTIVITY_OUTCOME_TONES: Record<ActivityOutcomeWire, Tone> = {
  succeeded: 'success',
  partial: 'warning',
  failed: 'danger',
  denied: 'danger',
}

export function getActivityOutcomeTone(outcome: ActivityOutcomeWire): Tone {
  return ACTIVITY_OUTCOME_TONES[outcome]
}
