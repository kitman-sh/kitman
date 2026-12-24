import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { InboxItem, Question, RunShow } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import InboxDetail from './InboxDetail.vue'

mockNuxtImport('useSignedInPersonId', () => () => computed(() => 'lead'))

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(false),
  subscribe: async () => ({ close: async () => undefined })
}))

afterEach(() => vi.unstubAllGlobals())

const at = '2026-12-10T10:00:00.000Z'

const answeredPmQuestion = (runId: string): Question => ({
  id: `q-${runId}`,
  workspaceId: 'ws-1',
  runId,
  stepKey: 'scope',
  waitId: `wait-${runId}`,
  prompt: 'Narrow the Mission to the Inbox?',
  options: ['Narrow', 'Keep'],
  responderPolicy: { eligibleMemberIds: ['lead'], allowWorkspaceAdmins: true },
  pm: { kind: 'mission_scope', recommendation: 'Narrow', reason: 'Two weeks saved.', handedOnByRunId: 'run-pm' },
  status: 'answered',
  createdAt: at,
  updatedAt: at
})

const overview = (runId: string, taskId?: string): RunShow => ({
  run: {
    id: runId,
    workspaceId: 'ws-1',
    teamId: 'team-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: at,
    createdAt: at,
    updatedAt: at,
    ...(taskId === undefined ? undefined : { taskId })
  },
  header: { loopTitle: 'Build' },
  display: { state: 'running', retried: false },
  graph: { columns: [], needs: [] },
  steps: [],
  questions: [answeredPmQuestion(runId)],
  children: [],
  activities: [],
  artifacts: [],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: []
})

const answeredItem = (runId: string, taskKey?: string): InboxItem => {
  const subject = { kind: 'run', id: runId } as const

  return {
    subject,
    unread: 0,
    latestAt: at,
    notifications: [
      {
        id: `n-${runId}`,
        workspaceId: 'ws-1',
        recipientUserId: 'lead',
        kind: 'question_waiting',
        subject,
        actorId: runId,
        actorName: 'Build',
        payload: taskKey === undefined ? {} : { taskKey, taskTitle: 'Group the Inbox' },
        title: 'Build is waiting on your answer',
        body: 'The Question "Narrow the Mission to the Inbox?" is open.',
        link: '/inbox',
        createdAt: at,
        readAt: at
      }
    ]
  }
}

const mountItem = async (item: InboxItem, shown: RunShow) => {
  const answer = async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : input.toString()

    if (url.endsWith(`/runs/${shown.run.id}/overview`)) return Response.json(shown)

    if (url.includes('/tasks/')) return Response.json({ message: 'Task not found' }, { status: 404 })

    return Response.json({ items: [], files: [] })
  }

  vi.stubGlobal('fetch', answer)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', answer))]]
  })

  const wrapper = await mountSuspended(InboxDetail, {
    props: {
      workspaceId: 'ws-1',
      userId: 'lead',
      item,
      items: [item],
      wide: true,
      keepFocus: () => undefined,
      snoozeOpen: false
    },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  return wrapper
}

const ratingControl = (wrapper: Awaited<ReturnType<typeof mountItem>>) => {
  const group = wrapper.find('[role="group"][aria-labelledby^="rate-"]')

  return group.exists() ? group.findAll('button').map(button => button.text().trim()) : []
}

describe('The Inbox item of an answered PM interruption', () => {
  test("asks its addressee whether it was theirs to decide, in the Run's pane", async () => {
    const wrapper = await mountItem(answeredItem('run-pm-ask'), overview('run-pm-ask'))

    expect(wrapper.text()).toContain('Was this yours to decide?')
    expect(ratingControl(wrapper)).toEqual(['Yes', 'No'])
  })

  test("asks it too when the item opens the Run's Task", async () => {
    const wrapper = await mountItem(answeredItem('run-handed-on', 'KIT-310'), overview('run-handed-on', 'task-1'))

    expect(wrapper.text()).toContain('Was this yours to decide?')
    expect(ratingControl(wrapper)).toEqual(['Yes', 'No'])
  })
})
