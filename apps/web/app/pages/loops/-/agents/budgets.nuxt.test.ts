import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { BudgetHistory, BudgetList } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { DOMWrapper, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import AgentsPage from './index.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: computed(() => ({
    actorType: 'human',
    userId: 'user-1',
    displayName: 'Ada',
    workspaceRole: 'admin' as const
  })),
  isPending: ref(false),
  isError: ref(false)
}))

const sampleBudgets: BudgetList = {
  workspaceId: 'ws-1',
  items: [
    {
      id: 'b-daily',
      owner: { workspaceId: 'ws-1' },
      name: 'daily-build',
      amountUsd: 10,
      period: 'day',
      match: { loop: 'build' },
      revision: 2,
      status: {
        periodStart: '2027-01-06T00:00:00.000Z',
        periodEnd: '2027-01-07T00:00:00.000Z',
        spentUsd: 12.5,
        remainingUsd: -2.5,
        spentShare: 1.25,
        complete: true,
        unpriced: 0,
        priced: 3
      },
      createdBy: 'user-1',
      createdAt: '2027-01-05T10:00:00.000Z',
      updatedAt: '2027-01-06T10:00:00.000Z'
    },
    {
      id: 'b-weekly',
      owner: { workspaceId: 'ws-1' },
      name: 'weekly-all',
      amountUsd: 50,
      period: 'week',
      revision: 1,
      status: {
        periodStart: '2027-01-04T00:00:00.000Z',
        periodEnd: '2027-01-11T00:00:00.000Z',
        spentUsd: 18,
        remainingUsd: 32,
        spentShare: 0.36,
        complete: false,
        unpriced: 2,
        priced: 4
      },
      createdBy: 'user-1',
      createdAt: '2027-01-04T10:00:00.000Z',
      updatedAt: '2027-01-04T10:00:00.000Z'
    }
  ]
}

const sampleHistory: BudgetHistory = {
  budgetId: 'b-daily',
  owner: { workspaceId: 'ws-1' },
  name: 'daily-build',
  deleted: false,
  items: [
    {
      id: 'rev-1',
      budgetId: 'b-daily',
      owner: { workspaceId: 'ws-1' },
      name: 'daily-build',
      revision: 1,
      action: 'created',
      amountUsd: 20,
      period: 'day',
      createdBy: 'user-1',
      createdAt: '2027-01-05T10:00:00.000Z'
    },
    {
      id: 'rev-2',
      budgetId: 'b-daily',
      owner: { workspaceId: 'ws-1' },
      name: 'daily-build',
      revision: 2,
      action: 'updated',
      amountUsd: 10,
      period: 'day',
      match: { loop: 'build' },
      createdBy: 'user-1',
      createdAt: '2027-01-06T10:00:00.000Z'
    }
  ]
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Agents page Budgets tab (AC #4)', () => {
  test('lists budgets with spent, remaining, completeness, and opens revision history', async () => {
    const fetchMock = vi.fn<typeof fetch>((input: RequestInfo | URL) => {
      const url = new URL(RuntimeType.isString(input) ? input : input instanceof URL ? input.href : input.url)

      if (url.pathname.endsWith('/teams')) return Promise.resolve(Response.json({ items: [] }))

      if (url.pathname.endsWith('/budgets/daily-build/history')) return Promise.resolve(Response.json(sampleHistory))

      if (url.pathname.endsWith('/budgets')) return Promise.resolve(Response.json(sampleBudgets))

      return Promise.resolve(Response.json({ items: [] }))
    })

    vi.stubGlobal('fetch', fetchMock)

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://localhost:3001', fetchMock))]]
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=budgets',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await flushPromises()
    await flushPromises()

    const text = wrapper.text()

    expect(text).toContain('daily-build')
    expect(text).toContain('$12.50')
    expect(text).toContain('-$2.50')
    expect(text).toContain('125.0%')
    expect(text).toContain('Complete')

    expect(text).toContain('weekly-all')
    expect(text).toContain('$18.00')
    expect(text).toContain('$32.00')
    expect(text).toContain('Incomplete (2 unpriced)')
    expect(text).toContain('upper bound')

    const dailyRow = wrapper.find('[data-budget-name="daily-build"]')
    const historyBtn = dailyRow.findAll('button').find(btn => btn.text().includes('History'))

    expect(historyBtn).toBeDefined()
    await historyBtn?.trigger('click')
    await flushPromises()
    await flushPromises()

    const bodyText = new DOMWrapper(document.body).text()

    expect(bodyText).toContain('daily-build budget history')
    expect(bodyText).toContain('r2')
    expect(bodyText).toContain('r1')
    expect(bodyText).toContain('$20.00')
  })
})
