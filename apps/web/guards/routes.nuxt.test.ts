import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { RouteLocationRaw } from 'vue-router'
import GithubCallbackPage from '~/pages/connect/github.vue'
import GitlabCallbackPage from '~/pages/connect/gitlab.vue'
import IndexPage from '~/pages/index.vue'
import TeamTasksPage from '~/pages/work/teams/[key]/index.vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { guardRoutes, qaIds, resolveGuardPath, type GuardCase } from './routes'

const navigated: RouteLocationRaw[] = []

mockNuxtImport('navigateTo', () => (to: RouteLocationRaw) => {
  navigated.push(to)
})

mockNuxtImport('useSelectedWorkspaceId', () => () => ref(qaIds.workspaceId))

mockNuxtImport('useWorkspaceSetupQuery', () => () => ({
  data: ref({ onboardingSeenAt: '2026-12-01T00:00:00.000Z' }),
  isError: ref(false),
  isPending: ref(false)
}))

const caseById = (id: string): GuardCase => {
  const found = guardRoutes.find(entry => entry.id === id)

  if (found === undefined) throw new Error(`Missing guard case: ${id}`)

  return found
}

const createFixtureFetch = (entry: GuardCase) => {
  const calls: string[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input)
    const url = new URL(raw, 'http://api.test')
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    calls.push(`${method} ${url.origin}${url.pathname}`)

    const match = entry.fixture.responses?.find(
      response => (response.method ?? 'GET') === method && url.pathname.endsWith(response.pathSuffix)
    )

    return Response.json(match?.body ?? { items: [] })
  }

  return { calls, fetchFake }
}

const mountWithFixture = async (component: Parameters<typeof mountSuspended>[0], entry: GuardCase) => {
  const { calls, fetchFake } = createFixtureFetch(entry)
  vi.stubGlobal('fetch', fetchFake)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(component, {
    route: resolveGuardPath(entry),
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()
  await vi.waitFor(() => expect(wrapper.find(entry.ready).exists()).toBe(true), { timeout: 5_000 })

  return { calls, wrapper }
}

beforeEach(() => {
  navigated.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('guard route mounted contracts', () => {
  test('renders team-tasks-board with the board ready marker and team-tasks-list with only the list marker', async () => {
    const boardCase = caseById('team-tasks-board')
    const listCase = caseById('team-tasks-list')

    const { wrapper: board } = await mountWithFixture(TeamTasksPage, boardCase)
    expect(board.find(boardCase.ready).exists()).toBe(true)

    const { wrapper: list } = await mountWithFixture(TeamTasksPage, listCase)
    expect(list.find(listCase.ready).exists()).toBe(true)
    expect(list.find(boardCase.ready).exists()).toBe(false)
  })

  test('redirects / to its declared target and marks it as a redirect, not a page', async () => {
    const home = caseById('home-redirect')

    expect(home.kind).toBe('redirect')

    if (home.kind !== 'redirect') return

    const { calls } = await mountWithFixture(IndexPage, home)

    expect(navigated).toContain(home.redirectTo)
    expect(calls).toEqual([])
  })

  test('renders connect/github and connect/gitlab callback cases with their fixtures without calling a provider', async () => {
    const github = caseById('connect-github')
    const gitlab = caseById('connect-gitlab')

    expect(github.kind).toBe('callback')
    expect(gitlab.kind).toBe('callback')

    const { wrapper: githubWrapper, calls: githubCalls } = await mountWithFixture(GithubCallbackPage, github)
    expect(githubWrapper.find(github.ready).exists()).toBe(true)
    expect(githubCalls).toEqual([])

    const { wrapper: gitlabWrapper, calls: gitlabCalls } = await mountWithFixture(GitlabCallbackPage, gitlab)
    expect(gitlabWrapper.find(gitlab.ready).exists()).toBe(true)
    expect(gitlabCalls).toEqual([])
  })
})
