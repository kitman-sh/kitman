import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { UButton } from '#components'
import { filledPrimaryButtons } from '~~/test/filled-buttons'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import MainActionGroup from '~/components/common/MainActionGroup.vue'
import MainActionRank from '~/components/common/MainActionRank.vue'
import InboxMcpApproval from '~/components/inbox/InboxMcpApproval.vue'
import InboxNewRun from '~/components/inbox/InboxNewRun.vue'
import OnboardingFlow from '~/components/onboarding/Flow.vue'
import MissionLatestUpdate from '~/components/missions/MissionLatestUpdate.vue'
import TaskPage from '~/components/tasks/TaskPage.vue'
import TaskStartRun from '~/components/tasks/TaskStartRun.vue'
import TeamTaskView from '~/components/tasks/TeamTaskView.vue'
import TriageQueue from '~/components/triage/TriageQueue.vue'
import VisionsPage from '~/pages/visions/index.vue'
import ProjectsPage from '~/pages/missions/index.vue'
import RunsPage from '~/pages/runs/index.vue'
import { onboardingView } from '~/utils/setup-steps'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: 'user-1', name: 'Ada', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

const at = '2026-11-14T14:00:00.000Z'

const triageState = {
  id: 's1',
  name: 'Triage',
  category: 'triage' as const,
  position: 0,
  color: '#94a3b8',
  agentPickup: false
}

const backlog = {
  id: 's2',
  name: 'Backlog',
  category: 'backlog' as const,
  position: 1,
  color: '#94a3b8',
  agentPickup: false
}

const task: TeamTask = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: 'Ship it',
  acceptanceCriteria: [],
  state: triageState,
  projectedStatus: shownTaskStatus(triageState),
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: at,
  updatedAt: at,
  revision: 1
}

const team = {
  id: 'team-1',
  key: 'PLA',
  name: 'Platform',
  states: [triageState, backlog],
  defaultStateId: 's2'
}

const answers = (path: string) => {
  if (path.endsWith('/tasks/PLA-1')) return task

  if (path.includes('/triage')) return { items: [task], onDuty: [] }

  if (path.endsWith('/teams/team-1')) return team

  return { items: [], files: [] }
}

const mountScreen = async (render: () => ReturnType<typeof h>, route = '/') => {
  const fetchFake = async (input: RequestInfo | URL) =>
    Response.json(answers(new URL(input instanceof Request ? input.url : input).pathname))

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(defineComponent({ render }), {
    route,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  return wrapper
}

const labels = (wrapper: Awaited<ReturnType<typeof mountScreen>>) =>
  wrapper.findAll('button').map(button => button.text() || button.attributes('aria-label'))

afterEach(() => vi.unstubAllGlobals())

describe('a screen shows one filled button', () => {
  test('the check names both filled buttons of a screen that shows two', async () => {
    const wrapper = await mountScreen(() => h('main', [h(UButton, { label: 'Save' }), h(UButton, { label: 'Send' })]))

    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Save', 'Send'])
  })

  test('Start run fills only its main button, not the Loop menu beside it', async () => {
    const wrapper = await mountScreen(() => h(TaskStartRun, { workspaceId: 'ws-1', task }))

    expect(labels(wrapper)).toContain('Start another Loop')
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Start run'])
  })

  test('a Task in Triage fills its Start run, not the Triage bar’s Accept', async () => {
    const wrapper = await mountScreen(() => h(TaskPage, { workspaceId: 'ws-1', routeKey: 'PLA-1' }))

    expect(labels(wrapper)).toContain('Accept')
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Start run'])
  })

  test('Triage with a Task open fills the Triage bar’s Accept, not the Task’s Start run', async () => {
    const wrapper = await mountScreen(() => h(TriageQueue, { workspaceId: 'ws-1' }), '/work/triage?task=PLA-1')

    expect(labels(wrapper)).toEqual(expect.arrayContaining(['Accept', 'Start run']))
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Accept'])
  })

  test('an empty Runs page fills only the header’s New run', async () => {
    const wrapper = await mountScreen(() => h(RunsPage), '/runs')

    expect(wrapper.text()).toContain('No Runs yet')
    expect(labels(wrapper).filter(label => label === 'New run')).toHaveLength(2)
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['New run'])
  })

  test('empty Missions and Visions pages fill only their header’s New button', async () => {
    for (const [page, route, label, empty] of [
      [ProjectsPage, '/missions', 'New mission', 'No Missions yet'],
      [VisionsPage, '/visions', 'New vision', 'No Visions yet']
    ] as const) {
      const wrapper = await mountScreen(() => h(page), route)

      expect(wrapper.text()).toContain(empty)
      expect(labels(wrapper).filter(shown => shown === label)).toHaveLength(2)
      expect(filledPrimaryButtons(wrapper.element)).toEqual([label])
    }
  })

  test('a Team’s Triage with a Task open on a narrow screen fills the Triage bar’s Accept, not New task', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {}
    }))

    const wrapper = await mountScreen(
      // SAFETY: TeamTaskView reads only the Team's id, key and name.
      () => h(TeamTaskView, { workspaceId: 'ws-1', team: { id: 'team-1', key: 'PLA', name: 'Platform' } as never }),
      '/work/teams/PLA?tab=triage&task=PLA-1'
    )

    expect(labels(wrapper)).toEqual(expect.arrayContaining(['New task', 'Accept']))
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Accept'])
  })

  test('an Inbox item’s own decision leads the header’s New run', async () => {
    const approval = await mountScreen(() =>
      h(MainActionGroup, () => [
        h(MainActionRank, { position: 0 }, () =>
          h(InboxMcpApproval, {
            workspaceId: 'ws-1',
            userId: 'user-1',
            executionId: 'execution-1',
            // SAFETY: InboxMcpApproval reads only its first notification's payload.
            item: { notifications: [{ payload: {} }] } as never
          })
        ),
        h(InboxNewRun)
      ])
    )

    expect(labels(approval)).toContain('New run')
    expect(filledPrimaryButtons(approval.element)).toEqual(['Approve'])

    const update = await mountScreen(() =>
      h(MainActionGroup, () => [
        h(MainActionRank, { position: 0 }, () =>
          h(MissionLatestUpdate, { workspaceId: 'ws-1', projectId: 'project-1', projectName: 'Launch' })
        ),
        h(InboxNewRun)
      ])
    )

    expect(labels(update)).toContain('New run')
    expect(filledPrimaryButtons(update.element)).toEqual(['Write update'])
  })

  const fresh = {
    forgeConnected: false,
    firstRepoBinding: null,
    verificationsApproved: false,
    machine: { ready: false, harnesses: [], missing: [] },
    secondMember: false,
    taskRun: false,
    onboardingSeenAt: null,
    oneClickConnect: { github: true, gitlab: true }
  }

  test('onboarding’s connect step fills only its first Connect button', async () => {
    const wrapper = await mountScreen(() =>
      h(OnboardingFlow, { setup: fresh, view: onboardingView(fresh, 'connect'), workspaceName: 'Acme', admin: true })
    )

    expect(labels(wrapper)).toEqual(expect.arrayContaining(['Connect GitLab.com', 'Connect GitHub']))
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Connect GitLab.com'])
  })

  test('onboarding’s done invite step fills Continue, not Send invites', async () => {
    const invited = { ...fresh, secondMember: true }

    const wrapper = await mountScreen(() =>
      h(OnboardingFlow, { setup: invited, view: onboardingView(invited, 'invite'), workspaceName: 'Acme', admin: true })
    )

    expect(labels(wrapper)).toContain('Send invites')
    expect(filledPrimaryButtons(wrapper.element)).toEqual(['Continue'])
  })
})
