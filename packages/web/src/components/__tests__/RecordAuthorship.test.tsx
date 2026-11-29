import { describe, it, expect } from 'vitest'
import { render, screen } from '../../__tests__/helpers/render'
import RecordAuthorship, { NOT_RECORDED_TOOLTIP } from '../RecordAuthorship'

describe('RecordAuthorship', () => {
  it('renders created and updated dates with active user names', async () => {
    await render(
      <RecordAuthorship
        created="2026-03-15 10:00:00"
        lastUpdated="2026-03-20 14:30:00"
        createdByUser={{ id: 1, name: 'Ada Lovelace' }}
        updatedByUser={{ id: 2, name: 'Grace Hopper' }}
      />
    )

    expect(
      screen.getByText(/Created Mar 15, 2026 by Ada Lovelace/i)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Updated Mar 20, 2026 by Grace Hopper/i)
    ).toBeInTheDocument()
  })

  it('appends (deactivated) for soft-deleted users', async () => {
    await render(
      <RecordAuthorship
        created="2026-03-15 10:00:00"
        lastUpdated="2026-03-20 14:30:00"
        createdByUser={{ id: 1, name: 'Ada Lovelace', deactivated: true }}
        updatedByUser={{ id: 2, name: 'Grace Hopper', deactivated: true }}
      />
    )

    expect(
      screen.getByText(/Created Mar 15, 2026 by Ada Lovelace \(deactivated\)/i)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Updated Mar 20, 2026 by Grace Hopper \(deactivated\)/i)
    ).toBeInTheDocument()
  })

  it('shows Not recorded with explanatory tooltip when authorship is blank and never Unknown user', async () => {
    await render(
      <RecordAuthorship
        created="2025-01-05 08:00:00"
        lastUpdated="2025-01-06 09:00:00"
      />
    )

    const notRecordedItems = screen.getAllByText('Not recorded')
    expect(notRecordedItems).toHaveLength(2)
    for (const item of notRecordedItems) {
      expect(item).toHaveAttribute('title', NOT_RECORDED_TOOLTIP)
      expect(item).toHaveAttribute('title', 'Created before SampleDB recorded creators')
    }
    expect(screen.queryByText(/Unknown user/i)).not.toBeInTheDocument()
  })

  it('renders nothing when neither dates nor users are present', async () => {
    const { container } = await render(<RecordAuthorship />)
    expect(container.textContent).toBe('')
  })
})
