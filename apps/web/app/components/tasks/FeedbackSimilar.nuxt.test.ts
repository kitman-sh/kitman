import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { SimilarInput, SimilarResult } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import TaskPage from '~/components/tasks/TaskPage.vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-kitman'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-kitman', name: 'Kitman' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ id: 'triager-1', name: 'Ada', email: 'ada@example.test', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useToast', () => () => ({ add: () => {} }))

mockNuxtImport('showError', () => () => {})

const triageTeam = { id: 'team-triage', key: 'TRI', name: 'Triage' }

const feedbackTask = {
  id: 'task-fb-1',
  key: 'TRI-1',
  workspaceId: 'ws-kitman',
  team: triageTeam,
  number: 1,
  title: 'Idea from Kitman Feedback',
  description: JSON.stringify({ kind: 'idea', text: 'Download analytics tables for Excel' }),
  acceptanceCriteria: [],
  state: { id: 's-triage', name: 'Triage', category: 'triage', position: 0, color: '#94a3b8', agentPickup: false },
  priority: 'none',
  creator: { type: 'system', id: 'kitman_feedback' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: '2026-12-31T10:00:00.000Z',
  updatedAt: '2026-12-31T10:00:00.000Z',
  revision: 1
}

const normalTask = {
  ...feedbackTask,
  id: 'task-normal-1',
  key: 'TRI-2',
  title: 'Regular engineering task',
  creator: { type: 'human', id: 'triager-1' }
}

const candidateResult: SimilarResult = {
  items: [
    {
      kind: 'kitman_feedback',
      id: 'fb-existing',
      title: 'Export dashboard reports as CSV spreadsheets',
      owner: { kind: 'team', teamId: 'team-triage' },
      link: '/work/tasks/TRI-9',
      matchedBy: 'vector',
      rank: 1
    },
    {
      kind: 'task',
      id: 'task-csv',
      title: 'Add spreadsheet export endpoint',
      owner: { kind: 'team', teamId: 'team-triage' },
      link: '/work/tasks/TRI-10',
      matchedBy: 'lexical',
      rank: 2
    }
  ],
  mode: 'hybrid',
  pageInfo: { limit: 24, hasNextPage: false }
}

const emptyResult: SimilarResult = {
  items: [],
  mode: 'hybrid',
  pageInfo: { limit: 24, hasNextPage: false }
}

const makeRegistry = (options: { readonly task: typeof feedbackTask; readonly similarResult: SimilarResult }) => {
  const feedbackRefRequests: string[] = []
  const similarRequests: SimilarInput[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const path = new URL(request.url).pathname

    if (request.method === 'GET' && path === `/v1/tasks/${options.task.id}/feedback`) {
      feedbackRefRequests.push(path)

      return Response.json({ id: 'fb-new', kind: 'idea', teamId: triageTeam.id })
    }

    if (request.method === 'POST' && path === '/v1/workspaces/ws-kitman/similar') {
      // SAFETY: the app sends `SimilarInput` JSON on POST requests to `/similar`.
      const body = JSON.parse(await request.text()) as SimilarInput

      similarRequests.push(body)

      if ('kind' in body.to && body.to.kind === 'kitman_feedback') return Response.json(options.similarResult)

      return Response.json(emptyResult)
    }

    if (path === `/v1/workspaces/ws-kitman/tasks/${options.task.key}`) return Response.json(options.task)

    if (path === '/v1/workspaces/ws-kitman/teams') return Response.json({ items: [triageTeam] })

    if (path.endsWith('/timeline')) return Response.json({ items: [] })

    if (path.endsWith('/relations')) return Response.json({ items: [] })

    return Response.json({ items: [] })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { provide: { [registryKey as symbol]: registry }, feedbackRefRequests, similarRequests }
}

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 40))
  await flushPromises()
}

describe('Feedback Task page — Possibly the same', () => {
  test('shows Possibly the same candidates for a Feedback Task in the destination Team', async () => {
    const { provide, feedbackRefRequests, similarRequests } = makeRegistry({
      task: feedbackTask,
      similarResult: candidateResult
    })

    const wrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-kitman', routeKey: feedbackTask.key },
      global: { provide }
    })

    await settle()

    expect(feedbackRefRequests).toEqual(['/v1/tasks/task-fb-1/feedback'])
    expect(similarRequests).toContainEqual({
      scope: { teamId: 'team-triage' },
      to: { kind: 'kitman_feedback', id: 'fb-new' },
      kinds: ['kitman_feedback', 'task'],
      callSite: 'dedupe'
    })

    expect(wrapper.text()).toContain('Possibly the same')
    expect(wrapper.text()).toContain('Export dashboard reports as CSV spreadsheets')
    expect(wrapper.text()).toContain('Add spreadsheet export endpoint')
    expect(wrapper.text()).toContain('Mark as a duplicate or add as related from Relations.')
  })

  test('does not fetch task feedback or show Possibly the same on a normal Task', async () => {
    const { provide, feedbackRefRequests, similarRequests } = makeRegistry({
      task: normalTask,
      similarResult: candidateResult
    })

    const wrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-kitman', routeKey: normalTask.key },
      global: { provide }
    })

    await settle()

    expect(feedbackRefRequests).toEqual([])
    expect(similarRequests.some(req => 'kind' in req.to && req.to.kind === 'kitman_feedback')).toBe(false)
    expect(wrapper.text()).not.toContain('Possibly the same')
  })
})
