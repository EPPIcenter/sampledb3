import type { ReactNode } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '../../__tests__/helpers/render'
import StatChart from '../StatChart'
import { getAppSeriesColors } from '../../lib/chart-colors'

// Recharts measures its container, which jsdom cannot; stand-ins show which chart drew and each slice's colour.
vi.mock('recharts', () => {
  const chart =
    (kind: string) =>
    ({ children, data, layout }: { children?: ReactNode; data?: Array<{ name: string }>; layout?: string }) => (
      <div data-testid={kind} data-layout={layout ?? 'horizontal'} data-names={data?.map((d) => d.name).join(',')}>
        {children}
      </div>
    )
  const none = () => null
  return {
    ResponsiveContainer: ({ children }: { children?: ReactNode }) => <>{children}</>,
    PieChart: chart('pie-chart'),
    BarChart: chart('bar-chart'),
    LineChart: chart('line-chart'),
    Pie: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Cell: ({ fill }: { fill: string }) => <span data-testid="slice" data-fill={fill} />,
    Bar: none,
    Line: none,
    XAxis: none,
    YAxis: none,
    CartesianGrid: none,
    Tooltip: none,
    Legend: none,
  }
})

const slices = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `Type ${i + 1}`, value: i + 1 }))

describe('StatChart', () => {
  it('draws a pie with up to six slices as a pie', async () => {
    await render(<StatChart type="pie" data={slices(6)} title="Specimens by Type" />)
    expect(screen.getByTestId('pie-chart')).toBeInTheDocument()
  })

  it('draws a pie with more than six slices as a bar chart', async () => {
    await render(<StatChart type="pie" data={slices(7)} title="Containers by Root Location" />)
    expect(screen.queryByTestId('pie-chart')).not.toBeInTheDocument()
    expect(screen.getByTestId('bar-chart')).toBeInTheDocument()
  })

  it('draws a crowded pie as bars, largest first', async () => {
    const data = [
      { name: 'Archive', value: 3 },
      { name: 'Dewar', value: 9 },
      { name: 'Cold Room', value: 1 },
      { name: 'Annex', value: 7 },
      { name: 'Field', value: 2 },
      { name: 'Main', value: 5 },
      { name: 'Lab 2', value: 4 },
    ]
    await render(<StatChart type="pie" data={data} title="Containers by Root Location" />)
    expect(screen.getByTestId('bar-chart').dataset.names).toBe('Dewar,Annex,Main,Lab 2,Archive,Field,Cold Room')
  })

  it('lays bars over categories on their side, and bars over time upright', async () => {
    const { unmount } = await render(<StatChart type="bar" data={slices(3)} title="Top Specimen Types" />)
    // Recharts names the layout by the direction bars are stacked: 'vertical' puts categories down the side.
    expect(screen.getByTestId('bar-chart').dataset.layout).toBe('vertical')
    unmount()
    await render(<StatChart type="bar" data={slices(3)} title="Collection Timeline" orientation="vertical" />)
    expect(screen.getByTestId('bar-chart').dataset.layout).toBe('horizontal')
  })

  it('keeps bars over dates upright', async () => {
    const data = [1, 2, 3].map((d) => ({ name: `Jan ${d}`, value: d, date: Date.UTC(2024, 0, d) }))
    await render(<StatChart type="bar" data={data} title="Collection Timeline" dateKey="date" />)
    expect(screen.getByTestId('bar-chart').dataset.layout).toBe('horizontal')
  })

  it("sorts a crowded pie's bars by the pie's own dataKey", async () => {
    const data = slices(7).map(({ name, value }) => ({ name, value: 0, count: value }))
    await render(<StatChart type="pie" data={data} dataKey="count" title="Containers by Root Location" />)
    expect(screen.getByTestId('bar-chart').dataset.names).toBe('Type 7,Type 6,Type 5,Type 4,Type 3,Type 2,Type 1')
  })

  it('draws a slice past the eighth series colour in the Other grey', async () => {
    const { other } = getAppSeriesColors('light')
    await render(<StatChart type="pie" title="Specimens by Type" data={[{ name: 'Urine', value: 2, seriesIndex: 8 }]} />)
    expect(screen.getByTestId('slice').dataset.fill).toBe(other)
  })

  it("colours each slice by its series index, not its place in the data", async () => {
    const { series } = getAppSeriesColors('light')
    await render(
      <StatChart
        type="pie"
        title="Specimens by Source Type"
        data={[
          { name: 'Reagent', value: 5, seriesIndex: 2 },
          { name: 'Subject', value: 9, seriesIndex: 0 },
        ]}
      />,
    )
    expect(screen.getAllByTestId('slice').map((s) => s.dataset.fill)).toEqual([series[2], series[0]])
  })
})
