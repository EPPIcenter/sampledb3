import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../../__tests__/helpers/render'
import ReviewStep from '../ReviewStep'
import type { BatchInfo, CSVFileData, CompositionStrains } from '../../../pages/ControlBatchWizard'
import type { ControlDefinition } from '../../../lib/api/controls'

const mockCreateBatchWithSpecimens = vi.fn()
const mockCreateBatchesWithSpecimens = vi.fn()
const mockSuggestBatchName = vi.fn()

vi.mock('../../../lib/api/controls', async () => {
  const { createMockedDomainModule } = await import('../../../__tests__/helpers/mock-api')
  return createMockedDomainModule('controls', {
    controlsApi: {
      createBatchWithSpecimens: (...args: unknown[]) => mockCreateBatchWithSpecimens(...args),
      createBatchesWithSpecimens: (...args: unknown[]) => mockCreateBatchesWithSpecimens(...args),
      suggestBatchName: (...args: unknown[]) => mockSuggestBatchName(...args),
    },
  })
})

const containerDefaults = {
  paper: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'spots' },
  cryovial_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'µL' },
  micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'µL' },
  static_well: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'spots' },
}

vi.mock('../../../lib/api/settings', async () => {
  const { createMockedDomainModule } = await import('../../../__tests__/helpers/mock-api')
  return createMockedDomainModule('settings', {
    settingsApi: {
      getValue: vi.fn(async (key: string) => {
        if (key === 'container_defaults') {
          return containerDefaults
        }
        return null
      }),
    },
  })
})

function makeBatchInfo(overrides: Partial<BatchInfo> = {}): BatchInfo {
  return {
    controlDefinitionId: null,
    controlDefinition: null,
    name: '',
    productionDate: '2024-06-01',
    ...overrides,
  }
}

function makeCsvFile(overrides: Partial<CSVFileData> = {}): CSVFileData {
  return {
    filename: 'test.csv',
    rows: [],
    errors: [],
    collectionId: 1,
    collectionName: 'Test Collection',
    ...overrides,
  }
}

describe('ReviewStep multi-batch CSV', () => {
  const compositionStrains: CompositionStrains = [{ id: 1, percentage: 100 }]

  beforeEach(() => {
    vi.clearAllMocks()
    mockSuggestBatchName.mockResolvedValue({ name: 'Suggested Batch' })
    mockCreateBatchesWithSpecimens.mockResolvedValue({ batches: [{ batch: { id: 101 }, specimens: [], createdCollections: [] }] })
  })

  it('does not call createBatchWithSpecimens when a density has no matching definition', async () => {
    const user = userEvent.setup()
    const def5000: ControlDefinition = {
      id: 10,
      name: 'Def 5000',
      controlType: 'blood',
      created: '',
      lastUpdated: '',
      targetDensity: 5000,
      unitSymbol: 'µL',
    }
    const csvFiles: CSVFileData[] = [
      makeCsvFile({
        rows: [
          { specimen_type_name: 'Whole Blood', density: 5000 },
          { specimen_type_name: 'Whole Blood', density: 99999 },
        ],
      }),
    ]
    const compositionDefinitions: ControlDefinition[] = [def5000]

    await render(
      <ReviewStep
        batchInfo={makeBatchInfo()}
        compositionStrains={compositionStrains}
        compositionDefinitions={compositionDefinitions}
        specimenTypes={[]}
        csvFiles={csvFiles}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={false}
      />
    )

    expect(screen.getByText(/No definition found/i)).toBeInTheDocument()
    const submitBtn = screen.getByRole('button', { name: /Create Batch/i })
    expect(submitBtn).toBeDisabled()

    await user.click(submitBtn)
    expect(mockCreateBatchesWithSpecimens).not.toHaveBeenCalled()
  })

  it('calls createBatchWithSpecimens with correct definition IDs when all densities match', async () => {
    const user = userEvent.setup()
    const def5000: ControlDefinition = {
      id: 10,
      name: 'Def 5000',
      controlType: 'blood',
      created: '',
      lastUpdated: '',
      targetDensity: 5000,
      unitSymbol: 'µL',
    }
    const def0: ControlDefinition = {
      id: 11,
      name: 'Def 0',
      controlType: 'blood',
      created: '',
      lastUpdated: '',
      targetDensity: 0,
    }
    const csvFiles: CSVFileData[] = [
      makeCsvFile({
        rows: [
          { specimen_type_name: 'Whole Blood', density: 5000 },
          { specimen_type_name: 'Whole Blood', density: 0 },
        ],
      }),
    ]
    const compositionDefinitions: ControlDefinition[] = [def5000, def0]

    const onSuccess = vi.fn()
    await render(
      <ReviewStep
        batchInfo={makeBatchInfo()}
        compositionStrains={compositionStrains}
        compositionDefinitions={compositionDefinitions}
        specimenTypes={[]}
        csvFiles={csvFiles}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={onSuccess}
        isAddMode={false}
      />
    )

    const submitBtn = screen.getByRole('button', { name: /Create Batch/i })
    expect(submitBtn).not.toBeDisabled()
    await user.click(submitBtn)

    await waitFor(() => {
      // Both densities go in one all-or-nothing request.
      expect(mockCreateBatchesWithSpecimens).toHaveBeenCalledTimes(1)
    })
    const batches = mockCreateBatchesWithSpecimens.mock.calls[0][0].batches as Array<{ batch: { controlDefinitionId: number } }>
    expect(batches).toHaveLength(2)
    const definitionIds = batches.map((b) => b.batch.controlDefinitionId)
    expect(definitionIds).toContain(10)
    expect(definitionIds).toContain(11)
  })

  it('shows definition dropdown when multiple definitions match same density and uses selected definition on submit', async () => {
    const user = userEvent.setup()
    const defA: ControlDefinition = {
      id: 20,
      name: 'Def A',
      controlType: 'blood',
      created: '',
      lastUpdated: '',
      targetDensity: 5000,
      unitSymbol: 'p/µL',
    }
    const defB: ControlDefinition = {
      id: 21,
      name: 'Def B',
      controlType: 'blood',
      created: '',
      lastUpdated: '',
      targetDensity: 5000,
      unitSymbol: '/mL',
    }
    const csvFiles: CSVFileData[] = [
      makeCsvFile({
        rows: [{ specimen_type_name: 'Whole Blood', density: 5000 }],
      }),
    ]
    const compositionDefinitions: ControlDefinition[] = [defA, defB]

    await render(
      <ReviewStep
        batchInfo={makeBatchInfo()}
        compositionStrains={compositionStrains}
        compositionDefinitions={compositionDefinitions}
        specimenTypes={[]}
        csvFiles={csvFiles}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={false}
      />
    )

    const select = screen.getByRole('combobox', { name: /Definition for density 5000/i })
    expect(select).toBeInTheDocument()
    expect(select).toHaveValue('')

    await user.selectOptions(select, '21')

    const submitBtn = screen.getByRole('button', { name: /Create Batch/i })
    await user.click(submitBtn)

    await waitFor(() => {
      expect(mockCreateBatchesWithSpecimens).toHaveBeenCalledTimes(1)
    })
    expect(mockCreateBatchesWithSpecimens).toHaveBeenCalledWith({
      fileName: 'test.csv',
      batches: [expect.objectContaining({ batch: expect.objectContaining({ controlDefinitionId: 21 }) })],
    })
  })
})

describe('ReviewStep multi-batch CSV errors', () => {
  it("shows the server's error instead of the HTTP status text", async () => {
    const user = userEvent.setup()
    vi.clearAllMocks()
    mockSuggestBatchName.mockResolvedValue({ name: 'Suggested Batch' })
    mockCreateBatchesWithSpecimens.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 400'), {
        response: { data: { error: "Control batch 2 ('B'): Specimen type not found. No control batches were created." } },
      }),
    )
    const def5000: ControlDefinition = {
      id: 10, name: 'Def 5000', controlType: 'blood', created: '', lastUpdated: '', targetDensity: 5000, unitSymbol: 'µL',
    }
    await render(
      <ReviewStep
        batchInfo={makeBatchInfo()}
        compositionStrains={[{ id: 1, percentage: 100 }]}
        compositionDefinitions={[def5000]}
        specimenTypes={[]}
        csvFiles={[makeCsvFile({ rows: [{ specimen_type_name: 'Whole Blood', density: 5000 }] })]}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={false}
      />
    )

    await user.click(screen.getByRole('button', { name: /Create Batch/i }))

    expect(await screen.findByText(/No control batches were created/)).toBeInTheDocument()
  })

  it('says "control batches" when the failure carries no message', async () => {
    const user = userEvent.setup()
    vi.clearAllMocks()
    mockSuggestBatchName.mockResolvedValue({ name: 'Suggested Batch' })
    mockCreateBatchesWithSpecimens.mockRejectedValue({})
    const def5000: ControlDefinition = {
      id: 10, name: 'Def 5000', controlType: 'blood', created: '', lastUpdated: '', targetDensity: 5000, unitSymbol: 'µL',
    }
    await render(
      <ReviewStep
        batchInfo={makeBatchInfo()}
        compositionStrains={[{ id: 1, percentage: 100 }]}
        compositionDefinitions={[def5000]}
        specimenTypes={[]}
        csvFiles={[makeCsvFile({ rows: [{ specimen_type_name: 'Whole Blood', density: 5000 }] })]}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={false}
      />
    )

    await user.click(screen.getByRole('button', { name: /Create Batch/i }))

    expect(await screen.findByText('Failed to create control batches')).toBeInTheDocument()
  })
})

describe('ReviewStep multi-batch CSV nested collection placement', () => {
  const compositionStrains: CompositionStrains = [{ id: 1, percentage: 100 }]

  beforeEach(() => {
    vi.clearAllMocks()
    mockSuggestBatchName.mockResolvedValue({ name: 'Suggested Batch' })
    mockCreateBatchesWithSpecimens.mockResolvedValue({ batches: [{ batch: { id: 103 }, specimens: [], createdCollections: [] }] })
  })

  it('nests collection.parent when CSV file has collectionName but no collectionId', async () => {
    const user = userEvent.setup()
    const def5000: ControlDefinition = {
      id: 10,
      name: 'Def 5000',
      controlType: 'blood',
      created: '',
      lastUpdated: '',
      targetDensity: 5000,
      unitSymbol: 'µL',
    }
    const csvFiles: CSVFileData[] = [
      makeCsvFile({
        collectionId: undefined,
        collectionName: 'New Box',
        collectionLocationId: 42,
        collectionType: 'box',
        containerType: 'paper',
        sheetName: 'Sheet 1',
        rows: [
          { specimen_type_name: 'Whole Blood', density: 5000 },
        ],
      }),
    ]
    const compositionDefinitions: ControlDefinition[] = [def5000]

    const onSuccess = vi.fn()
    await render(
      <ReviewStep
        batchInfo={makeBatchInfo()}
        compositionStrains={compositionStrains}
        compositionDefinitions={compositionDefinitions}
        specimenTypes={[]}
        csvFiles={csvFiles}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={onSuccess}
        isAddMode={false}
      />
    )

    const submitBtn = screen.getByRole('button', { name: /Create Batch/i })
    expect(submitBtn).not.toBeDisabled()
    await user.click(submitBtn)

    await waitFor(() => {
      expect(mockCreateBatchesWithSpecimens).toHaveBeenCalledTimes(1)
    })
    const payload = mockCreateBatchesWithSpecimens.mock.calls[0][0].batches[0]
    expect(payload).not.toHaveProperty('createCollections')
    expect(payload.specimens[0].containers[0]).toEqual({
      containerType: 'paper',
      collection: {
        type: 'sheet',
        name: 'Sheet 1',
        parent: { type: 'box', name: 'New Box', locationId: 42 },
      },
      quantity: 1,
      unitSymbol: 'spots',
    })
  })
})

describe('ReviewStep single-batch submitting state', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSuggestBatchName.mockResolvedValue({ name: 'Suggested Batch' })
  })

  it('re-enables submit button after API error', async () => {
    const user = userEvent.setup()
    mockCreateBatchWithSpecimens.mockRejectedValueOnce(new Error('Server error'))

    await render(
      <ReviewStep
        batchInfo={makeBatchInfo({ controlDefinitionId: 1, name: 'Batch 1' })}
        specimenTypes={[{
          id: 'st1',
          specimenTypeId: 1,
          specimenTypeName: 'Whole Blood',
          containerType: 'cryovial_tube',
          containers: [{ id: 'c1', quantity: 1, unitSymbol: 'µL', position: 'A1' }],
        }]}
        csvFiles={[]}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={false}
      />
    )

    const submitBtn = screen.getByRole('button', { name: /Create Batch/i })
    await user.click(submitBtn)

    await waitFor(() => {
      expect(submitBtn).not.toBeDisabled()
    })
  })

  it('re-enables submit button when onSuccess callback throws', async () => {
    const user = userEvent.setup()
    mockCreateBatchWithSpecimens.mockResolvedValueOnce({ batch: { id: 200 }, specimens: [], createdCollections: [] })

    const onSuccess = vi.fn(() => { throw new Error('Navigation failed') })

    await render(
      <ReviewStep
        batchInfo={makeBatchInfo({ controlDefinitionId: 1, name: 'Batch 1' })}
        specimenTypes={[{
          id: 'st1',
          specimenTypeId: 1,
          specimenTypeName: 'Whole Blood',
          containerType: 'cryovial_tube',
          containers: [{ id: 'c1', quantity: 1, unitSymbol: 'µL', position: 'A1' }],
        }]}
        csvFiles={[]}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={onSuccess}
        isAddMode={false}
      />
    )

    const submitBtn = screen.getByRole('button', { name: /Create Batch/i })
    await user.click(submitBtn)

    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalled()
    })

    await waitFor(() => {
      expect(submitBtn).not.toBeDisabled()
    })
  })
})

describe('ReviewStep CSV unit fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSuggestBatchName.mockResolvedValue({ name: 'Suggested Batch' })
    mockCreateBatchWithSpecimens.mockResolvedValue({ batch: { id: 102 }, specimens: [], createdCollections: [] })
  })

  it('uses container default unit when CSV row omits unit_symbol', async () => {
    const user = userEvent.setup()
    await render(
      <ReviewStep
        batchInfo={makeBatchInfo({ controlDefinitionId: 1 })}
        specimenTypes={[]}
        csvFiles={[
          makeCsvFile({
            containerType: 'micronix_tube',
            rows: [{ specimen_type_name: 'Whole Blood', position: 'A1' }],
          }),
        ]}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={true}
      />
    )

    const submitBtn = await screen.findByRole('button', { name: /Add Specimens/i })
    await user.click(submitBtn)

    await waitFor(() => {
      expect(mockCreateBatchWithSpecimens).toHaveBeenCalledTimes(1)
    })
    const payload = mockCreateBatchWithSpecimens.mock.calls[0][0]
    const container = payload.specimens[0].containers[0]
    expect(container.unitSymbol).toBe('µL')
  })
})

describe('ReviewStep multi-batch CSV batch names', () => {
  const compositionStrains: CompositionStrains = [{ id: 1, percentage: 100 }]

  beforeEach(() => {
    vi.clearAllMocks()
    mockSuggestBatchName.mockResolvedValue({ name: 'Def 5000 2024-06-01' })
    mockCreateBatchesWithSpecimens.mockResolvedValue({ batches: [{ batch: { id: 101 }, specimens: [], createdCollections: [] }] })
  })

  it('leaves naming to the server, so two files with the same density do not send the same name', async () => {
    const user = userEvent.setup()
    const def5000: ControlDefinition = {
      id: 10,
      name: 'Def 5000',
      controlType: 'blood',
      created: '',
      lastUpdated: '',
      targetDensity: 5000,
    }
    await render(
      <ReviewStep
        batchInfo={makeBatchInfo()}
        compositionStrains={compositionStrains}
        compositionDefinitions={[def5000]}
        specimenTypes={[]}
        csvFiles={[
          makeCsvFile({ filename: 'a.csv', rows: [{ specimen_type_name: 'Whole Blood', density: 5000 }] }),
          makeCsvFile({ filename: 'b.csv', rows: [{ specimen_type_name: 'Whole Blood', density: 5000 }] }),
        ]}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={false}
      />
    )

    await user.click(screen.getByRole('button', { name: /Create Batch/i }))

    await waitFor(() => {
      expect(mockCreateBatchesWithSpecimens).toHaveBeenCalledTimes(1)
    })
    const batches = mockCreateBatchesWithSpecimens.mock.calls[0][0].batches as Array<{ batch: { name?: string; productionDate?: string } }>
    expect(batches).toHaveLength(2)
    expect(mockCreateBatchesWithSpecimens.mock.calls[0][0].fileName).toBe('a.csv, b.csv')
    for (const { batch } of batches) {
      expect(batch).not.toHaveProperty('name')
      expect(batch.productionDate).toBe('2024-06-01')
    }
  })
})

describe('ReviewStep CSV zero quantity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateBatchWithSpecimens.mockResolvedValue({ batch: { id: 102 }, specimens: [], createdCollections: [] })
  })

  it('sends a quantity of 0 from a CSV row as 0', async () => {
    const user = userEvent.setup()
    await render(
      <ReviewStep
        batchInfo={makeBatchInfo({ controlDefinitionId: 1, name: 'Batch A' })}
        specimenTypes={[]}
        csvFiles={[
          makeCsvFile({
            containerType: 'micronix_tube',
            rows: [{ specimen_type_name: 'Whole Blood', position: 'A1', quantity: 0 }],
          }),
          makeCsvFile({
            containerType: 'paper',
            sheetName: 'Sheet1',
            rows: [{ specimen_type_name: 'DBS', quantity: 0 }],
          }),
        ]}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={false}
      />
    )

    await user.click(await screen.findByRole('button', { name: /Create Batch/i }))

    await waitFor(() => {
      expect(mockCreateBatchWithSpecimens).toHaveBeenCalledTimes(1)
    })
    const specimens = mockCreateBatchWithSpecimens.mock.calls[0][0].specimens as Array<{ containers: Array<{ quantity?: number }> }>
    const quantities = specimens.flatMap((s) => s.containers.map((c) => c.quantity))
    expect(quantities).toEqual([0, 0])
  })

  it('forwards uploaded CSV base fileName on single-batch and multi-batch submits (Spec 2)', async () => {
    const user = userEvent.setup()
    await render(
      <ReviewStep
        batchInfo={makeBatchInfo({ controlDefinitionId: 1, name: 'Batch FileName' })}
        specimenTypes={[]}
        csvFiles={[
          makeCsvFile({
            filename: 'C:\\exports\\single-controls.csv',
            containerType: 'micronix_tube',
            rows: [{ specimen_type_name: 'Whole Blood', position: 'A1', quantity: 50 }],
          }),
        ]}
        onBack={() => {}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isAddMode={false}
      />
    )
    await user.click(await screen.findByRole('button', { name: /Create Batch/i }))
    await waitFor(() => {
      expect(mockCreateBatchWithSpecimens).toHaveBeenCalledTimes(1)
    })
    expect(mockCreateBatchWithSpecimens.mock.calls[0][0]).toMatchObject({
      fileName: 'single-controls.csv',
    })
  })
})
