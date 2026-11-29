import { vi } from 'vitest'
import type { ApiClient } from '../../lib/api/client'
import { moduleApiKeys, type ApiModuleId } from './mock-api-domains'

const defaultUser = {
  id: 1,
  email: 'test@test.com',
  name: 'Test User',
  role: 'admin' as const,
}

const API_ROOT = '../../lib/api'

function syncThenable<T>(value: T) {
  return {
    then: (onFulfilled: (v: T) => void) => {
      onFulfilled(value)
      return { catch: () => ({ then: (f: () => void) => f() }) }
    },
    catch: () => ({ then: (f: () => void) => f() }),
  }
}

/**
 * Overrides for domain mocks. Each `*Api` key replaces the whole export object.
 * For `'client'`, `default` replaces methods on the unwrapped `api` client (not raw `axiosApi`).
 */
export type MockApiOverrides = {
  default?: Partial<ApiClient>
} & Record<string, unknown>

function applyAuthDefaults(
  actual: Record<string, unknown>,
  overrides: MockApiOverrides
): Record<string, unknown> {
  const authApi = actual.authApi as Record<string, unknown>
  return {
    ...actual,
    authApi: overrides.authApi ?? {
      ...authApi,
      getCurrentUser: vi.fn().mockImplementation(() =>
        syncThenable({ user: defaultUser })
      ),
    },
  }
}

function applyActivityDefaults(
  actual: Record<string, unknown>,
  overrides: MockApiOverrides
): Record<string, unknown> {
  const activityLogApi = actual.activityLogApi as Record<string, unknown>
  return {
    ...actual,
    activityLogApi: overrides.activityLogApi ?? {
      ...activityLogApi,
      list: vi.fn().mockResolvedValue({
        events: [],
        pagination: { page: 1, limit: 25, total: 0, totalPages: 0, hasMore: false },
      }),
      recordHistory: vi.fn().mockImplementation((entityType: string, entityId: string | number) =>
        Promise.resolve({
          record: { type: entityType, id: String(entityId) },
          events: [],
          pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false },
          createdBeforeTracking: false,
        })
      ),
      recent: vi.fn().mockResolvedValue({ events: [] }),
    },
  }
}

/**
 * Vitest factory for `vi.mock('../../lib/api/<domain>', ...)`.
 * Loads only the target module (avoids loading the full API graph per mock).
 */
export async function createMockedDomainModule(
  moduleId: ApiModuleId,
  overrides: MockApiOverrides = {}
): Promise<Record<string, unknown>> {
  const validKeys = moduleApiKeys(moduleId)
  const ignoredKeys = Object.keys(overrides).filter((key) => !validKeys.includes(key))
  if (ignoredKeys.length > 0) {
    throw new Error(
      `Invalid override key(s) for domain '${moduleId}': ${ignoredKeys.join(', ')}. Valid keys: ${validKeys.join(', ')}.`
    )
  }

  const actual = await vi.importActual<Record<string, unknown>>(`${API_ROOT}/${moduleId}`)
  const out: Record<string, unknown> = { ...actual }

  if (moduleId === 'client') {
    const clientApi = actual.api as ApiClient
    out.api = overrides.default
      ? ({ ...clientApi, ...overrides.default } as ApiClient)
      : clientApi
  } else {
    for (const key of validKeys) {
      if (key in overrides) {
        out[key] = overrides[key]
      }
    }
  }

  if (moduleId === 'auth') return applyAuthDefaults(out, overrides)
  if (moduleId === 'activity') return applyActivityDefaults(out, overrides)

  return out
}

export { modulesForOverrides, type ApiModuleId } from './mock-api-domains'
