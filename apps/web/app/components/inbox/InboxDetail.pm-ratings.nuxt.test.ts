import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { InboxItem, ReadQuestion, RunShow } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import InboxItems from './InboxItems.vue'

mockNuxtImport('useSignedInPersonId', () => () => computed(() => 'lead'))

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(false),
  subscribe: async () => ({ close: async () => undefined })
}))

let mounted: { unmount: () => void } | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const at = '2026-12-10T10:00:00.000Z'

const pmQuestion = (runId: string, status: 'open' | 'answered'): ReadQuestion => ({
  id: `q-${runId}`,
  workspaceId: 'ws-1',
  runId,
  stepKey: 'scope',
  waitId: `wait-${runId}`,
  prompt: 'Narrow the Mission to the Inbox?',
  options: ['Narrow', 'Keep'],
  responderPolicy: { eligibleMemberIds: ['lead'], allowWorkspaceAdmins: true },
  pm: { kind: 'mission_scope', recommendation: 'Narrow', reason: 'Two weeks saved.', handedOnByRunId: 'run-pm' },
  acceptsDrafts: false,
  askerWriting: false,
  heldTasks: [],
  heldCount: 0,
  status,
  createdAt: at,
  updatedAt: at
})

const overview = (runId: string, questions: readonly ReadQuestion[], taskId?: string): RunShow => ({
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
  projectedStatus: shownRunStatus('running'),
  graph: { columns: [], needs: [] },
  steps: [],
  questions,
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

type Listed = {
  readonly runId: string
  readonly kind: InboxItem['notifications'][number]['kind']
  readonly title: string
  readonly action?: InboxItem['action']
  readonly taskKey?: string
}

const item = ({ runId, kind, title, action, taskKey }: Listed): InboxItem => {
  const subject = { kind: 'run', id: runId } as const

  return {
    subject,
    ...(action === undefined ? undefined : { action }),
    unread: 0,
    latestAt: at,
    notifications: [
      {
        id: `n-${kind}-${runId}`,
        workspaceId: 'ws-1',
        recipientUserId: 'lead',
        kind,
        subject,
        payload: taskKey === undefined ? {} : { taskKey, taskTitle: 'Group the Inbox' },
        title,
        body: title,
        link: '/inbox',
        createdAt: at,
        readAt: at
      }
    ]
  }
}

const asking = 'Build is waiting on your answer'

const rating = 'Build: was this yours to decide?'

/** The Inbox as the server lists it: answering `runId`'s Question resolves its item and lists its rating instead. */
const mountInbox = async (
  runId: string,
  options: { readonly taskKey?: string; readonly besides?: readonly InboxItem[] } = {}
) => {
  let answered = false

  // SAFETY: useWideLayout reads only `matches` and listens for `change`, which this stand-in has.
  vi.spyOn(window, 'matchMedia').mockReturnValue(Object.assign(new EventTarget(), { matches: true }) as never)

  const task = options.taskKey === undefined ? undefined : { taskKey: options.taskKey }

  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(new Request(input, init).url)

    if (pathname.endsWith('/inbox'))
      return Response.json({
        items: [
          ...(options.besides ?? []),
          answered
            ? item({ runId, kind: 'question_rating', title: rating, ...task })
            : item({ runId, kind: 'question_waiting', title: asking, action: 'answer', ...task })
        ]
      })

    if (pathname.endsWith('/answer')) {
      answered = true

      return Response.json({ run: overview(runId, []).run })
    }

    const shown = /\/runs\/([^/]+)\/overview$/.exec(pathname)?.[1]

    if (shown !== undefined)
      return Response.json(
        overview(
          shown,
          shown === runId ? [pmQuestion(runId, answered ? 'answered' : 'open')] : [],
          options.taskKey === undefined ? undefined : 'task-1'
        )
      )

    if (pathname.includes('/tasks/')) return Response.json({ message: 'Task not found' }, { status: 404 })

    return Response.json({ items: [], files: [] })
  }

  vi.stubGlobal('fetch', respond)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(InboxItems, {
    props: { workspaceId: 'ws-1', userId: 'lead', filter: 'inbox' },
    route: '/inbox',
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  mounted = wrapper

  const answer = async () => {
    const choice = await vi.waitFor(() => wrapper.get('button[aria-label^="Answer “Narrow”"]'))

    await choice.trigger('click')
    await vi.waitFor(() => expect(wrapper.find('button[aria-label^="Answer “Narrow”"]').exists()).toBe(false))
    await flushPromises()
  }

  const open = async (key: string) => {
    const link = await vi.waitFor(() => wrapper.get(`[data-inbox-row="${key}"] [data-row-link]`))

    await link.trigger('click')
    await vi.waitFor(() => expect(wrapper.find('.kitman-inbox-pane').exists()).toBe(true))
  }

  const ratingControls = () =>
    wrapper
      .findAll('.kitman-inbox-pane [role="group"][aria-labelledby^="rate-"]')
      .map(group => group.findAll('button').map(button => button.text().trim()))

  return { wrapper, answer, open, ratingControls }
}

describe('The Inbox item of an answered PM interruption', () => {
  test('stays in the list once answered there, and asks whether it was theirs to decide', async () => {
    const { wrapper, answer, open, ratingControls } = await mountInbox('run-pm-ask')

    await answer()
    await vi.waitFor(() => expect(wrapper.text()).toContain(rating))
    expect(wrapper.text()).not.toContain(asking)

    await open('run:run-pm-ask')
    await vi.waitFor(() => expect(ratingControls()).toEqual([['Yes', 'No']]))
    expect(wrapper.text()).toContain('Was this yours to decide?')
  })

  test("asks it in a Task's row led by another of its Runs", async () => {
    const { answer, open, ratingControls } = await mountInbox('run-handed-on', {
      taskKey: 'KIT-310',
      besides: [
        item({
          runId: 'run-review',
          kind: 'run_finished',
          title: 'Build finished',
          taskKey: 'KIT-310'
        })
      ]
    })

    await answer()
    await open('task-key:KIT-310')
    await vi.waitFor(() => expect(ratingControls()).toEqual([['Yes', 'No']]))
  })
})
