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

const sampleTeam = {
  id: 'team-1',
  key: 'KIT',
  name: 'Kitman',
  visibility: 'workspace' as const,
  memberCount: 1,
  isMember: true,
  openTaskCount: 0
}

const sampleTeamBudgets: BudgetList = {
  workspaceId: 'ws-1',
  teamId: 'team-1',
  items: [
    {
      id: 'b-team',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      name: 'team-cap',
      amountUsd: 15,
      period: 'day',
      revision: 1,
      status: {
        periodStart: '2027-01-06T00:00:00.000Z',
        periodEnd: '2027-01-07T00:00:00.000Z',
        spentUsd: 3,
        remainingUsd: 12,
        spentShare: 0.2,
        complete: true,
        unpriced: 0,
        priced: 1
      },
      createdBy: 'user-1',
      createdAt: '2027-01-06T09:00:00.000Z',
      updatedAt: '2027-01-06T09:00:00.000Z'
    }
  ]
}

const deferred = <T>() => {
  let resolve!: (value: T) => void

  const promise = new Promise<T>(res => {
    resolve = res
  })

  return { promise, resolve }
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

  test('switching Owner/Team while save is in flight does not leak notice, error, or close into the new scope', async () => {
    const saveGate = deferred<Response>()

    const fetchMock = vi.fn<typeof fetch>((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(RuntimeType.isString(input) ? input : input instanceof URL ? input.href : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname.endsWith('/teams')) return Promise.resolve(Response.json({ items: [sampleTeam] }))

      if (url.pathname.endsWith('/budgets/daily-build') && method === 'PUT') return saveGate.promise

      if (url.pathname.endsWith('/budgets')) {
        return Promise.resolve(
          Response.json(url.searchParams.get('teamId') === 'team-1' ? sampleTeamBudgets : sampleBudgets)
        )
      }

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

    const dailyRow = wrapper.find('[data-budget-name="daily-build"]')
    const editBtn = dailyRow.findAll('button').find(btn => btn.text().includes('Edit'))

    expect(editBtn).toBeDefined()
    await editBtn?.trigger('click')
    await flushPromises()

    const saveBtn = new DOMWrapper(document.body).findAll('button').find(btn => btn.text().includes('Save budget'))

    expect(saveBtn).toBeDefined()
    await saveBtn?.trigger('click')
    await flushPromises()

    // Switch Owner/Team to KIT while the Workspace save is still in flight
    await useRouter().replace('/loops/-/agents?tab=budgets&team=KIT')
    await flushPromises()
    await flushPromises()

    // Open Team budget modal in the new scope
    const teamRow = wrapper.find('[data-budget-name="team-cap"]')
    const teamEditBtn = teamRow.findAll('button').find(btn => btn.text().includes('Edit'))

    expect(teamEditBtn).toBeDefined()
    await teamEditBtn?.trigger('click')
    await flushPromises()

    // Resolve the stale Workspace save now
    saveGate.resolve(
      Response.json({
        ...sampleBudgets.items[0]
      })
    )
    await flushPromises()
    await flushPromises()

    // The new Team modal must remain open and show no leaked save notice
    const bodyText = new DOMWrapper(document.body).text()

    expect(bodyText).toContain('Edit budget team-cap')
    expect(wrapper.text()).not.toContain('Saved budget daily-build')
  })

  test('switching Owner/Team while delete is in flight resets deleting state and does not leak notice into the new scope', async () => {
    const deleteGate = deferred<Response>()

    const fetchMock = vi.fn<typeof fetch>((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(RuntimeType.isString(input) ? input : input instanceof URL ? input.href : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname.endsWith('/teams')) return Promise.resolve(Response.json({ items: [sampleTeam] }))

      if (url.pathname.endsWith('/budgets/daily-build') && method === 'DELETE') return deleteGate.promise

      if (url.pathname.endsWith('/budgets')) {
        return Promise.resolve(
          Response.json(url.searchParams.get('teamId') === 'team-1' ? sampleTeamBudgets : sampleBudgets)
        )
      }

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

    const dailyRow = wrapper.find('[data-budget-name="daily-build"]')
    const deleteBtn = dailyRow.findAll('button').find(btn => btn.text().includes('Delete'))

    expect(deleteBtn).toBeDefined()
    await deleteBtn?.trigger('click')
    await flushPromises()

    // Switch Owner/Team to KIT while Workspace delete is still in flight
    await useRouter().replace('/loops/-/agents?tab=budgets&team=KIT')
    await flushPromises()
    await flushPromises()

    // New scope's Delete button must NOT be stuck disabled from the stale delete
    const teamRow = wrapper.find('[data-budget-name="team-cap"]')
    const teamDeleteBtn = teamRow.findAll('button').find(btn => btn.text().includes('Delete'))

    expect(teamDeleteBtn).toBeDefined()
    expect(teamDeleteBtn?.attributes('disabled')).toBeUndefined()

    // Resolve stale delete (should not leak notice into Team scope)
    deleteGate.resolve(
      Response.json({
        id: 'b-daily',
        owner: { workspaceId: 'ws-1' },
        name: 'daily-build',
        revision: 3,
        deleted: true,
        createdBy: 'user-1',
        createdAt: '2027-01-06T12:00:00.000Z'
      })
    )
    await flushPromises()
    await flushPromises()

    expect(wrapper.text()).not.toContain('Deleted budget daily-build')
    expect(wrapper.text()).not.toContain('Could not delete budget daily-build')
  })
})
