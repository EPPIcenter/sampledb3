import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, within } from '../../__tests__/helpers/render'
import StudyTimeline, { formatTimelineTick } from '../StudyTimeline'
import { DateFilterProvider, useDateFilter } from '../../contexts/DateFilterContext'
import type { StudyTimelineData } from '../../lib/api/studies'

/** A Study with one Subject that has one specimen of each named type, the types' IDs in list order. */
function timelineWith(typeNames: string[]): StudyTimelineData {
  return {
    subjects: [
      {
        id: 1,
        name: 'S1',
        specimens: typeNames.map((name, i) => ({
          id: 100 + i,
          collectionDate: '2024-01-15',
          specimenTypeId: i + 1,
          specimenTypeName: name,
        })),
      },
    ],
    specimenTypes: typeNames.map((name, i) => ({ id: i + 1, name })),
    dateRange: { earliest: '2024-01-15', latest: '2024-01-15' },
  }
}

async function renderTimeline(data: StudyTimelineData) {
  await render(
    <DateFilterProvider>
      <StudyTimeline data={data} />
    </DateFilterProvider>,
  )
  return screen.getByRole('group', { name: 'Highlight a specimen type' })
}

describe('StudyTimeline legend', () => {
  beforeEach(() => {
    // jsdom has neither a canvas nor ResizeObserver; the legend is plain HTML and needs neither.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  /** The SVG path of each legend entry's marker. */
  const swatchPaths = (legend: HTMLElement) =>
    within(legend).getAllByRole('button').map((b) => b.querySelector('path')?.getAttribute('d'))

  it('marks every type with a circle when colour alone keeps them apart (three or fewer)', async () => {
    const legend = await renderTimeline(timelineWith(['Whole Blood', 'Plasma', 'DBS']))
    expect(new Set(swatchPaths(legend)).size).toBe(1)
  })

  it('gives each type its own shape past three types', async () => {
    const legend = await renderTimeline(timelineWith(['A', 'B', 'C', 'D']))
    expect(new Set(swatchPaths(legend)).size).toBe(4)
  })

  it('names each specimen type in the order of its ID', async () => {
    const legend = await renderTimeline(timelineWith(['Whole Blood', 'Plasma', 'DBS']))
    expect(within(legend).getAllByRole('button').map((b) => b.textContent)).toEqual(['Whole Blood', 'Plasma', 'DBS'])
  })

  it('gathers the types past the eighth series colour into one Other entry', async () => {
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']
    const legend = await renderTimeline(timelineWith(names))
    const buttons = within(legend).getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'Other (2 types)'])
    expect(buttons[8]).toHaveAttribute('title', 'I, J')
  })

  it('dims the other legend entries while one type is highlighted', async () => {
    const user = userEvent.setup()
    const legend = await renderTimeline(timelineWith(['Whole Blood', 'Plasma']))

    await user.click(within(legend).getByRole('button', { name: 'Plasma' }))
    expect(within(legend).getByRole('button', { name: 'Whole Blood' })).toHaveClass('opacity-50')
    expect(within(legend).getByRole('button', { name: 'Plasma' })).not.toHaveClass('opacity-50')
  })

  it('highlights a type when picked, and clears it when picked again', async () => {
    const user = userEvent.setup()
    const legend = await renderTimeline(timelineWith(['Whole Blood', 'Plasma']))
    const plasma = within(legend).getByRole('button', { name: 'Plasma' })

    await user.click(plasma)
    expect(plasma).toHaveAttribute('aria-pressed', 'true')
    expect(within(legend).getByRole('button', { name: 'Whole Blood' })).toHaveAttribute('aria-pressed', 'false')

    await user.click(plasma)
    expect(plasma).toHaveAttribute('aria-pressed', 'false')
  })

  it('does not dim the remaining legend entries when a date filter hides the highlighted type', async () => {
    const user = userEvent.setup()
    const data: StudyTimelineData = {
      subjects: [
        {
          id: 1,
          name: 'S1',
          specimens: [
            { id: 100, collectionDate: '2024-01-10', specimenTypeId: 1, specimenTypeName: 'Plasma' },
            { id: 101, collectionDate: '2024-02-10', specimenTypeId: 2, specimenTypeName: 'Whole Blood' },
          ],
        },
      ],
      specimenTypes: [
        { id: 1, name: 'Plasma' },
        { id: 2, name: 'Whole Blood' },
      ],
      dateRange: { earliest: '2024-01-10', latest: '2024-02-10' },
    }
    function FilterToFebruaryButton() {
      const { setMinDate } = useDateFilter()
      return (
        <button type="button" onClick={() => setMinDate('2024-02-01')}>
          Filter to February
        </button>
      )
    }

    await render(
      <DateFilterProvider>
        <FilterToFebruaryButton />
        <StudyTimeline data={data} />
      </DateFilterProvider>,
    )

    const legend = screen.getByRole('group', { name: 'Highlight a specimen type' })
    await user.click(within(legend).getByRole('button', { name: 'Plasma' }))
    expect(within(legend).getByRole('button', { name: 'Whole Blood' })).toHaveClass('opacity-50')

    await user.click(screen.getByRole('button', { name: 'Filter to February' }))
    expect(within(legend).queryByRole('button', { name: 'Plasma' })).not.toBeInTheDocument()
    const wholeBlood = within(legend).getByRole('button', { name: 'Whole Blood' })
    expect(wholeBlood).not.toHaveClass('opacity-50')
    expect(wholeBlood).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('formatTimelineTick', () => {
  it('labels years, short months, days and hours, as d3 multi-scale ticks fall', () => {
    expect(formatTimelineTick(new Date(2023, 0, 1))).toBe('2023')
    expect(formatTimelineTick(new Date(2023, 9, 1))).toBe('Oct')
    expect(formatTimelineTick(new Date(2023, 9, 15))).toBe('Oct 15')
    expect(formatTimelineTick(new Date(2023, 9, 15, 6))).toBe('6 AM')
  })
})
