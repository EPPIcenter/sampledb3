import { describe, it, expect } from 'vitest'
import { render, screen } from '../../__tests__/helpers/render'
import SimpleTimeline from '../SimpleTimeline'

describe('SimpleTimeline', () => {
  // vitest.config.ts pins TZ to America/Los_Angeles, where UTC midnight is the previous day.
  it('heads a group with its own calendar day for a date-only collection date', async () => {
    await render(
      <SimpleTimeline
        specimens={[
          {
            id: 1,
            specimenTypeId: 1,
            specimenTypeName: 'DBS',
            collectionDate: '2024-01-15',
            created: '2024-02-01T12:00:00Z',
            lastUpdated: '2024-02-01T12:00:00Z',
            containerCount: 0,
            containerBreakdown: {},
          },
        ]}
      />,
    )

    expect(screen.getByText('Collected: Jan 15, 2024')).toBeInTheDocument()
  })

  it('renders an Archived pill, Not in storage text, and container link for Archived containers (#195)', async () => {
    await render(
      <SimpleTimeline
        specimens={[
          {
            id: 10,
            specimenTypeId: 1,
            specimenTypeName: 'Plasma',
            collectionDate: '2024-05-01',
            created: '2024-05-01 12:00:00',
            lastUpdated: '2024-05-01 12:00:00',
            containerCount: 1,
            containerBreakdown: { micronix_tube: 1 },
            unitBreakdown: {},
            containers: [
              {
                id: 77,
                type: 'micronix_tube',
                remainingQuantity: 5,
                unit: 'µL',
                archivedAt: '2026-04-01 12:00:00',
                archiveReason: 'shipped',
                lastPlacement: {
                  collectionType: 'micronix_plate',
                  collectionId: 9,
                  collectionName: 'Plate 9',
                  position: 'B03',
                  locationPath: 'Freezer 1',
                },
                comment: 'Shipped to partner lab',
              },
            ],
          },
        ]}
      />,
    )

    const containerLink = screen.getByRole('link', { name: /Archived/i })
    expect(containerLink).toHaveAttribute('href', '/containers/77')
    expect(containerLink).toHaveTextContent('Not in storage')
    expect(containerLink).toHaveTextContent('Last: Plate 9:B03')
    expect(screen.queryByText('In Use')).not.toBeInTheDocument()
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument()
    expect(screen.getByTitle('Shipped to partner lab')).toHaveTextContent(
      'Notes (Archived): Shipped to partner lab',
    )
  })
})
