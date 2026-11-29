import type { ActivityEventWire } from '@sampledb/contract/wire'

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
      } else if (targetLabel) {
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
      const studyCode = asString(summary.studyShortCode) ?? targetLabel
      const fileName = asString(summary.fileName)
      const counts = [plural(specimens, 'Specimen')]
      if (containers > 0) counts.push(plural(containers, 'Container'))
      let sentence = `Imported ${counts.join(' and ')}`
      if (studyCode) sentence += ` into ${studyCode}`
      if (fileName) sentence += ` from ${fileName}`
      return sentence
    }

    case 'import.subjects_bulk': {
      const subjects = asNumber(summary.subjectsCreated) ?? 0
      const studyCode = asString(summary.studyShortCode) ?? targetLabel
      const fileName = asString(summary.fileName)
      let sentence = `Imported ${plural(subjects, 'Subject')}`
      if (studyCode) sentence += ` into ${studyCode}`
      if (fileName) sentence += ` from ${fileName}`
      return sentence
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
      const unitLabel = summary.collectionType === 'cryovial_box' ? 'cryovial' : 'tube'
      const fromText = sources.length > 0 ? ` from ${joinList(sources)}` : ''
      const toText = targets.length > 0 ? ` to ${joinList(targets)}` : targetLabel ? ` to ${targetLabel}` : ''

      if (contextType === 'container') {
        return `Moved${fromText}${toText} in a Scan move of ${plural(movedCount, unitLabel)}`
      }
      return `Moved ${plural(movedCount, unitLabel)}${fromText}${toText} in a Scan move`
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

    case 'location.created': {
      const path = asString(summary.path) ?? targetLabel
      return path ? `Created Location ${path}` : 'Created Location'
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
      return tagName ? `Added Tag ${tagName}` : 'Added Tag'
    }
    case 'container.tag_removed': {
      const tagName = asString(summary.tagName)
      return tagName ? `Removed Tag ${tagName}` : 'Removed Tag'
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

    case 'activity.redacted': {
      const redactedId = asNumber(summary.redactedEventId)
      return redactedId ? `Redacted text from Activity event #${redactedId}` : 'Redacted Activity event text'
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
