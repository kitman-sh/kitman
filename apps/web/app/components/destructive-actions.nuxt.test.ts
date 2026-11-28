import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { TeamDetail, TeamList } from '@kitman-sh/sdk/effect'
import type { RepoBinding } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { presetQuery } from '~/utils/task-query'
import ApprovedVerifications from './settings/ApprovedVerifications.vue'
import DeployBindings from './settings/DeployBindings.vue'
import Kits from './settings/Kits.vue'
import Secrets from './settings/Secrets.vue'
import StandingConstraints from './settings/StandingConstraints.vue'
import SavedViewDirectory from './tasks/SavedViewDirectory.vue'
import TeamDirectory from './teams/TeamDirectory.vue'
import TeamMembers from './teams/TeamMembers.vue'

const ada = { id: 'user-ada', name: 'Ada', email: 'ada@example.test' }

const grace = { id: 'user-grace', name: 'Grace', email: 'grace@example.test' }

const team: TeamDetail = {
  id: 'team-1',
  key: 'KIT',
  name: 'Kitman',
  visibility: 'workspace',
  memberCount: 1,
  isMember: true,
  states: [],
  defaultStateId: 'state-1',
  milestoneMapping: {},
  members: [ada],
  nonMembers: [],
  triageRotation: { memberIds: [] }
}

const listedTeam = (change: Partial<TeamList['items'][number]> = {}): TeamList['items'][number] => ({
  id: team.id,
  key: team.key,
  name: team.name,
  visibility: team.visibility,
  memberCount: team.memberCount,
  isMember: true,
  ...change
})

const softwareEngineering = {
  id: 'software-engineering',
  kind: 'kit',
  name: 'Software Engineering',
  publisher: 'Kitman',
  description: 'Supplies every Loop.',
  category: 'Engineering',
  source: 'npm @kitman-sh/software-engineering',
  reference: { type: 'npm', name: '@kitman-sh/software-engineering' },
  status: { state: 'installed', version: '0.12.4' }
}

const softwareEngineeringPreview = {
  name: '@kitman-sh/software-engineering',
  version: '0.12.4',
  loops: Array.from({ length: 14 }, (_, index) => ({ id: `loop-${index}`, title: `Loop ${index}`, when: [] })),
  agents: [],
  skills: [],
  plugins: [],
  mcpServers: [],
  secrets: []
}

const repoBinding: RepoBinding = {
  id: 'binding-1',
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.example.test',
  owner: 'acme',
  name: 'platform',
  defaultTargetBranch: 'master',
  credentialRefs: [],
  status: 'active',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
}

const verification = {
  id: 'check-1',
  repoBindingId: 'binding-1',
  name: 'test',
  command: 'bun run test',
  approvedByUserId: 'ada',
  createdAt: '2026-11-01T12:00:00.000Z'
}

const secret = {
  name: 'GRAFANA_TOKEN',
  scope: 'workspace',
  hosts: ['grafana.example.test'],
  setByActorType: 'human',
  setByActorId: 'ada',
  setAt: '2026-11-01T12:00:00.000Z'
}

const constraint = {
  id: 'constraint-1',
  repoBindingId: 'binding-1',
  text: 'rule:protected_paths:db/migrations/**',
  addedByUserId: 'ada',
  createdAt: '2026-11-01T12:00:00.000Z'
}

const savedView = {
  id: 'view-1',
  name: 'Open bugs',
  scope: { kind: 'team', teamId: team.id },
  query: presetQuery('all'),
  createdBy: 'user-ada',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
}

const deployBinding = {
  id: 'deploy-1',
  repoBindingId: 'binding-1',
  repository: 'acme/platform',
  branch: 'master',
  kitName: '@acme/loops',
  layer: 'workspace',
  createdByUserId: 'ada',
  createdAt: '2026-11-01T12:00:00.000Z'
}

const fakeApi = (teams: readonly TeamList['items'][number][] = [listedTeam()]) => {
  const listed: ReadonlyArray<readonly [string, unknown]> = [
    ['/teams', { items: teams }],
    ['/marketplace', { items: [softwareEngineering] }],
    ['/kits', { items: [] }],
    ['/kit-installs/preview', softwareEngineeringPreview],
    ['/verifications', { items: [verification] }],
    ['/secrets', { items: [secret] }],
    ['/constraints', { items: [constraint] }],
    ['/saved-views', { items: [savedView] }],
    ['/deploy-bindings', { items: [deployBinding] }]
  ]

  const writes: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'

    if (method !== 'GET') writes.push(`${method} ${url.pathname}`)

    const body = (method === 'GET' ? listed.find(([suffix]) => url.pathname.endsWith(suffix))?.[1] : undefined) ?? team

    return Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue(body))))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { writes, global: { provide: { [registryKey as symbol]: registry } } }
}

const buttonByText = (wrapper: VueWrapper, text: string) => {
  const button = wrapper.findAll('button').find(candidate => candidate.text() === text)

  if (button === undefined) throw new Error(`No "${text}" button`)

  return button
}

/** Presses `trigger`, checks nothing was sent, then presses the button that names `consequence`. */
const confirmThrough = async (wrapper: VueWrapper, writes: readonly string[], trigger: string, consequence: string) => {
  await flushPromises()
  await wrapper.get(trigger).trigger('click')
  await flushPromises()

  expect(writes).toEqual([])

  await buttonByText(wrapper, consequence).trigger('click')
  await flushPromises()
}

describe('Destructive actions ask before they run', () => {
  test('Leave on a Team sends only once its consequence is confirmed', async () => {
    const { writes, global } = fakeApi([listedTeam({ memberCount: 3 })])

    const wrapper = await mountSuspended(TeamDirectory, { props: { workspaceId: 'ws-1' }, global })

    await confirmThrough(wrapper, writes, '[aria-label="Leave Kitman"]', 'Leave Kitman; you can join it again')

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/teams/team-1/leave'])
  })

  test('Leave on a private Team names that only its members can add you back', async () => {
    const { writes, global } = fakeApi([listedTeam({ visibility: 'private', memberCount: 3 })])

    const wrapper = await mountSuspended(TeamDirectory, { props: { workspaceId: 'ws-1' }, global })

    await confirmThrough(
      wrapper,
      writes,
      '[aria-label="Leave Kitman"]',
      'Leave Kitman, which only its members can add you back to'
    )

    expect(writes).toHaveLength(1)
  })

  test("the last member of a private Team can't leave it, and is told why", async () => {
    const { global } = fakeApi([listedTeam({ visibility: 'private', memberCount: 1 })])

    const wrapper = await mountSuspended(TeamDirectory, { props: { workspaceId: 'ws-1' }, global })

    await flushPromises()

    expect(wrapper.get('[aria-label="Leave Kitman"]').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('The last member of a private Team cannot leave it.')
  })

  test("removing a workspace Team's last member warns that it is left with no members", async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(TeamMembers, { props: { workspaceId: 'ws-1', team }, global })

    await wrapper.get('[aria-label="Remove Ada"]').trigger('click')

    expect(wrapper.text()).toContain('Ada is its only member.')

    await buttonByText(wrapper, 'Remove Ada, leaving Kitman with no members').trigger('click')
    await flushPromises()

    expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/teams/team-1/members/user-ada'])
  })

  test("Remove names the triage duty a member leaves, and a private Team's last member can't be removed", async () => {
    const { global } = fakeApi()

    const onDuty = { ...team, members: [ada, grace], triageRotation: { memberIds: [grace.id] } }

    const wrapper = await mountSuspended(TeamMembers, { props: { workspaceId: 'ws-1', team: onDuty }, global })

    await wrapper.get('[aria-label="Remove Grace"]').trigger('click')

    expect(buttonByText(wrapper, 'Remove Grace from Kitman and its triage duty')).toBeDefined()

    await wrapper.setProps({ team: { ...team, visibility: 'private' } })

    expect(wrapper.get('[aria-label="Remove Ada"]').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('The last member of a private Team cannot be removed.')
  })

  test('Remove on the Software Engineering Kit names its 14 Loops before it removes it', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(Kits, { props: { workspaceId: 'ws-1' }, global })

    await confirmThrough(
      wrapper,
      writes,
      '[aria-label="Remove Software Engineering from this Workspace"]',
      'Remove Software Engineering from this Workspace, with its 14 Loops'
    )

    expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/kit-installs/%40kitman-sh%2Fsoftware-engineering'])
  })

  test('Remove on an approved verification sends only once confirmed', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(ApprovedVerifications, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding] },
      global
    })

    await confirmThrough(wrapper, writes, '[aria-label="Remove test"]', 'Remove test, so no Runner runs it as evidence')

    expect(writes).toHaveLength(1)
  })

  test("Delete on a Secret says its value can't be recovered before it deletes it", async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(Secrets, {
      props: { workspaceId: 'ws-1', title: 'Workspace Secrets', canChange: true },
      global
    })

    await confirmThrough(
      wrapper,
      writes,
      '[aria-label="Delete GRAFANA_TOKEN"]',
      'Delete GRAFANA_TOKEN; its value cannot be recovered'
    )

    expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/secrets/GRAFANA_TOKEN'])
  })

  test('Remove on a standing constraint sends only once confirmed', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(StandingConstraints, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding] },
      global
    })

    await confirmThrough(
      wrapper,
      writes,
      `[aria-label="Remove ${constraint.text}"]`,
      'Remove it from the Intent of every new Run'
    )

    expect(writes).toHaveLength(1)
  })

  test("Delete on a Team's saved View names that it goes for everyone in the Team", async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(SavedViewDirectory, { props: { workspaceId: 'ws-1' }, global })

    await confirmThrough(wrapper, writes, '[aria-label="Delete Open bugs"]', 'Delete Open bugs for everyone in Kitman')

    expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/saved-views/view-1'])
  })

  test('Unbind on a Deploy Binding names the deploys it stops before it unbinds', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(DeployBindings, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding], canChange: true },
      global
    })

    await flushPromises()
    await buttonByText(wrapper, 'Unbind').trigger('click')
    await flushPromises()

    expect(writes).toEqual([])

    await buttonByText(wrapper, 'Unbind, so @acme/loops no longer deploys from acme/platform branch master').trigger(
      'click'
    )
    await flushPromises()

    expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/deploy-bindings/deploy-1'])
  })
})
