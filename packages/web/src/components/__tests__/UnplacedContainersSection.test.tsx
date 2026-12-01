import { describe, it, expect } from 'vitest'
import { render, screen } from '../../__tests__/helpers/render'
import UnplacedContainersSection from '../UnplacedContainersSection'

describe('UnplacedContainersSection', () => {
  it('shows Archived instead of In Use when an entry container has archivedAt set', async () => {
    await render(
      <UnplacedContainersSection
        collectionLabel="plate"
        entries={[
          {
            id: 7,
            barcode: 'MTX-ARCH-7',
            position: null,
            container: {
              remainingQuantity: 5,
              archivedAt: '2026-04-01 12:00:00',
              specimenTypeName: 'DBS',
              source: { type: 'subject', name: 'SUBJ-1' },
            },
          },
          {
            id: 8,
            barcode: 'MTX-ACTIVE-8',
            position: null,
            container: {
              remainingQuantity: 2,
              specimenTypeName: 'DBS',
              source: { type: 'subject', name: 'SUBJ-2' },
            },
          },
        ]}
      />,
    )

    expect(screen.getByText('Archived')).toBeInTheDocument()
    expect(screen.getByText('In Use')).toBeInTheDocument()
    const archivedRow = screen.getByRole('link', { name: 'MTX-ARCH-7' }).closest('tr')
    expect(archivedRow).toHaveTextContent('Archived')
    expect(archivedRow).not.toHaveTextContent('In Use')
  })
})
