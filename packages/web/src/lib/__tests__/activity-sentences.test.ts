import { describe, it, expect } from 'vitest'
import type { ActivityEventWire } from '@sampledb/contract/wire'
import {
  formatActivityActor,
  formatActivitySentence,
  formatFieldChanges,
} from '../activity-sentences'

function makeEvent(overrides: Partial<ActivityEventWire>): ActivityEventWire {
  return {
    id: 1,
    occurredAt: '2026-11-10 10:00:00',
    category: 'data',
    action: 'container.updated',
    outcome: 'succeeded',
    actor: { type: 'user', id: 1, name: 'Maya Chen' },
    channel: 'web',
    count: 1,
    ...overrides,
  }
}

describe('activity-sentences', () => {
  it('formats Scan move, bulk import, edit diffs, tag, and delete events as readable sentences', () => {
    expect(
      formatActivitySentence(
        makeEvent({
          category: 'move',
          action: 'scan_move.executed',
          summary: {
            collectionType: 'micronix_plate',
            movedCount: 96,
            sourceCollections: [{ type: 'micronix_plate', name: 'Plate-A' }],
            targetCollections: [{ type: 'micronix_plate', name: 'Plate-B' }],
          },
        }),
        { contextEntityType: 'container' },
      ),
    ).toBe('Moved from Plate-A to Plate-B in a Scan move of 96 tubes')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'import',
          action: 'import.bulk_combined',
          outcome: 'partial',
          summary: {
            atomicMode: 'per_subject',
            studyShortCodes: ['MAL-01'],
            subjectsCreated: 4,
            specimensCreated: 12,
            containersCreated: 96,
            failedSubjectsCount: 2,
            fileName: 'nov-run.csv',
          },
        }),
      ),
    ).toBe('Imported 96 Containers, 12 Specimens, 4 Subjects into MAL-01 from nov-run.csv (2 Subjects failed)')

    expect(
      formatActivitySentence(
        makeEvent({
          action: 'container.updated',
          target: { type: 'container', id: '5', label: 'MT-005' },
          summary: {
            changes: {
              remainingQuantity: { from: 100, to: 50 },
              comment: { from: 'initial', to: 'thawed' },
            },
          },
        }),
        { contextEntityType: 'container' },
      ),
    ).toBe('Updated Container (remaining quantity 100 → 50, comment initial → thawed)')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'delete',
          action: 'collection.deleted_with_contents',
          target: { type: 'box', id: '12', label: 'BX-12' },
          summary: {
            collectionType: 'box',
            sheetsDeleted: 3,
            containersDeleted: 240,
            specimensDeleted: 120,
          },
        }),
      ),
    ).toBe('Deleted box BX-12 with 3 Sheets and 240 Containers')

    expect(
      formatActivitySentence(
        makeEvent({
          action: 'container.tag_added',
          summary: { tagName: 'QC' },
        }),
      ),
    ).toBe('Added Tag QC')
  })

  it('falls back gracefully for unknown future actions', () => {
    const sentence = formatActivitySentence(
      makeEvent({
        action: 'assay_result.published',
        target: { type: 'specimen', id: '9', label: 'SP-009' },
        summary: { changes: { status: { from: 'draft', to: 'final' } } },
      }),
    )
    expect(sentence).toBe('Published assay result SP-009 (status draft → final)')
  })

  it('formats actor names for active, deactivated, system, and anonymous actors', () => {
    expect(formatActivityActor({ type: 'user', id: 1, name: 'Alex Kim' })).toBe('Alex Kim')
    expect(formatActivityActor({ type: 'user', id: 2, name: 'Former Staff', deactivated: true })).toBe(
      'Former Staff (deactivated)',
    )
    expect(formatActivityActor({ type: 'system' })).toBe('System')
    expect(formatActivityActor({ type: 'anonymous' })).toBe('Anonymous')
  })

  it('formats field changes safely when empty or malformed', () => {
    expect(formatFieldChanges(undefined)).toBeNull()
    expect(formatFieldChanges({})).toBeNull()
    expect(formatFieldChanges({ isLongitudinal: { from: false, to: true } })).toBe(
      'longitudinal no → yes',
    )
  })
})
