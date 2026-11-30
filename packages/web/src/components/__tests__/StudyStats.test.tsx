import { useEffect } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '../../__tests__/helpers/render'
import StudyStats from '../StudyStats'
import { DateFilterProvider, useDateFilter } from '../../contexts/DateFilterContext'
import type { StudySummary, StudyTimelineData } from '../../lib/api/studies'

type ChartProps = { title: string; data: Array<{ name: string; value: number; dateValue?: number; seriesIndex?: number }> }
const charts: ChartProps[] = []

vi.mock('../StatChart', () => ({
  default: (props: ChartProps) => {
    charts.push(props)
    return null
  },
}))

const summary: StudySummary['summary'] = {
  totalSubjects: 1,
  totalSpecimens: 1,
  totalContainers: 0,
  averageSpecimensPerSubject: 1,
  specimenTypes: [],
  containerTypes: {},
  collectionDateRange: { earliest: '2024-01-15', latest: '2024-01-15' },
  studyDurationDays: 0,
  collectionTimeline: [{ date: '2024-01-15', count: 1 }],
  enrollmentTimeline: [],
}

const timelineData: StudyTimelineData = {
  subjects: [
    {
      id: 1,
      name: 'S1',
      specimens: [{ id: 10, collectionDate: '2024-01-15', specimenTypeId: 1, specimenTypeName: 'DBS' }],
    },
  ],
  specimenTypes: [{ id: 1, name: 'DBS' }],
  dateRange: { earliest: '2024-01-15', latest: '2024-01-15' },
}

function WithMaxDate({ maxDate }: { maxDate: string }) {
  const { setMaxDate } = useDateFilter()
  useEffect(() => setMaxDate(maxDate), [maxDate, setMaxDate])
  return null
}

function lastChart(title: string): ChartProps | undefined {
  return [...charts].reverse().find((c) => c.title === title)
}

describe('StudyStats', () => {
  beforeEach(() => {
    charts.length = 0
  })

  it("colours each specimen type by its place in the Study's list, as the timeline does", async () => {
    // Ten types, A–J by ID; the Study's charts show only C, I and J. The timeline gives C the third
    // colour and folds I and J into grey Other (index 8 and above), so the pie must too.
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']
    const shown = ['J', 'C', 'I']
    await render(
      <DateFilterProvider>
        <StudyStats
          summary={{ ...summary, specimenTypes: shown.map((name) => ({ name, count: 1, percentage: 33 })) }}
          timelineData={{
            ...timelineData,
            subjects: [
              {
                id: 1,
                name: 'S1',
                specimens: shown.map((name, i) => ({
                  id: 10 + i,
                  collectionDate: '2024-01-15',
                  specimenTypeId: names.indexOf(name) + 1,
                  specimenTypeName: name,
                })),
              },
            ],
            specimenTypes: names.map((name, i) => ({ id: i + 1, name })),
          }}
        />
      </DateFilterProvider>,
    )
    const slices = new Map(lastChart('Specimens by Type')?.data.map((d) => [d.name, d.seriesIndex]))
    expect(slices).toEqual(new Map([['C', 2], ['I', 8], ['J', 9]]))
  })

  // vitest.config.ts pins TZ to America/Los_Angeles, where UTC midnight is the previous day.
  it('bins a date-only collection date on its own calendar day', async () => {
    await render(
      <DateFilterProvider>
        <StudyStats summary={summary} />
      </DateFilterProvider>
    )

    const timeline = lastChart('Collection Timeline')
    expect(timeline?.data).toEqual([
      { name: 'Jan 15, 2024', value: 1, dateValue: new Date(2024, 0, 15).getTime() },
    ])
  })

  it('excludes a specimen collected the day after the max date filter', async () => {
    await render(
      <DateFilterProvider>
        <WithMaxDate maxDate="2024-01-14" />
        <StudyStats summary={summary} timelineData={timelineData} />
      </DateFilterProvider>
    )

    const totalCard = screen.getByText('Total Specimens').parentElement!
    expect(within(totalCard).getByText('0')).toBeInTheDocument()
    expect(within(totalCard).getByText(/Total: 1 \(filtered by date range\)/)).toBeInTheDocument()
  })

  // 2024-11-03 is 25 hours long in America/Los_Angeles (DST ends), so local midnights are 25 hours apart.
  it('counts one day of study duration across a DST fall-back', async () => {
    const acrossFallBack: StudyTimelineData = {
      subjects: [
        {
          id: 1,
          name: 'S1',
          specimens: [
            { id: 10, collectionDate: '2024-11-03', specimenTypeId: 1, specimenTypeName: 'DBS' },
            { id: 11, collectionDate: '2024-11-04', specimenTypeId: 1, specimenTypeName: 'DBS' },
          ],
        },
      ],
      specimenTypes: [{ id: 1, name: 'DBS' }],
      dateRange: { earliest: '2024-11-03', latest: '2024-11-04' },
    }

    await render(
      <DateFilterProvider>
        <StudyStats summary={summary} timelineData={acrossFallBack} />
      </DateFilterProvider>
    )

    const durationCard = screen.getByText('Study Duration').parentElement!
    expect(within(durationCard).getByText('1 day')).toBeInTheDocument()
  })

  it('omits Study Duration instead of showing NaN days when filtered dates are invalid', async () => {
    const invalidTimeline: StudyTimelineData = {
      subjects: [
        {
          id: 1,
          name: 'S1',
          specimens: [
            { id: 10, collectionDate: '2024-02-31', specimenTypeId: 1, specimenTypeName: 'DBS' },
            { id: 11, collectionDate: '2024-11-04xyz', specimenTypeId: 1, specimenTypeName: 'DBS' },
          ],
        },
      ],
      specimenTypes: [{ id: 1, name: 'DBS' }],
      dateRange: { earliest: '2024-02-31', latest: '2024-11-04xyz' },
    }

    await render(
      <DateFilterProvider>
        <StudyStats summary={summary} timelineData={invalidTimeline} />
      </DateFilterProvider>
    )

    expect(screen.queryByText('Study Duration')).not.toBeInTheDocument()
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument()
  })
})
