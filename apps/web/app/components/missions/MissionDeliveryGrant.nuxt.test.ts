import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { MissionDeliveryGrant as Grant, Project as Mission } from '@kitman-sh/sdk/effect'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { invalidateKeysAtom, kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { missionsKey, type DeliveryGrantAct } from '~/utils/missions'
import { releasesKey } from '~/utils/releases'
import MissionDeliveryGrant from './MissionDeliveryGrant.vue'

mockNuxtImport('useWorkspacePeople', () => () => ref([{ id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' }]))

const session = vi.hoisted(() => ({ me: { actorType: 'human', userId: 'ada', workspaceRole: 'member' } }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref(session.me),
  isPending: ref(false),
  isError: ref(false)
}))

enableAutoUnmount(afterEach)

const missionPath = '/v1/workspaces/ws-1/missions/mission-1/delivery-grant'

const off: Grant = { active: false }

const deployGrant: Grant = {
  active: true,
  grantId: 'grant-1',
  ceiling: 'deploy',
  deployTargets: ['staging'],
  grantedBy: 'ada',
  grantedAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2099-01-15T12:00:00.000Z'
}

const mergeGrant: Grant = {
  active: true,
  grantId: 'grant-2',
  ceiling: 'merge',
  deployTargets: [],
  grantedBy: 'ada',
  grantedAt: '2026-12-01T10:00:00.000Z'
}

const act = (id: string, recorded: Pick<DeliveryGrantAct, 'act' | 'outcome'> & Partial<DeliveryGrantAct>) => ({
  id,
  grantId: 'grant-1',
  grantedBy: 'ada',
  runId: `run-${id}`,
  stepKey: id,
  actedAt: '2025-11-05T10:00:00.000Z',
  updatedAt: '2025-11-05T10:00:00.000Z',
  ...recorded
})

const changeRequest = {
  id: 'cr-1',
  provider: 'gitlab',
  externalId: '12',
  title: 'Totals',
  url: 'https://gitlab.com/acme/platform/-/merge_requests/12'
}

type Refusal = { readonly status: number; readonly message: string }

type ReleaseCommandAnswer =
  | { readonly status: 'none' }
  | {
      readonly status: 'configured'
      readonly command: string
      readonly directory?: string
      readonly configFile: string
    }
  | { readonly status: 'unread'; readonly reason: string }

type Server = {
  grant: Grant
  acts: readonly DeliveryGrantAct[]
  grantRefusal?: Refusal | undefined
  actsRefusal?: Refusal | undefined
  changeRefusal?: Refusal | undefined
  targetsRefusal?: Refusal | undefined
  releaseCommand?: ReleaseCommandAnswer | undefined
  releaseCommandRefusal?: Refusal | undefined
  releaseCommandRequests: number
  hangs?: boolean
  laterActs?: readonly DeliveryGrantAct[]
  heldChange?: Promise<void>
  heldChangeRequest?: Promise<void>
  changeRequestTitle?: string
}

let server: Server

let registry: AtomRegistry.AtomRegistry

let sent: { method: string; path: string; body: unknown }[]

beforeEach(() => {
  server = { grant: off, acts: [], releaseCommandRequests: 0 }
  sent = []
  session.me = { actorType: 'human', userId: 'ada', workspaceRole: 'member' }
})

const refuse = ({ status, message }: Refusal) => Response.json({ message }, { status })

const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const url = new URL(request.url)

  if (server.hangs === true) return new Promise<Response>(() => {})

  if (request.method !== 'GET') {
    const text = await request.text()

    sent.push({ method: request.method, path: url.pathname, body: text === '' ? undefined : JSON.parse(text) })

    await server.heldChange

    if (server.changeRefusal !== undefined) return refuse(server.changeRefusal)

    server.grant = request.method === 'DELETE' ? off : { ...mergeGrant, ...JSON.parse(text) }

    return Response.json(server.grant)
  }

  if (url.pathname === missionPath)
    return server.grantRefusal === undefined ? Response.json(server.grant) : refuse(server.grantRefusal)

  if (url.pathname === `${missionPath}/acts`) {
    if (server.actsRefusal !== undefined) return refuse(server.actsRefusal)

    if (url.searchParams.get('cursor') === 'older') return Response.json({ items: server.laterActs })

    return Response.json({
      items: server.acts,
      ...(server.laterActs === undefined ? undefined : { nextCursor: 'older' })
    })
  }

  if (url.pathname.endsWith('/repo-bindings/repo-1/deploy-targets'))
    return server.targetsRefusal === undefined
      ? Response.json({
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          order: ['staging', 'production'],
          targets: [
            { target: 'staging', listed: true },
            { target: 'production', listed: true }
          ]
        })
      : refuse(server.targetsRefusal)

  if (url.pathname.endsWith('/repo-bindings/repo-1/release-command')) {
    server.releaseCommandRequests += 1

    return server.releaseCommandRefusal === undefined
      ? Response.json({
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          releaseCommand: server.releaseCommand ?? { status: 'none' }
        })
      : refuse(server.releaseCommandRefusal)
  }

  if (url.pathname === '/v1/change-requests/cr-1') {
    await server.heldChangeRequest

    return Response.json({ ...changeRequest, title: server.changeRequestTitle ?? changeRequest.title })
  }

  return refuse({ status: 404, message: 'Not found' })
}

const mountGrant = async (status: Mission['status'] = 'active') => {
  registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(MissionDeliveryGrant, {
    props: {
      workspaceId: 'ws-1',
      projectId: 'mission-1',
      leadId: 'ada',
      status,
      repositories: [{ repoBindingId: 'repo-1', repository: 'acme/platform' }]
    },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

type Mounted = Awaited<ReturnType<typeof mountGrant>>

const button = (wrapper: Mounted, label: string) => wrapper.findAll('button').find(item => item.text() === label)

const press = async (wrapper: Mounted, label: string) => {
  const found = button(wrapper, label)

  if (found === undefined) throw new Error(`No button ${label}`)

  await found.trigger('click')
  await flushPromises()
}

const labelled = (wrapper: Mounted, role: string, label: string) => {
  const name = wrapper.findAll('label').find(item => item.text() === label)

  if (name === undefined) throw new Error(`No label ${label}`)

  return wrapper.get(`[role="${role}"][id="${name.attributes('for')}"]`)
}

const pick = async (wrapper: Mounted, role: 'radio' | 'checkbox', label: string) => {
  await labelled(wrapper, role, label).trigger('click')
  await flushPromises()
}

const save = async (wrapper: Mounted) => {
  await wrapper.get('form').trigger('submit')
  await flushPromises()
}

const readMissionAgain = async () => {
  registry.set(invalidateKeysAtom, [missionsKey('ws-1')])
  await flushPromises()
}

const heldUntilReleased = () => {
  let release = () => {}

  const held = new Promise<void>(resolve => {
    release = resolve
  })

  return { held, release }
}

const focusedText = () => document.activeElement?.textContent?.trim()

const shownGrant = (wrapper: Mounted) => wrapper.get('[data-delivery-grant]').text()

describe('the Mission delivery grant', () => {
  test('says the PM asks first while there is none', async () => {
    const wrapper = await mountGrant()

    expect(shownGrant(wrapper)).toBe('Off — PM asks before merging, tagging, or deploying')
    expect(button(wrapper, 'End grant')).toBeUndefined()
  })

  test('shows its ceiling, Deploy Targets, grantor and end date', async () => {
    server.grant = deployGrant
    const shown = shownGrant(await mountGrant())

    expect(shown).toContain('Merge, tag, and deploy')
    expect(shown).toContain('staging')
    expect(shown).toContain('Ada Lovelace')
    expect(shown).toContain('Jan 15, 2099')
  })

  test('leaves out Deploy Targets and an end date it does not have', async () => {
    server.grant = mergeGrant
    const shown = shownGrant(await mountGrant())

    expect(shown).toContain('Merge only')
    expect(shown).not.toContain('Deploy Targets')
    expect(shown).not.toContain('Ends')
  })

  test('shows one that has expired since it was read as off', async () => {
    server.grant = { ...mergeGrant, expiresAt: '2020-01-01T00:00:00.000Z' }

    expect(shownGrant(await mountGrant())).toContain('Off')
  })

  test('shows it loading', async () => {
    server.hangs = true
    const wrapper = await mountGrant()

    expect(wrapper.find('[aria-label="Loading the delivery grant"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Loading the recorded acts"]').exists()).toBe(true)
    expect(wrapper.find('[data-delivery-grant]').exists()).toBe(false)
  })

  test('says why it could not be read, offers no controls, and reads it again', async () => {
    server.grantRefusal = { status: 409, message: 'The grant is being moved' }
    const wrapper = await mountGrant()

    expect(wrapper.get('[role="alert"]').text()).toContain('The grant is being moved')
    expect(button(wrapper, 'Give grant')).toBeUndefined()

    server.grantRefusal = undefined
    await press(wrapper, 'Try again')

    expect(shownGrant(wrapper)).toContain('Off')
  })
})

describe('who may change the grant', () => {
  test.each([
    ['the lead', 'ada', 'member'],
    ['a Workspace admin', 'dee', 'admin'],
    ['a Workspace owner', 'dee', 'owner']
  ])('%s sees the controls', async (_, userId, workspaceRole) => {
    session.me = { actorType: 'human', userId, workspaceRole }
    server.grant = deployGrant
    const wrapper = await mountGrant()

    expect(button(wrapper, 'Change grant')).toBeDefined()
    expect(button(wrapper, 'End grant')).toBeDefined()
  })

  test.each([
    ['a member who is not the lead', { actorType: 'human', userId: 'ben', workspaceRole: 'member' }],
    ['an agent of the lead', { actorType: 'agent', userId: 'ada', workspaceRole: 'admin' }]
  ])('%s sees its status only', async (_, me) => {
    session.me = me
    server.grant = deployGrant
    server.acts = [act('1', { act: 'tag', outcome: 'tagged', tag: 'v1.2.0' })]
    const wrapper = await mountGrant()

    expect(shownGrant(wrapper)).toContain('Merge, tag, and deploy')
    expect(wrapper.text()).toContain('v1.2.0')
    expect(wrapper.findAll('button')).toEqual([])
  })
})

describe('giving and changing the grant', () => {
  test.each([
    ['Merge only', 'merge'],
    ['Merge and tag', 'tag']
  ])('gives %s with no Deploy Targets or end date', async (label, ceiling) => {
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await pick(wrapper, 'radio', label)

    expect(wrapper.get('form').text()).not.toContain('Deploy Targets')

    await save(wrapper)

    expect(sent).toEqual([{ method: 'PUT', path: missionPath, body: { ceiling } }])
    expect(wrapper.find('form').exists()).toBe(false)
    expect(shownGrant(wrapper)).toContain(label)
  })

  test('gives a deploy grant for listed and entered Deploy Targets through its end date', async () => {
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await pick(wrapper, 'radio', 'Merge, tag, and deploy')

    expect(wrapper.get('form').text()).toContain('Targets you leave out are never deployed automatically.')
    expect(labelled(wrapper, 'checkbox', 'production').attributes('aria-checked')).toBe('false')

    await pick(wrapper, 'checkbox', 'staging')
    await wrapper.get('input[placeholder="production"]').setValue(' eu/preview ')
    await press(wrapper, 'Add')

    expect(labelled(wrapper, 'checkbox', 'eu/preview').attributes('aria-checked')).toBe('true')

    await wrapper.get('input[type="date"]').setValue('2099-01-15')
    await save(wrapper)

    expect(sent).toEqual([
      {
        method: 'PUT',
        path: missionPath,
        body: {
          ceiling: 'deploy',
          deployTargets: ['staging', 'eu/preview'],
          expiresAt: new Date(2099, 0, 15, 23, 59, 59, 999).toISOString()
        }
      }
    ])
    expect(shownGrant(wrapper)).toContain('eu/preview')
  })

  test('includes a Deploy Target typed but not yet added', async () => {
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await pick(wrapper, 'radio', 'Merge, tag, and deploy')
    await wrapper.get('input[placeholder="production"]').setValue('production')
    await save(wrapper)

    expect(sent.map(({ body }) => body)).toEqual([{ ceiling: 'deploy', deployTargets: ['production'] }])
  })

  test('starts a change from the current grant and keeps the exact end it has', async () => {
    server.grant = deployGrant
    const wrapper = await mountGrant()

    await press(wrapper, 'Change grant')

    expect(labelled(wrapper, 'checkbox', 'staging').attributes('aria-checked')).toBe('true')

    await pick(wrapper, 'checkbox', 'production')
    await save(wrapper)

    expect(sent.map(({ body }) => body)).toEqual([
      { ceiling: 'deploy', deployTargets: ['staging', 'production'], expiresAt: '2099-01-15T12:00:00.000Z' }
    ])
  })

  test.each([
    ['is revoked', off],
    ['is replaced', { ...mergeGrant, expiresAt: '2098-06-01T12:00:00.000Z' }]
  ])('saves the terms the form shows when the grant %s while it is open', async (_, meanwhile) => {
    server.grant = deployGrant
    const wrapper = await mountGrant()

    await press(wrapper, 'Change grant')
    server.grant = meanwhile
    await readMissionAgain()

    expect(shownGrant(wrapper)).not.toContain('staging')

    await save(wrapper)

    expect(sent.map(({ body }) => body)).toEqual([
      { ceiling: 'deploy', deployTargets: ['staging'], expiresAt: '2099-01-15T12:00:00.000Z' }
    ])
  })

  describe('when the end passes while the form is open', () => {
    const openUntil = async (later: Date) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2099, 0, 15, 8) })
      server.grant = { ...mergeGrant, expiresAt: new Date(2099, 0, 15, 9).toISOString() }
      const wrapper = await mountGrant()

      await press(wrapper, 'Change grant')
      vi.setSystemTime(later)
      await save(wrapper)

      return wrapper
    }

    afterEach(() => vi.useRealTimers())

    test('lasts through the shown day while that is today', async () => {
      await openUntil(new Date(2099, 0, 15, 10))

      expect(sent.map(({ body }) => body)).toEqual([
        { ceiling: 'merge', expiresAt: new Date(2099, 0, 15, 23, 59, 59, 999).toISOString() }
      ])
    })

    test('asks for a later date once the shown day is over', async () => {
      const wrapper = await openUntil(new Date(2099, 0, 16, 10))

      expect(wrapper.get('form').text()).toContain('Choose today or a later date.')
      expect(sent).toEqual([])
    })
  })

  test('takes the end date off', async () => {
    server.grant = deployGrant
    const wrapper = await mountGrant()

    await press(wrapper, 'Change grant')
    await wrapper.get('input[type="date"]').setValue('')
    await save(wrapper)

    expect(sent.map(({ body }) => body)).toEqual([{ ceiling: 'deploy', deployTargets: ['staging'] }])
  })

  test("says it bounds Kitman's own steps and not a CI that deploys by itself", async () => {
    const wrapper = await mountGrant()

    expect(wrapper.find('[data-ci-deploy-warning]').exists()).toBe(false)

    await press(wrapper, 'Give grant')

    expect(wrapper.get('[data-ci-deploy-warning]').text()).toBe(
      "This grant bounds Kitman's own merge, tag, and deploy steps. If your repository's CI deploys automatically on a merge or tag push, protect production on your forge (for example with a manual job or protected environment)."
    )
  })

  test('discloses configured commands.release before activating a tag or deploy grant, and skips merge-only grants', async () => {
    server.releaseCommand = {
      status: 'configured',
      command: 'bun run release',
      directory: 'packages/cli',
      configFile: 'kitman.config.ts'
    }
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')

    expect(server.releaseCommandRequests).toBe(0)
    expect(wrapper.find('[data-release-command-disclosure]').exists()).toBe(false)

    await pick(wrapper, 'radio', 'Merge and tag')

    expect(server.releaseCommandRequests).toBe(1)
    expect(wrapper.get('[data-release-command-disclosure]').text()).toContain('acme/platform')
    expect(wrapper.get('[data-release-command-disclosure]').text()).toContain('bun run release')
    expect(wrapper.get('[data-release-command-disclosure]').text()).toContain('packages/cli')
    expect(wrapper.get('[data-release-command-disclosure]').text()).toContain('kitman.config.ts')
    expect(wrapper.get('[data-release-command-disclosure]').text()).toContain('tag grant')

    await pick(wrapper, 'radio', 'Merge, tag, and deploy')

    expect(wrapper.get('[data-release-command-disclosure]').text()).toContain('deploy grant')
  })

  test('stays quiet when commands.release is unconfigured', async () => {
    server.releaseCommand = { status: 'none' }
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await pick(wrapper, 'radio', 'Merge and tag')

    expect(wrapper.find('[data-release-command-disclosure]').exists()).toBe(false)
    expect(wrapper.find('[data-release-command-unread]').exists()).toBe(false)
  })

  test('shows a non-blocking notice when commands.release is unread', async () => {
    server.releaseCommand = { status: 'unread', reason: 'the forge is away' }
    const unread = await mountGrant()

    await press(unread, 'Give grant')
    await pick(unread, 'radio', 'Merge and tag')

    expect(unread.get('[data-release-command-unread]').text()).toContain('acme/platform')
    expect(unread.get('[data-release-command-unread]').text()).toContain('the forge is away')
    await save(unread)
    expect(sent).toEqual([{ method: 'PUT', path: missionPath, body: { ceiling: 'tag' } }])
  })

  test('shows a non-blocking notice when reading commands.release fails', async () => {
    server.releaseCommandRefusal = { status: 500, message: 'boom' }
    const failed = await mountGrant()

    await press(failed, 'Give grant')
    await pick(failed, 'radio', 'Merge and tag')

    expect(failed.get('[data-release-command-unread]').text()).toContain('acme/platform')
  })

  test('refuses a deploy grant with no Deploy Targets before asking the server', async () => {
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await pick(wrapper, 'radio', 'Merge, tag, and deploy')
    await save(wrapper)

    expect(wrapper.get('form [role="alert"]').text()).toBe('Choose or enter at least one Deploy Target.')
    expect(sent).toEqual([])
  })

  test('refuses a name no Deploy Target can have, and an end date in the past', async () => {
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await wrapper.get('input[type="date"]').setValue('2020-01-01')
    await save(wrapper)

    expect(wrapper.get('form').text()).toContain('Choose today or a later date.')

    await wrapper.get('input[type="date"]').setValue('')
    await pick(wrapper, 'radio', 'Merge, tag, and deploy')
    await pick(wrapper, 'checkbox', 'staging')
    await wrapper.get('input[placeholder="production"]').setValue('not a target')
    await save(wrapper)

    expect(wrapper.get('form').text()).toContain('Use letters, digits, dots')
    expect(sent).toEqual([])
  })

  test('still takes a typed name when the Deploy Targets of a repository cannot be read', async () => {
    server.targetsRefusal = { status: 403, message: 'No' }
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await pick(wrapper, 'radio', 'Merge, tag, and deploy')

    expect(wrapper.get('form').text()).toContain('The Deploy Targets of acme/platform could not be read.')
    expect(wrapper.find('input[placeholder="production"]').exists()).toBe(true)
  })

  test("shows the server's refusal and keeps the form open", async () => {
    server.changeRefusal = { status: 409, message: 'A completed or canceled Mission takes no delivery grant' }
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await save(wrapper)

    expect(wrapper.get('form [role="alert"]').text()).toContain(
      'A completed or canceled Mission takes no delivery grant'
    )
    expect(shownGrant(wrapper)).toContain('Off')
  })

  test('changes nothing on Cancel', async () => {
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await press(wrapper, 'Cancel')

    expect(wrapper.find('form').exists()).toBe(false)
    expect(sent).toEqual([])
    expect(focusedText()).toBe('Give grant')
  })

  test('stays open while it saves, so a refusal is seen', async () => {
    const { held, release } = heldUntilReleased()

    server.heldChange = held
    server.changeRefusal = { status: 409, message: 'The Mission is being moved' }
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await save(wrapper)

    expect(button(wrapper, 'Cancel')?.attributes()).toMatchObject({
      disabled: '',
      title: 'Wait until the grant is saved'
    })

    await wrapper.get('form').trigger('keydown', { key: 'Escape' })
    release()
    await flushPromises()

    expect(wrapper.get('form [role="alert"]').text()).toContain('The Mission is being moved')

    await wrapper.get('form').trigger('keydown', { key: 'Escape' })

    expect(wrapper.find('form').exists()).toBe(false)
  })

  test.each(['completed', 'canceled'] as const)('cannot be given to a %s Mission, and says why', async status => {
    const wrapper = await mountGrant(status)

    expect(button(wrapper, 'Give grant')?.attributes()).toMatchObject({
      disabled: '',
      title: `A ${status} Mission takes no delivery grant`
    })
  })

  test('closes the form when the Mission ends, and leaves it closed when the Mission resumes', async () => {
    const wrapper = await mountGrant()

    await press(wrapper, 'Give grant')
    await wrapper.setProps({ status: 'completed' })

    expect(wrapper.find('form').exists()).toBe(false)

    await wrapper.setProps({ status: 'active' })

    expect(wrapper.find('form').exists()).toBe(false)
    expect(button(wrapper, 'Give grant')?.attributes('disabled')).toBeUndefined()
  })
})

describe('ending the grant', () => {
  const confirmLabel = "End the grant, so this Mission's PM asks first"

  test('ends it only once confirmed', async () => {
    server.grant = deployGrant
    const wrapper = await mountGrant()

    await press(wrapper, 'End grant')

    expect(sent).toEqual([])

    await press(wrapper, confirmLabel)

    expect(sent).toEqual([{ method: 'DELETE', path: missionPath, body: undefined }])
    expect(shownGrant(wrapper)).toContain('Off')
    expect(focusedText()).toBe('Give grant')
  })

  test('keeps it when not confirmed', async () => {
    server.grant = deployGrant
    const wrapper = await mountGrant()

    await press(wrapper, 'End grant')
    await press(wrapper, 'Keep')

    expect(sent).toEqual([])
    expect(shownGrant(wrapper)).toContain('staging')
  })

  test("shows the server's refusal and the grant still active", async () => {
    server.grant = deployGrant
    server.changeRefusal = { status: 403, message: 'Only the lead or an admin ends it' }
    const wrapper = await mountGrant()

    await press(wrapper, 'End grant')
    await press(wrapper, confirmLabel)

    expect(wrapper.get('[role="alert"]').text()).toContain('Only the lead or an admin ends it')
    expect(shownGrant(wrapper)).toContain('staging')
  })
})

describe('the recorded acts', () => {
  const row = (wrapper: Mounted, id: string) => wrapper.get(`[data-act="${id}"]`)

  test('says there are none yet', async () => {
    expect((await mountGrant()).text()).toContain('Nothing merged, tagged, or deployed under a grant yet.')
  })

  test('says why they could not be read, and reads them again', async () => {
    server.actsRefusal = { status: 409, message: 'The acts are being moved' }
    const wrapper = await mountGrant()

    expect(wrapper.get('[role="alert"]').text()).toContain('The acts are being moved')

    server.actsRefusal = undefined
    await press(wrapper, 'Try again')

    expect(wrapper.text()).toContain('Nothing merged, tagged, or deployed under a grant yet.')
  })

  test('shows each merge, tag and deploy in the order given, with its subject, outcome, time, Run and grantor', async () => {
    server.acts = [
      act('3', { act: 'deploy', outcome: 'deployed', tag: 'v1.2.0', deployTarget: 'staging' }),
      act('2', { act: 'tag', outcome: 'tagged', tag: 'v1.2.0' }),
      act('1', { act: 'merge', outcome: 'merged', changeRequestId: 'cr-1' })
    ]
    const wrapper = await mountGrant()

    expect(wrapper.findAll('[data-act]').map(item => item.attributes('data-act'))).toEqual(['3', '2', '1'])
    expect(row(wrapper, '3').get('[data-act-subject]').text()).toBe('v1.2.0 to staging')
    expect(row(wrapper, '3').text()).toContain('Deployed')
    expect(row(wrapper, '2').get('[data-act-subject]').text()).toBe('v1.2.0')
    expect(row(wrapper, '2').text()).toContain('Tagged')

    const merge = row(wrapper, '1')

    expect(merge.get('[data-act-subject] a').text()).toBe('!12 Totals')
    expect(merge.get('[data-act-subject] a').attributes()).toMatchObject({ href: changeRequest.url, target: '_blank' })
    expect(merge.text()).toContain('Merged')
    expect(merge.text()).toContain('Allowed by Ada Lovelace')
    expect(merge.get('time').attributes('datetime')).toBe('2025-11-05T10:00:00.000Z')
    expect(merge.get('a[href="/runs/run-1"]').text()).toBe('Run')
  })

  test.each([
    ['started', 'Started'],
    ['enqueued', 'Enqueued'],
    ['evicted', 'Evicted'],
    ['published', 'Published'],
    ['rolled_back', 'Rolled back'],
    ['failed', 'Failed'],
    ['rollback_failed', 'Rollback failed'],
    ['export_failed', 'Export failed'],
    ['timed_out', 'Timed out']
  ] as const)('names the outcome %s', async (outcome, label) => {
    server.acts = [act('1', { act: 'deploy', outcome, deployTarget: 'staging' })]

    expect(row(await mountGrant(), '1').text()).toContain(label)
  })

  test('shows an act refused with no grant and no Run, and names a ChangeRequest it cannot read by its id', async () => {
    const {
      grantId: _,
      grantedBy: __,
      runId: ___,
      ...refused
    } = act('1', {
      act: 'merge',
      outcome: 'refused',
      changeRequestId: 'cr-hidden',
      detail: 'The Mission has no delivery grant'
    })

    server.acts = [refused]
    const shown = row(await mountGrant(), '1')

    expect(shown.text()).toContain('Refused')
    expect(shown.text()).toContain('No active grant')
    expect(shown.text()).toContain('ChangeRequest cr-hidden')
    expect(shown.text()).toContain('The Mission has no delivery grant')
    expect(shown.find('a').exists()).toBe(false)
  })

  test('says a merge recorded no ChangeRequest', async () => {
    server.acts = [act('1', { act: 'merge', outcome: 'merged' })]

    expect(
      row(await mountGrant(), '1')
        .get('[data-act-subject]')
        .text()
    ).toBe('ChangeRequest not recorded')
  })

  test('shows no id while a ChangeRequest is being read', async () => {
    const { held, release } = heldUntilReleased()

    server.heldChangeRequest = held
    server.acts = [act('1', { act: 'merge', outcome: 'merged', changeRequestId: 'cr-1' })]
    const wrapper = await mountGrant()

    expect(row(wrapper, '1').get('[data-act-subject]').text()).toBe('Reading the ChangeRequest…')

    release()
    await flushPromises()

    expect(row(wrapper, '1').get('[data-act-subject]').text()).toBe('!12 Totals')
  })

  test("reads a ChangeRequest's title again when the Workspace's Releases change", async () => {
    server.acts = [act('1', { act: 'merge', outcome: 'merged', changeRequestId: 'cr-1' })]
    const wrapper = await mountGrant()

    server.changeRequestTitle = 'Totals per day'
    registry.set(invalidateKeysAtom, [releasesKey('ws-1')])
    await flushPromises()

    expect(row(wrapper, '1').get('[data-act-subject]').text()).toBe('!12 Totals per day')
  })

  test('loads older acts after the first page', async () => {
    server.acts = [act('2', { act: 'tag', outcome: 'tagged', tag: 'v2.0.0' })]
    server.laterActs = [act('1', { act: 'tag', outcome: 'tagged', tag: 'v1.0.0' })]
    const wrapper = await mountGrant()

    await press(wrapper, 'Load more')

    expect(wrapper.findAll('[data-act-subject]').map(item => item.text())).toEqual(['v2.0.0', 'v1.0.0'])
    expect(button(wrapper, 'Load more')).toBeUndefined()
  })
})
