import { describe, it, expect } from 'vitest'
import type { ActivityEventWire } from '@sampledb/contract/wire'
import {
  formatActivityActor,
  formatActivityActorSentence,
  formatActivitySentence,
  formatFieldChanges,
  getActivityTargetUrl,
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
          category: 'delete',
          action: 'collection.deleted_empty',
          target: { type: 'micronix_plate', id: '4', label: 'PLT-EMPTY' },
          summary: {
            collectionType: 'micronix_plate',
            emptyCollectionsDeleted: 1,
            collectionNames: ['PLT-EMPTY'],
          },
        }),
      ),
    ).toBe('Deleted empty micronix plate PLT-EMPTY')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'delete',
          action: 'collection.deleted_empty',
          target: { label: '3 empty collections' },
          summary: {
            emptyCollectionsDeleted: 3,
          },
        }),
      ),
    ).toBe('Deleted 3 empty Collections')

    expect(
      formatActivitySentence(
        makeEvent({
          action: 'container.tag_added',
          summary: { tagName: 'QC' },
        }),
      ),
    ).toBe('Added Tag QC')
  })

  it('names External Locations in location.created and location.updated sentences (#200)', () => {
    expect(
      formatActivitySentence(
        makeEvent({ action: 'location.created', summary: { path: 'Shipped', isExternal: true, createdCount: 1 } }),
      ),
    ).toBe('Created External Location Shipped')
    expect(
      formatActivitySentence(makeEvent({ action: 'location.created', summary: { path: 'Freezer 1', createdCount: 1 } })),
    ).toBe('Created Location Freezer 1')
    expect(
      formatActivitySentence(
        makeEvent({
          action: 'location.updated',
          summary: { path: 'Shipped', changes: { isExternal: { from: false, to: true } } },
        }),
      ),
    ).toBe('Updated Location Shipped (external / off-site no → yes)')
  })

  it('names the Collection type and the old and new name when a Collection is renamed', () => {
    expect(
      formatActivitySentence(
        makeEvent({
          action: 'collection.updated',
          target: { type: 'micronix_plate', id: '4', label: 'PLATE-B' },
          summary: { collectionType: 'micronix_plate', changes: { name: { from: 'PLATE-A', to: 'PLATE-B' } } },
        }),
      ),
    ).toBe('Updated micronix plate PLATE-B (name PLATE-A → PLATE-B)')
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

  it('formats actor-led sentences and security/settings/Connected app actions', () => {
    expect(
      formatActivityActorSentence(
        makeEvent({
          category: 'import',
          action: 'import.bulk_combined',
          actor: { type: 'user', id: 1, name: 'Maya' },
          summary: {
            atomicMode: 'full_file',
            studyShortCodes: ['MAL-01'],
            containersCreated: 96,
            specimensCreated: 0,
            subjectsCreated: 0,
          },
        }),
      ),
    ).toBe('Maya imported 96 Containers into MAL-01')

    expect(
      formatActivityActorSentence(
        makeEvent({
          category: 'security',
          action: 'auth.login_failed',
          outcome: 'denied',
          actor: { type: 'anonymous' },
          target: { type: 'user', id: '3', label: 'Ada Admin' },
          summary: { reason: 'invalid_password' },
          count: 20,
        }),
      ),
    ).toBe('Failed sign-in for Ada Admin (20 attempts)')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'connected_app',
          action: 'connected_app.authorized',
          summary: { clientId: 'c1', clientName: 'Claude Code' },
        }),
      ),
    ).toBe('Authorized Connected app Claude Code')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'settings',
          action: 'setting.updated',
          summary: { key: 'connected_apps', changes: { enabled: { from: false, to: true } } },
        }),
      ),
    ).toBe('Updated setting connected apps (enabled no → yes)')
  })

  it('resolves clickable target URLs only for non-deleted routable entities', () => {
    expect(
      getActivityTargetUrl(makeEvent({ target: { type: 'study', id: '4', label: 'MAL-01' } })),
    ).toBe('/studies/4')
    expect(
      getActivityTargetUrl(
        makeEvent({ target: { type: 'micronix_plate', id: '9', label: 'Plate-A' } }),
      ),
    ).toBe('/collections/micronix-plates/9')
    expect(
      getActivityTargetUrl(
        makeEvent({ category: 'delete', target: { type: 'study', id: '4', label: 'MAL-01' } }),
      ),
    ).toBeNull()
    expect(
      getActivityTargetUrl(makeEvent({ target: { type: 'setting', id: 'connected_apps' } })),
    ).toBeNull()
  })

  it('formats paper.moved, multi-study bulk imports, subjects_with_specimens, and qpcr_experiment.plate_saved (S6, S9, Spec 4)', () => {
    expect(
      formatActivitySentence(
        makeEvent({
          category: 'move',
          action: 'paper.moved',
          summary: {
            collectionType: 'sheet',
            movedCount: 3,
            sourceCollections: [{ type: 'sheet', name: 'Sheet-A' }],
            targetCollections: [{ type: 'sheet', name: 'Sheet-B' }],
          },
        }),
      ),
    ).toBe('Moved 3 papers from Sheet-A to Sheet-B')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'move',
          action: 'paper.moved',
          summary: {
            collectionType: 'sheet',
            movedCount: 1,
            sourceCollections: [{ type: 'sheet', name: 'Sheet-A' }],
            targetCollections: [{ type: 'sheet', name: 'Sheet-B' }],
          },
        }),
        { contextEntityType: 'container' },
      ),
    ).toBe('Moved from Sheet-A to Sheet-B (1 paper)')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'import',
          action: 'import.specimens_bulk',
          target: { label: 'batch.csv' },
          summary: {
            studyShortCodes: ['MAL-01', 'MAL-02'],
            specimensCreated: 10,
            containersCreated: 12,
            fileName: 'batch.csv',
          },
        }),
      ),
    ).toBe('Imported 10 Specimens and 12 Containers into MAL-01, MAL-02 from batch.csv')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'import',
          action: 'import.subjects_bulk',
          target: { label: 'subjects.csv' },
          summary: {
            studyShortCodes: ['MAL-01', 'MAL-02'],
            subjectsCreated: 5,
            fileName: 'subjects.csv',
          },
        }),
      ),
    ).toBe('Imported 5 Subjects into MAL-01, MAL-02 from subjects.csv')

    expect(
      formatActivitySentence(
        makeEvent({
          category: 'import',
          action: 'import.subjects_with_specimens',
          target: { type: 'subject', id: '7', label: 'SUBJ-01' },
          summary: {
            studyShortCode: 'MAL-01',
            subjectsCreated: 1,
            specimensCreated: 2,
            containersCreated: 3,
          },
        }),
      ),
    ).toBe('Registered Subject SUBJ-01 in MAL-01 (1 Subject, 2 Specimens, 3 Containers)')

    expect(
      formatActivitySentence(
        makeEvent({
          action: 'qpcr_experiment.plate_saved',
          category: 'data',
          target: { type: 'qpcr_experiment', id: '4', label: 'EXP-4' },
          summary: { wellCount: 96 },
        }),
      ),
    ).toBe('Saved plate layout for qPCR experiment EXP-4 (96 wells)')
  })

  it('includes Container label on tag changes on global feeds and omits it inside Container History (Finding 6)', () => {
    const tagAdded = makeEvent({
      action: 'container.tag_added',
      target: { type: 'container', id: '42', label: 'MT-0042' },
      summary: { tagName: 'QC' },
    })
    const tagRemoved = makeEvent({
      action: 'container.tag_removed',
      target: { type: 'container', id: '42', label: 'MT-0042' },
      summary: { tagName: 'QC' },
    })

    expect(formatActivitySentence(tagAdded)).toBe('Added Tag QC to Container MT-0042')
    expect(formatActivityActorSentence(tagAdded)).toBe('Maya Chen added Tag QC to Container MT-0042')
    expect(formatActivitySentence(tagRemoved)).toBe('Removed Tag QC from Container MT-0042')

    expect(formatActivitySentence(tagAdded, { contextEntityType: 'container' })).toBe('Added Tag QC')
    expect(formatActivitySentence(tagRemoved, { contextEntityType: 'container' })).toBe('Removed Tag QC')
  })

  it('describes a Container archive with its source Collection, reason and zeroed quantity (ADR 0015)', () => {
    const archived = makeEvent({
      action: 'container.archived',
      target: { type: 'container', id: '42', label: 'MT-0042' },
      summary: {
        containerType: 'micronix_tube',
        reason: 'consumed',
        remainingQuantity: { from: 0.5, to: 0 },
        sourceCollection: { type: 'micronix_plate', id: 4, name: 'Plate 4' },
        sourcePosition: 'B03',
      },
    })

    expect(formatActivitySentence(archived)).toBe(
      'Archived Container MT-0042 from micronix plate Plate 4 at B03 (consumed; remaining quantity set to 0)',
    )
    expect(formatActivitySentence(archived, { contextEntityType: 'container' })).toBe(
      'Archived from micronix plate Plate 4 at B03 (consumed; remaining quantity set to 0)',
    )

    const bare = makeEvent({
      action: 'container.archived',
      target: { type: 'container', id: '43', label: 'Paper' },
      summary: { containerType: 'paper' },
    })
    expect(formatActivitySentence(bare, { contextEntityType: 'container' })).toBe('Archived')
    expect(formatActivitySentence(bare)).toBe('Archived Container Paper')
  })

  it('describes a Container Return to storage with its target Collection, position, and quantity change (ADR 0015)', () => {
    const restored = makeEvent({
      action: 'container.restored',
      target: { type: 'container', id: '42', label: 'MT-0042' },
      summary: {
        containerType: 'micronix_tube',
        targetCollection: { type: 'micronix_plate', id: 4, name: 'Plate 4' },
        targetPosition: 'B03',
        remainingQuantity: { from: 0, to: 0.5 },
      },
    })

    expect(formatActivitySentence(restored)).toBe(
      'Returned Container MT-0042 to micronix plate Plate 4 at B03 (remaining quantity 0 → 0.5)',
    )
    expect(formatActivitySentence(restored, { contextEntityType: 'container' })).toBe(
      'Returned to micronix plate Plate 4 at B03 (remaining quantity 0 → 0.5)',
    )

    const unplaced = makeEvent({
      action: 'container.restored',
      target: { type: 'container', id: '43', label: 'Spot-A' },
      summary: {
        containerType: 'paper',
        targetCollection: { type: 'sheet', id: 9, name: 'Sheet 9' },
      },
    })
    expect(formatActivitySentence(unplaced, { contextEntityType: 'container' })).toBe('Returned to Sheet Sheet 9')
    expect(formatActivitySentence(unplaced)).toBe('Returned Container Spot-A to Sheet Sheet 9')
  })

  it('describes a bulk archive by its counts and source Collections, never identifiers (ADR 0015)', () => {
    const wholePlate = makeEvent({
      action: 'container.archived',
      target: { type: 'micronix_plate', id: '4', label: 'Plate 4' },
      summary: {
        archivedCount: 12,
        selection: 'collection',
        scope: 'unplaced',
        containerTypes: ['micronix_tube'],
        reason: 'consumed',
        zeroedCount: 3,
        sourceCollections: [{ type: 'micronix_plate', id: 4, name: 'Plate 4' }],
      },
    })
    expect(formatActivitySentence(wholePlate)).toBe(
      'Archived 12 Unplaced Containers from micronix plate Plate 4 (consumed; remaining quantity set to 0 on 3)',
    )
    expect(formatActivitySentence(wholePlate, { contextEntityType: 'container' })).toBe(
      'Archived from micronix plate Plate 4 in a bulk archive of 12 Containers (consumed; remaining quantity set to 0 on 3)',
    )

    const manyPlates = makeEvent({
      action: 'container.archived',
      summary: {
        archivedCount: 1,
        selection: 'containers',
        containerTypes: ['cryovial_tube'],
        skippedCount: 2,
        sourceCollections: [
          { type: 'micronix_plate', id: 1, name: 'Plate A' },
          { type: 'micronix_plate', id: 2, name: 'Plate B' },
        ],
        sourceCollectionsTotal: 40,
        sourceCollectionsTruncated: true,
      },
    })
    expect(formatActivitySentence(manyPlates)).toBe('Archived 1 Container from Plate A, Plate B and 38 more (2 skipped)')

    const byBarcodes = makeEvent({
      action: 'container.archived',
      summary: {
        archivedCount: 4,
        selection: 'barcodes',
        containerTypes: ['micronix_tube', 'cryovial_tube'],
        reason: 'consumed',
        zeroedCount: 4,
        skippedCount: 1,
        sourceCollections: [
          { type: 'micronix_plate', id: 1, name: 'Plate A' },
          { type: 'cryovial_box', id: 2, name: 'Box B' },
        ],
      },
    })
    expect(formatActivitySentence(byBarcodes)).toBe(
      'Archived 4 Containers from Plate A, Box B (consumed; remaining quantity set to 0 on 4; 1 skipped)',
    )
    expect(formatActivitySentence(byBarcodes, { contextEntityType: 'container' })).toBe(
      'Archived from Plate A, Box B in a bulk archive of 4 Containers (consumed; remaining quantity set to 0 on 4; 1 skipped)',
    )
  })
})
