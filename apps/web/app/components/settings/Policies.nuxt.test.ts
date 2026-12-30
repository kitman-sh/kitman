import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { PolicyBlockSummary } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import type { PolicyRunner } from '~/utils/policies'
import Policies from './Policies.vue'

const teams = [
  { id: 'team-1', name: 'Design', key: 'DES', isMember: true },
  { id: 'team-2', name: 'Platform', key: 'PLA', isMember: false }
]

const people = {
  members: [
    { id: 'user-ada', name: 'Ada' },
    { id: 'user-lin', name: 'Lin' }
  ],
  nonMembers: []
}

const block = (policy: PolicyBlockSummary['policy'], over: Partial<PolicyBlockSummary> = {}): PolicyBlockSummary => ({
  policy,
  level: 'workspace',
  blockedByActorType: 'human',
  blockedByActorId: 'user-ada',
  blockedAt: '2026-12-01T09:00:00.000Z',
  ...over
})

const runner = (id: string, name: string, over: Partial<PolicyRunner> = {}): PolicyRunner => ({
  id,
  name,
  status: 'active',
  ownership: { kind: 'workspace', teamAccess: 'all' },
  teamGrantIds: [],
  capabilities: {
    harnesses: ['claude'],
    configWriters: [],
    sandboxBackends: ['srt'],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  },
  ...over
})

const hostSettings = (sandbox: 'host' | 'srt' | 'docker' | 'vm') => ({
  ioConcurrency: 'auto' as const,
  computeConcurrency: 'auto' as const,
  memoryGib: 'auto' as const,
  cpuCores: 'auto' as const,
  priority: 'normal' as const,
  sandbox,
  checkSandbox: null,
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  failedWorkspaceRetentionHours: 0,
  previousHarnesses: [],
  environmentDiskGib: 'auto' as const
})

type Mounted = {
  readonly items?: readonly PolicyBlockSummary[]
  readonly runners?: readonly PolicyRunner[]
  readonly teamId?: string
  readonly workspaceAdmin?: boolean
  readonly answerChange?: () => Response | Promise<Response>
  readonly runnersAnswer?: () => Response | Promise<Response>
}

let mounted: VueWrapper | undefined

const mountPolicies = async ({
  items = [],
  runners = [],
  teamId,
  workspaceAdmin = true,
  answerChange,
  runnersAnswer
}: Mounted) => {
  const changes: { readonly request: string; readonly body?: unknown }[] = []

  const answers = new Map<string, () => Response | Promise<Response>>([
    ['/policies', () => Response.json({ items })],
    ['/teams', () => Response.json({ items: teams })],
    ['/teams/team-1', () => Response.json({ ...teams[0], ...people })],
    ['/runners', () => (runnersAnswer ? runnersAnswer() : Response.json({ items: runners }))]
  ])

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'
    const path = url.pathname.replace(/^\/v1\/workspaces\/ws-\d/u, '')

    if (method === 'GET') return Promise.resolve(answers.get(path)?.() ?? Response.json({ items: [] }))

    changes.push({
      request: `${method} ${path}${url.search}`,
      ...(init?.body === undefined ? undefined : { body: init.body })
    })

    return Promise.resolve(answerChange?.() ?? Response.json({}))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(Policies, {
    props: { workspaceId: 'ws-1', workspaceAdmin, ...(teamId === undefined ? undefined : { teamId }) },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  mounted = wrapper
  await flushPromises()

  return { wrapper, changes }
}

const switchOf = (wrapper: VueWrapper, label: string) => wrapper.get(`button[role="switch"][aria-label="${label}"]`)

const isChecked = (wrapper: VueWrapper, label: string) => switchOf(wrapper, label).attributes('aria-checked') === 'true'

const isDisabled = (wrapper: VueWrapper, label: string) => switchOf(wrapper, label).attributes('disabled') !== undefined

const press = async (wrapper: VueWrapper, label: string) => {
  const button = wrapper.findAll('button').find(found => found.text().trim() === label)

  if (button === undefined)
    throw new Error(
      `no button ${label} among ${wrapper
        .findAll('button')
        .map(item => item.text().trim())
        .join(', ')}`
    )

  await button.trigger('click')
  await flushPromises()
}

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

describe('Settings › Policies', () => {
  test('shows both switches with their one-sentence explanations', async () => {
    const { wrapper } = await mountPolicies({})

    expect(wrapper.text()).toContain("Web search runs at the model's maker, so Egress cannot see it.")
    expect(wrapper.text()).toContain('Switched off, every agent Step needs an API key.')
    expect(isChecked(wrapper, 'Web search')).toBe(true)
    expect(isChecked(wrapper, 'Subscription logins')).toBe(true)
  })

  test('switches web search off for the Workspace and back on', async () => {
    const { wrapper, changes } = await mountPolicies({})

    await switchOf(wrapper, 'Web search').trigger('click')
    await flushPromises()

    expect(changes).toEqual([
      {
        request: 'PUT /policies/webSearch',
        body: encodeJsonStringSync({ level: 'workspace' })
      }
    ])

    wrapper.unmount()

    const blocked = await mountPolicies({ items: [block('webSearch')] })

    expect(isChecked(blocked.wrapper, 'Web search')).toBe(false)
    await switchOf(blocked.wrapper, 'Web search').trigger('click')
    await flushPromises()

    expect(blocked.changes).toEqual([{ request: 'DELETE /policies/webSearch?level=workspace' }])
  })

  test("switches web search off for a Team with the Team's scope", async () => {
    const { wrapper, changes } = await mountPolicies({ teamId: 'team-1', workspaceAdmin: false })

    await switchOf(wrapper, 'Web search').trigger('click')
    await flushPromises()

    expect(changes).toEqual([
      {
        request: 'PUT /policies/webSearch',
        body: encodeJsonStringSync({ teamId: 'team-1' })
      }
    ])
  })

  test('a Team sees a switch the Workspace has blocked as off and locked, with that reason', async () => {
    const { wrapper, changes } = await mountPolicies({
      teamId: 'team-1',
      items: [block('webSearch'), block('subscriptions', { level: 'team', teamId: 'team-1' })]
    })

    expect(isChecked(wrapper, 'Web search')).toBe(false)
    expect(isDisabled(wrapper, 'Web search')).toBe(true)
    expect(switchOf(wrapper, 'Web search').attributes('title')).toBe('Blocked by the Workspace')
    expect(wrapper.text()).toContain("Blocked by the Workspace. Change it in the Workspace's settings.")

    await switchOf(wrapper, 'Web search').trigger('click')
    await flushPromises()
    expect(changes).toEqual([])

    // The Team's own block is off but unlocked so the Team can lift it.
    expect(isChecked(wrapper, 'Subscription logins')).toBe(false)
    expect(isDisabled(wrapper, 'Subscription logins')).toBe(false)
  })

  test('lists the Runners without an API key before confirming subscriptions off', async () => {
    const runners: readonly PolicyRunner[] = [
      runner('r-host-none', 'alpha-host', {
        settings: hostSettings('host'),
        capabilities: { ...runner('r', 'r').capabilities, harnessKeys: {} }
      }),
      runner('r-host-unapproved', 'beta-unapproved', {
        settings: hostSettings('host'),
        capabilities: {
          ...runner('r', 'r').capabilities,
          harnessKeys: {},
          harnessWaysInVm: { claude: ['api_key'] }
        }
      }),
      runner('r-host-keyed', 'gamma-keyed', {
        settings: hostSettings('host'),
        capabilities: { ...runner('r', 'r').capabilities, harnessKeys: { claude: [] } }
      }),
      runner('r-vm-sub', 'delta-vm', {
        settings: hostSettings('vm'),
        capabilities: { ...runner('r', 'r').capabilities, harnessWaysInVm: { claude: ['subscription'] } }
      }),
      runner('r-vm-keyed', 'epsilon-vm-keyed', {
        settings: hostSettings('vm'),
        capabilities: { ...runner('r', 'r').capabilities, harnessWaysInVm: { claude: ['api_key'] } }
      }),
      runner('r-docker', 'zeta-docker', {
        settings: hostSettings('docker'),
        capabilities: { ...runner('r', 'r').capabilities, harnessKeys: { claude: [] } }
      }),
      runner('r-deploy', 'eta-deploy', {
        role: 'deploy',
        settings: hostSettings('host')
      }),
      runner('r-disabled', 'theta-disabled', {
        status: 'disabled',
        settings: hostSettings('host')
      })
    ]

    const { wrapper, changes } = await mountPolicies({ runners })

    await switchOf(wrapper, 'Subscription logins').trigger('click')
    await flushPromises()

    expect(changes).toEqual([])
    const listed = wrapper.findAll('ul li').map(item => item.get('strong').text())

    expect(listed).toEqual(['alpha-host', 'beta-unapproved', 'delta-vm', 'zeta-docker'])

    await press(wrapper, 'Keep')
    expect(changes).toEqual([])
    expect(wrapper.find('ul').exists()).toBe(false)
    expect(document.activeElement).toBe(switchOf(wrapper, 'Subscription logins').element)

    await switchOf(wrapper, 'Subscription logins').trigger('click')
    await flushPromises()
    await press(wrapper, 'Switch off subscription logins')

    expect(changes).toEqual([
      {
        request: 'PUT /policies/subscriptions',
        body: encodeJsonStringSync({ level: 'workspace' })
      }
    ])
  })

  test("filters unkeyed Runners to those serving the Team on a Team's page", async () => {
    const runners: readonly PolicyRunner[] = [
      runner('r-ws', 'shared-runner', { ownership: { kind: 'workspace', teamAccess: 'all' } }),
      runner('r-team-1', 'design-runner', { ownership: { kind: 'team', teamId: 'team-1' } }),
      runner('r-team-2', 'platform-runner', { ownership: { kind: 'team', teamId: 'team-2' } }),
      runner('r-selected-no', 'ungranted-runner', {
        ownership: { kind: 'workspace', teamAccess: 'selected' },
        teamGrantIds: ['team-2']
      }),
      runner('r-selected-yes', 'granted-runner', {
        ownership: { kind: 'workspace', teamAccess: 'selected' },
        teamGrantIds: ['team-1']
      })
    ]

    const { wrapper } = await mountPolicies({ teamId: 'team-1', runners })

    await switchOf(wrapper, 'Subscription logins').trigger('click')
    await flushPromises()

    expect(wrapper.findAll('ul li').map(item => item.get('strong').text())).toEqual([
      'design-runner',
      'granted-runner',
      'shared-runner'
    ])
  })

  test('shows switches read-only to people who may not change them', async () => {
    const workspace = await mountPolicies({ workspaceAdmin: false, items: [block('webSearch')] })

    expect(isChecked(workspace.wrapper, 'Web search')).toBe(false)
    expect(isDisabled(workspace.wrapper, 'Web search')).toBe(true)
    expect(isDisabled(workspace.wrapper, 'Subscription logins')).toBe(true)
    expect(workspace.wrapper.text()).toContain("Only Workspace owners and admins change the Workspace's policies.")

    workspace.wrapper.unmount()

    const otherTeam = await mountPolicies({ workspaceAdmin: false, teamId: 'team-2' })

    expect(isDisabled(otherTeam.wrapper, 'Web search')).toBe(true)
    expect(isDisabled(otherTeam.wrapper, 'Subscription logins')).toBe(true)
    expect(otherTeam.wrapper.text()).toContain(
      "Only the Team's members and Workspace owners and admins change its policies."
    )
  })

  test('shows an alert when the API refuses a change', async () => {
    const { wrapper } = await mountPolicies({
      answerChange: () =>
        Response.json({ error: { code: 'forbidden', message: 'Not yours to change' } }, { status: 403 })
    })

    await switchOf(wrapper, 'Web search').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Not saved')
  })

  test('closes an open confirmation prompt when switching scope', async () => {
    const { wrapper } = await mountPolicies({ runners: [runner('r-1', 'alpha')] })

    await switchOf(wrapper, 'Subscription logins').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('alpha')

    await wrapper.setProps({ teamId: 'team-1' })
    await flushPromises()

    expect(wrapper.find('ul').exists()).toBe(false)
  })

  test('holds confirm until Runners finish loading', async () => {
    const { promise, resolve } = Promise.withResolvers<Response>()
    const { wrapper, changes } = await mountPolicies({ runnersAnswer: () => promise })

    await switchOf(wrapper, 'Subscription logins').trigger('click')
    await flushPromises()

    const confirm = wrapper.findAll('button').find(button => button.text().trim() === 'Switch off subscription logins')

    expect(confirm?.attributes('disabled')).toBeDefined()
    expect(confirm?.attributes('title')).toBe('Reading the Runners')
    expect(changes).toEqual([])

    resolve(Response.json({ items: [runner('r-1', 'alpha')] }))
    await flushPromises()

    expect(wrapper.findAll('ul li').map(item => item.get('strong').text())).toEqual(['alpha'])
    expect(confirm?.attributes('disabled')).toBeUndefined()
  })
})
