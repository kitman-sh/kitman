import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { TeamDetail, TeamList } from '@kitman-sh/sdk/effect'
import type { MarketplaceItem, RepoBinding } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { h, ref } from 'vue'
import { marketplaceAction } from '~/utils/marketplace'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { presetQuery } from '~/utils/task-query'
import Claims from './settings/Claims.vue'
import DeployBindings from './settings/DeployBindings.vue'
import Kits from './settings/Kits.vue'
import MarketplaceAction from './marketplace/Action.vue'
import Secrets from './settings/Secrets.vue'
import TaskTypes from './settings/TaskTypes.vue'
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
  openTaskCount: 0,
  ...change
})

const softwareEngineering: MarketplaceItem = {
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

const secret = {
  name: 'GRAFANA_TOKEN',
  scope: 'workspace',
  hosts: ['grafana.example.test'],
  setByActorType: 'human',
  setByActorId: 'ada',
  setAt: '2026-11-01T12:00:00.000Z'
}

const targetSecret = {
  ...secret,
  name: 'NPM_TOKEN',
  hosts: [],
  deployTarget: { repoBindingId: repoBinding.id, target: 'npm' }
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

const claim = {
  resource: 'stage',
  runId: 'run-1',
  loopId: 'deploy',
  runStatus: 'failed',
  claimedAt: '2026-11-01T12:00:00.000Z',
  waiting: ['run-2']
}

const taskType = (id: string, name: string, isDefault: boolean) => ({
  id,
  name,
  color: '#888888',
  isDefault,
  taskCount: 3
})

const fakeApi = (
  teams: readonly TeamList['items'][number][] = [listedTeam()],
  claims: readonly (typeof claim)[] = [claim],
  /** Writes to paths ending so stay unanswered until `answerHeld` is called. */
  held?: string
) => {
  const listed: ReadonlyArray<readonly [string, unknown]> = [
    ['/teams', { items: teams }],
    ['/marketplace', { items: [softwareEngineering] }],
    ['/kits', { items: [] }],
    ['/kit-installs/preview', softwareEngineeringPreview],
    ['/secrets', { items: [secret, targetSecret] }],
    ['/repo-bindings', { items: [repoBinding] }],
    ['/saved-views', { items: [savedView] }],
    ['/deploy-bindings', { items: [deployBinding] }],
    ['/claims', { items: claims }],
    ['/task-types', { items: [taskType('type-feature', 'Feature', true), taskType('type-bug', 'Bug', false)] }]
  ]

  const writes: string[] = []

  const waiting: (() => void)[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'

    if (method !== 'GET') writes.push(`${method} ${url.pathname}${url.search}`)

    const body = (method === 'GET' ? listed.find(([suffix]) => url.pathname.endsWith(suffix))?.[1] : undefined) ?? team

    const response = () => new Response(encodeJsonStringSync(RuntimeType.toJsonValue(body)))

    return method !== 'GET' && held !== undefined && url.pathname.endsWith(held)
      ? new Promise<Response>(resolve => waiting.push(() => resolve(response())))
      : Promise.resolve(response())
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const answerHeld = () => waiting.splice(0).forEach(answer => answer())

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { writes, answerHeld, global: { provide: { [registryKey as symbol]: registry } } }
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

const chooseFromMenu = async (wrapper: VueWrapper, menu: string, item: string) => {
  await flushPromises()
  await wrapper.get(`button[aria-label="${menu}"]`).trigger('keydown', { key: 'Enter' })
  await flushPromises()

  const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    candidate => candidate.textContent?.trim() === item
  )

  if (found === undefined) throw new Error(`No "${item}" in ${menu}`)

  found.click()
  await flushPromises()
}

describe('Destructive actions ask before they run', () => {
  test('Leave on a Team lives in its row menu and sends only once its consequence is confirmed', async () => {
    const { writes, global } = fakeApi([listedTeam({ memberCount: 3 })])

    const wrapper = await mountSuspended(TeamDirectory, {
      props: { workspaceId: 'ws-1' },
      global,
      attachTo: document.body
    })

    await chooseFromMenu(wrapper, 'Actions for Kitman', 'Leave')

    expect(writes).toEqual([])

    await buttonByText(wrapper, 'Leave Kitman; you can join it again').trigger('click')
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/teams/team-1/leave'])

    wrapper.unmount()
  })

  test('Leave warns the last member of a Team that it is left with no members', async () => {
    const { writes, global } = fakeApi([listedTeam({ memberCount: 1 })])

    const wrapper = await mountSuspended(TeamDirectory, {
      props: { workspaceId: 'ws-1' },
      global,
      attachTo: document.body
    })

    await chooseFromMenu(wrapper, 'Actions for Kitman', 'Leave')

    expect(wrapper.text()).toContain('You are its only member.')

    await buttonByText(wrapper, 'Leave Kitman, leaving it with no members').trigger('click')
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/teams/team-1/leave'])

    wrapper.unmount()
  })

  test('Leave on a private Team names that only its members can add you back', async () => {
    const { writes, global } = fakeApi([listedTeam({ visibility: 'private', memberCount: 3 })])

    const wrapper = await mountSuspended(TeamDirectory, {
      props: { workspaceId: 'ws-1' },
      global,
      attachTo: document.body
    })

    await chooseFromMenu(wrapper, 'Actions for Kitman', 'Leave')
    await buttonByText(wrapper, 'Leave Kitman, which only its members can add you back to').trigger('click')
    await flushPromises()

    expect(writes).toHaveLength(1)

    wrapper.unmount()
  })

  test('a Leave prompt stays open and loading until the leave settles', async () => {
    const { answerHeld, global } = fakeApi([listedTeam({ memberCount: 3 })], [claim], '/leave')

    const wrapper = await mountSuspended(TeamDirectory, {
      props: { workspaceId: 'ws-1' },
      global,
      attachTo: document.body
    })

    const prompt = '[role="group"][aria-label="Leave Kitman; you can join it again"]'

    await chooseFromMenu(wrapper, 'Actions for Kitman', 'Leave')
    await buttonByText(wrapper, 'Leave Kitman; you can join it again').trigger('click')
    await flushPromises()

    expect(wrapper.find(prompt).exists()).toBe(true)

    answerHeld()
    await flushPromises()

    expect(wrapper.find(prompt).exists()).toBe(false)

    wrapper.unmount()
  })

  test('an open Leave prompt waits, and says why, while another membership change is sent', async () => {
    const { writes, answerHeld, global } = fakeApi(
      [listedTeam({ memberCount: 3 }), listedTeam({ id: 'team-2', key: 'OPS', name: 'Ops', isMember: false })],
      [claim],
      '/join'
    )

    const wrapper = await mountSuspended(TeamDirectory, {
      props: { workspaceId: 'ws-1' },
      global,
      attachTo: document.body
    })

    await chooseFromMenu(wrapper, 'Actions for Kitman', 'Leave')
    await wrapper.get('button[aria-label="Join Ops"]').trigger('click')
    await flushPromises()

    const confirm = buttonByText(wrapper, 'Leave Kitman; you can join it again')

    expect(confirm.attributes('disabled')).toBeDefined()
    expect(confirm.attributes('title')).toBe('Wait for the other membership change to finish')

    await confirm.trigger('click')
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/teams/team-2/join'])

    answerHeld()
    await flushPromises()
    wrapper.unmount()
  })

  test("the last member of a private Team can't leave it, and is told why", async () => {
    const { global } = fakeApi([listedTeam({ visibility: 'private', memberCount: 1 })])

    const wrapper = await mountSuspended(TeamDirectory, {
      props: { workspaceId: 'ws-1' },
      global,
      attachTo: document.body
    })

    await flushPromises()
    await wrapper.get('button[aria-label="Actions for Kitman"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()

    const leave = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
      item.textContent?.includes('Leave')
    )

    expect(leave?.getAttribute('aria-disabled')).toBe('true')
    expect(leave?.textContent).toContain('The last member of a private Team cannot leave it.')

    wrapper.unmount()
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

    await chooseFromMenu(wrapper, 'Actions for Software Engineering', 'Remove')

    expect(writes).toEqual([])

    await buttonByText(wrapper, 'Remove Software Engineering from this Workspace, with its 14 Loops').trigger('click')
    await flushPromises()

    expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/kit-installs/%40kitman-sh%2Fsoftware-engineering'])
  })

  test("Delete on a Secret says its value can't be recovered before it deletes it", async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(Secrets, {
      props: { workspaceId: 'ws-1', title: 'Workspace Secrets', canChange: true, canChangeTargets: true },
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

  test("A Deploy Target's Secret names the deploys that get it, and Delete is that target's alone", async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(Secrets, {
      props: { workspaceId: 'ws-1', title: 'Workspace Secrets', canChange: true, canChangeTargets: true },
      global
    })

    await flushPromises()
    expect(wrapper.text()).toContain('Only deploys of acme/platform to npm get it')
    expect(wrapper.text()).not.toContain('No hosts')

    await confirmThrough(
      wrapper,
      writes,
      '[aria-label="Delete NPM_TOKEN for deploys of acme/platform to npm"]',
      'Delete NPM_TOKEN for deploys of acme/platform to npm; its value cannot be recovered'
    )

    expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/secrets/NPM_TOKEN?repoBindingId=binding-1&deployTarget=npm'])
  })

  test("Someone who is no admin gets no Delete on a Deploy Target's Secret", async () => {
    const wrapper = await mountSuspended(Secrets, {
      props: { workspaceId: 'ws-1', title: 'Secrets', canChange: true, canChangeTargets: false },
      global: fakeApi().global
    })

    await flushPromises()

    expect(wrapper.find('[aria-label="Delete GRAFANA_TOKEN"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label^="Delete NPM_TOKEN"]').exists()).toBe(false)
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

  test('Remove on a Task Type lives in its row menu and names where its Tasks move', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(TaskTypes, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for Bug', 'Remove')

    expect(writes).toEqual([])

    await buttonByText(wrapper, 'Remove Bug, moving 3 Tasks to Feature').trigger('click')
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/task-types/type-bug/remove'])

    wrapper.unmount()
  })

  test('the reason to release a held resource has a visible label', async () => {
    const { global } = fakeApi()

    const wrapper = await mountSuspended(Claims, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')

    const label = wrapper.get('label[for]')

    expect(label.text()).toBe('Why let stage go')
    expect(wrapper.get(`#${label.attributes('for')}`).element.tagName).toBe('INPUT')

    wrapper.unmount()
  })

  test('Release on a held resource lives in its row menu and sends only with a reason', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(Claims, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')

    const release = buttonByText(wrapper, 'Release stage; a Run waiting for it, if any, takes it next')

    expect(release.attributes('disabled')).toBeDefined()
    expect(release.attributes('title')).toBe('Say why you let it go first')

    await wrapper.get('input[data-claim-reason="stage"]').setValue('The deploy was rolled back by hand')
    await release.trigger('click')
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/claims/stage/release'])

    wrapper.unmount()
  })

  test('Release opens on Keep, and Enter in its reason releases', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(Claims, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')
    await flushPromises()

    expect(document.activeElement).toBe(buttonByText(wrapper, 'Keep').element)

    const reason = wrapper.get('input[data-claim-reason="stage"]')

    await reason.trigger('keydown', { key: 'Enter' })

    expect(writes).toEqual([])

    await reason.setValue('The deploy was rolled back by hand')
    await reason.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/claims/stage/release'])

    wrapper.unmount()
  })

  test('Enter that confirms an input method candidate does not release', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(Claims, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')

    const reason = wrapper.get('input[data-claim-reason="stage"]')

    await reason.setValue('ロールバック')
    await reason.trigger('keydown', { key: 'Enter', isComposing: true })
    await flushPromises()

    expect(writes).toEqual([])

    wrapper.unmount()
  })

  test('Release opens for a resource named like an object property', async () => {
    const { writes, global } = fakeApi(undefined, [{ ...claim, resource: 'constructor', waiting: [] }])

    const wrapper = await mountSuspended(Claims, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for constructor', 'Release')

    expect(
      buttonByText(wrapper, 'Release constructor; a Run waiting for it, if any, takes it next').attributes('title')
    ).toBe('Say why you let it go first')

    await wrapper.get('input[data-claim-reason="constructor"]').setValue('Held by a crashed Run')
    await buttonByText(wrapper, 'Release constructor; a Run waiting for it, if any, takes it next').trigger('click')
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/claims/constructor/release'])

    wrapper.unmount()
  })
  test('Keep drops the reason, so Release opens again with nothing typed', async () => {
    const { global } = fakeApi()

    const wrapper = await mountSuspended(Claims, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')
    await wrapper.get('input[data-claim-reason="stage"]').setValue('The deploy was rolled back by hand')
    await buttonByText(wrapper, 'Keep').trigger('click')
    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')

    expect(wrapper.get<HTMLInputElement>('input[data-claim-reason="stage"]').element.value).toBe('')

    wrapper.unmount()
  })

  test('a Release opened in one Workspace closes when another Workspace is shown', async () => {
    const { global } = fakeApi()

    const wrapper = await mountSuspended(Claims, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')
    await wrapper.get('input[data-claim-reason="stage"]').setValue('The deploy was rolled back by hand')
    await wrapper.setProps({ workspaceId: 'ws-2' })
    await flushPromises()

    expect(wrapper.find('input[data-claim-reason="stage"]').exists()).toBe(false)

    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')

    expect(wrapper.get<HTMLInputElement>('input[data-claim-reason="stage"]').element.value).toBe('')

    wrapper.unmount()
  })

  test('a slow Release leaves another row’s prompt open and not loading when it settles', async () => {
    const other = { ...claim, resource: 'prod', runId: 'run-3', waiting: [] }
    const { writes, answerHeld, global } = fakeApi(undefined, [claim, other], '/claims/stage/release')

    const wrapper = await mountSuspended(Claims, { props: { workspaceId: 'ws-1' }, global, attachTo: document.body })

    await chooseFromMenu(wrapper, 'Actions for stage', 'Release')
    await wrapper.get('input[data-claim-reason="stage"]').setValue('The deploy was rolled back by hand')
    await buttonByText(wrapper, 'Release stage; a Run waiting for it, if any, takes it next').trigger('click')
    await flushPromises()

    expect(writes).toEqual(['POST /v1/workspaces/ws-1/claims/stage/release'])

    await chooseFromMenu(wrapper, 'Actions for prod', 'Release')

    const prod = () => buttonByText(wrapper, 'Release prod; a Run waiting for it, if any, takes it next')

    expect(prod().attributes('title')).toBe('Wait for the other release to finish')
    expect(prod().find('.animate-spin').exists()).toBe(false)

    answerHeld()
    await flushPromises()

    expect(wrapper.find('input[data-claim-reason="prod"]').exists()).toBe(true)

    wrapper.unmount()
  })

  test('Set waits, with a reason and no spinner, while another Secret is deleted', async () => {
    const { writes, global } = fakeApi(undefined, undefined, '/secrets/GRAFANA_TOKEN')

    const wrapper = await mountSuspended(Secrets, {
      props: { workspaceId: 'ws-1', title: 'Workspace Secrets', canChange: true, canChangeTargets: true },
      global
    })

    await confirmThrough(
      wrapper,
      writes,
      '[aria-label="Delete GRAFANA_TOKEN"]',
      'Delete GRAFANA_TOKEN; its value cannot be recovered'
    )

    const set = buttonByText(wrapper, 'Set')

    expect(set.attributes('disabled')).toBeDefined()
    expect(set.attributes('title')).toBe('Name the Secret first')

    const inputs = wrapper.findAll('input')

    await inputs[0]?.setValue('SENTRY_TOKEN')
    await inputs[1]?.setValue('secret-value')

    expect(set.attributes('title')).toBe('Wait for the other change to finish')
    expect(set.find('.animate-spin').exists()).toBe(false)
    expect(set.classes()).toContain('disabled:bg-muted')
  })

  test('Deploy Bindings says the repositories could not be read rather than that there are none', async () => {
    const { global } = fakeApi()

    const wrapper = await mountSuspended(DeployBindings, {
      props: { workspaceId: 'ws-1', repoBindings: undefined, repoBindingsFailed: true, canChange: true },
      global
    })

    await flushPromises()

    expect(wrapper.text()).toContain('The repositories could not be read')
    expect(wrapper.text()).not.toContain('Bind a repository')
  })

  test('confirming a Marketplace Remove returns focus to its menu once the removal settles', async () => {
    const action = marketplaceAction(softwareEngineering, 'workspace')

    const adding = ref(false)

    const wrapper = await mountSuspended(
      {
        render: () =>
          h(MarketplaceAction, {
            action,
            itemName: 'Software Engineering',
            adding: adding.value,
            onControl: () => (adding.value = true)
          })
      },
      { attachTo: document.body }
    )

    await chooseFromMenu(wrapper, 'Actions for Software Engineering', 'Remove')

    await wrapper
      .findAll('button')
      .find(button => button.text().startsWith('Remove Software Engineering'))
      ?.trigger('click')
    await flushPromises()

    const trigger = wrapper.get('button[aria-label="Actions for Software Engineering"]')

    expect(document.activeElement).not.toBe(trigger.element)

    adding.value = false
    await flushPromises()

    expect(document.activeElement).toBe(trigger.element)

    wrapper.unmount()
  })

  test('a Marketplace Remove opened for one item is closed when another item is shown', async () => {
    const action = marketplaceAction(softwareEngineering, 'workspace')

    const wrapper = await mountSuspended(MarketplaceAction, {
      props: { action, itemName: 'Software Engineering' },
      attachTo: document.body
    })

    await chooseFromMenu(wrapper, 'Actions for Software Engineering', 'Remove')

    expect(wrapper.find('[data-confirm-keep]').exists()).toBe(true)

    await wrapper.setProps({ itemName: 'Docs' })

    expect(wrapper.find('[data-confirm-keep]').exists()).toBe(false)

    wrapper.unmount()
  })
})
