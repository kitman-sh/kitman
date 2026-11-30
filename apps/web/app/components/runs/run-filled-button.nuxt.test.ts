import type { RunShow } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { filledPrimaryButtons } from '~~/test/filled-buttons'
import ProgramRunView from './ProgramRunView.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useSignedInPersonId', () => () => computed(() => 'user-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: 'user-1', name: 'Ada', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

let mounted: VueWrapper | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  vi.unstubAllGlobals()
})

const at = '2026-11-14T14:00:00.000Z'

const head = '562e173be03b8ff2efb05345d12df18815438a4b'

const agentStep = (status: string) => ({
  id: 'agent_work/implement',
  name: 'implement',
  kind: 'agent',
  status,
  startedAt: at,
  attempts: [{ id: 'attempt-1', attempt: 1, status: status === 'failed' ? 'failed' : 'running', startedAt: at }]
})

const overviewOf = (
  runId: string,
  state: string,
  step: ReturnType<typeof agentStep>,
  extra: Partial<Pick<RunShow, 'header' | 'waiting'>> = {}
) => ({
  run: {
    id: runId,
    workspaceId: 'ws-1',
    teamId: 'team-1',
    loopId: 'build',
    resourceVersion: 1,
    status: state === 'failed' ? 'failed' : 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: at,
    createdAt: at,
    updatedAt: at
  },
  header: { loopTitle: 'Build', startedBy: { kind: 'person', name: 'Ada' } },
  display: { state, retried: false },
  graph: { columns: [[step]], needs: [] },
  steps: [],
  questions: [],
  children: [],
  activities: [],
  artifacts: [],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: [],
  ...extra
})

const changeRequest = {
  id: 'cr-1',
  workspaceId: 'ws-1',
  taskIds: [],
  repoBindingId: 'repo-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  repositoryName: 'platform',
  providerRepositoryId: '1',
  url: 'https://gitlab.com/acme/platform/-/merge_requests/1',
  externalId: '1',
  title: 'Add it',
  sourceBranch: 'kitman/KIT-1',
  targetBranch: 'master',
  status: 'open',
  draft: false,
  providerMetadata: { headCommitSha: head },
  lastObservedAt: at,
  createdByActorType: 'agent',
  createdByActorId: 'run:build-1',
  createdAt: at,
  updatedAt: at
}

const files = {
  forge: 'GitLab',
  url: changeRequest.url,
  headSha: head,
  files: [
    {
      path: 'src/intake.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: '@@ -1,3 +1,3 @@\n a\n-b\n+c\n d',
      patchState: 'shown'
    }
  ]
}

const mountRun = async (overview: ReturnType<typeof overviewOf>, actions: readonly string[], query: string) => {
  window.localStorage.clear()

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname

    if (path.endsWith('/overview')) return Response.json(overview)

    if (path.endsWith('/actions'))
      return Response.json({ items: actions.map(kind => ({ id: kind, title: kind, kind })) })

    if (path.endsWith('/change-requests/cr-1')) return Response.json(changeRequest)

    if (path.endsWith('/change-requests/cr-1/files')) return Response.json(files)

    if (path.endsWith('/readiness'))
      return Response.json({
        state: 'blocked',
        headCommitSha: head,
        observedAt: at,
        refreshDueAt: at,
        freshness: 'current',
        permissionState: 'ready',
        providerUrl: changeRequest.url,
        gates: {},
        reasons: [],
        delivery: 'gated'
      })

    return Response.json({ items: [], files: [] })
  })

  const runId = overview.run.id

  const wrapper = await mountSuspended(ProgramRunView, {
    props: { runId },
    route: `/runs/${runId}${query}`,
    attachTo: document.body
  })

  mounted = wrapper

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  return wrapper
}

describe('a Run shows one filled button', () => {
  test('a failed resumable Run with its failed Step open fills only the header’s Retry', async () => {
    const wrapper = await mountRun(
      overviewOf('run-failed', 'failed', agentStep('failed')),
      ['resume'],
      '?step=agent_work/implement'
    )

    expect(wrapper.findAll('button').filter(button => button.text() === 'Retry')).toHaveLength(2)
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Retry'])
  })

  test('a running Run with its live Step open on the Live tab fills one Send to the agent', async () => {
    const wrapper = await mountRun(
      overviewOf('run-live', 'running', agentStep('running')),
      ['stop'],
      '?tab=live&step=agent_work/implement'
    )

    expect(
      wrapper.findAll('button[type="submit"]').filter(button => button.text() === 'Send to the agent')
    ).toHaveLength(2)
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Send to the agent'])
  })

  test('a Run awaiting approval, on its Files tab, fills one Approve', async () => {
    const wrapper = await mountRun(
      overviewOf('run-approval', 'blocked', agentStep('succeeded'), {
        header: {
          loopTitle: 'Build',
          startedBy: { kind: 'person', name: 'Ada' },
          changeRequest: { id: 'cr-1', title: 'Add it', url: changeRequest.url }
        },
        waiting: [
          {
            kind: 'event',
            name: 'approval',
            event: 'change_request.approval',
            timesOutAt: at,
            changeRequestId: 'cr-1',
            head
          }
        ]
      }),
      [],
      '?tab=files'
    )

    expect(wrapper.findAll('button').filter(button => button.text().startsWith('Approve')).length).toBeGreaterThan(1)
    expect(filledPrimaryButtons(wrapper.element)).toHaveLength(1)
    expect(
      filledPrimaryButtons(wrapper.get('[aria-labelledby="change-request-approval-heading"]').element)
    ).toHaveLength(1)
  })
})
