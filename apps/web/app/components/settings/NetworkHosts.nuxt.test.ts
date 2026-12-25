import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { NetworkHostSummary } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import NetworkHosts from './NetworkHosts.vue'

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

const host = (name: string, over: Partial<NetworkHostSummary> = {}): NetworkHostSummary => ({
  host: name,
  effect: 'allow',
  addedByActorType: 'human',
  addedByActorId: 'user-ada',
  addedAt: '2026-11-08T09:00:00.000Z',
  ...over
})

const workspaceHost = host('github.com')

const teamHost = host('api.figma.com', {
  teamId: 'team-1',
  addedByActorId: 'user-lin',
  addedAt: '2026-12-01T09:00:00.000Z'
})

const repository = (id: string, name: string, teamId?: string) => ({
  id,
  ...(teamId === undefined ? undefined : { teamId }),
  provider: 'github',
  host: 'github.com',
  owner: 'acme',
  name,
  defaultTargetBranch: 'main',
  status: 'active'
})

type Mounted = {
  readonly items?: readonly NetworkHostSummary[]
  readonly repositories?: readonly (ReturnType<typeof repository> & { readonly sources: readonly string[] })[]
  readonly teamId?: string
  readonly workspaceAdmin?: boolean
  /** How the API answers a change; it takes every one when left out. */
  readonly answerChange?: () => Response | Promise<Response>
}

let mounted: VueWrapper | undefined

const mountHosts = async ({ items = [], repositories = [], teamId, workspaceAdmin = true, answerChange }: Mounted) => {
  const changes: { readonly request: string; readonly body?: unknown }[] = []

  const answers = new Map<string, () => Response>([
    ['/network-hosts', () => Response.json({ items })],
    ['/teams', () => Response.json({ items: teams })],
    ['/teams/team-1', () => Response.json({ ...teams[0], ...people })],
    ['/repo-bindings', () => Response.json({ items: repositories })],
    ...repositories.map(
      ({ id, sources }) =>
        [
          `/repo-bindings/${id}/readiness`,
          () => Response.json({ checks: sources.length === 0 ? 'none' : 'resolved', sources })
        ] as const
    )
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

  const wrapper = await mountSuspended(NetworkHosts, {
    props: { workspaceId: 'ws-1', workspaceAdmin, ...(teamId === undefined ? undefined : { teamId }) },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  mounted = wrapper
  await flushPromises()

  return { wrapper, changes }
}

/** What a narrow table shows under the host in place of its level, person and date columns. */
const foldedOnly = String.raw`.\@xl\:hidden`

const rows = (wrapper: VueWrapper) =>
  wrapper.findAll('tbody tr').map(row =>
    row.findAll('th, td').map(cell =>
      cell
        .findAll(foldedOnly)
        .reduce((text, folded) => text.replace(folded.text(), ''), cell.text())
        .trim()
        .replace(/\s+/gu, ' ')
    )
  )

const removeGithub = 'Remove the allowance of github.com of the Workspace'

const stopAllowingGithub = 'Stop allowing github.com for the Workspace'

const forbidden = () => Response.json({ error: { code: 'forbidden', message: 'Not yours to change' } }, { status: 403 })

/** A change the API answers only once the test says how. */
const heldChange = () => {
  const { promise, resolve } = Promise.withResolvers<Response>()

  return {
    answerChange: () => promise,
    answer: async (response: Response) => {
      resolve(response)
      await flushPromises()
    }
  }
}

const buttons = () => [...document.querySelectorAll('button')].map(button => button.textContent?.trim() ?? '')

const press = async (label: string) => {
  const button = [...document.querySelectorAll('button')].find(
    found => found.getAttribute('aria-label') === label || found.textContent?.trim() === label
  )

  if (button === undefined) throw new Error(`no button ${label} among ${buttons().join(', ')}`)

  button.click()
  await flushPromises()
}

const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? ''

const typeHost = async (name: string) => {
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')

  if (input === null) throw new Error('no Host input')

  input.value = name
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
}

const submitButton = () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]')

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

describe('Settings › Network hosts', () => {
  test("shows the level, person and date of the Workspace's and a Team's hosts", async () => {
    const { wrapper } = await mountHosts({ items: [workspaceHost, teamHost] })

    expect(rows(wrapper).map(cells => cells.slice(0, 4))).toEqual([
      ['api.figma.com', 'Allowed', 'Design', 'Lin'],
      ['github.com', 'Allowed', 'Workspace', 'Ada']
    ])
    expect(wrapper.findAll('tbody td:nth-of-type(4) time').map(time => time.attributes('datetime'))).toEqual([
      '2026-12-01T09:00:00.000Z',
      '2026-11-08T09:00:00.000Z'
    ])
    expect(
      wrapper
        .findAll(foldedOnly)
        .map(folded => [folded.text().split(', ').slice(0, 2), folded.get('time').attributes('datetime')])
    ).toEqual([
      [['Design', 'Lin'], '2026-12-01T09:00:00.000Z'],
      [['Workspace', 'Ada'], '2026-11-08T09:00:00.000Z']
    ])
  })

  test("the settings page without a Team, which passes an empty one, is the Workspace's", async () => {
    const { wrapper, changes } = await mountHosts({ items: [workspaceHost, teamHost], teamId: '' })

    expect(rows(wrapper)).toHaveLength(2)
    expect(buttons().filter(label => label === 'Remove')).toHaveLength(2)

    await press('Allow a host')
    await typeHost('ci.example.com')
    await press('Allow ci.example.com')

    expect(changes.map(change => change.body)).toEqual([encodeJsonStringSync({ level: 'workspace', effect: 'allow' })])
  })

  test("a Team's page shows its own hosts and the Workspace's, and removes only its own", async () => {
    const { wrapper } = await mountHosts({
      items: [workspaceHost, teamHost, host('ci.example.com', { teamId: 'team-2' })],
      teamId: 'team-1'
    })

    expect(rows(wrapper).map(([name, , level]) => [name, level])).toEqual([
      ['api.figma.com', 'Design'],
      ['github.com', 'Workspace']
    ])
    expect(buttons().filter(label => label === 'Remove')).toHaveLength(1)
  })

  test("a member finds no change buttons on the Workspace's hosts, and keeps those of a Team they are in", async () => {
    const { wrapper } = await mountHosts({
      items: [workspaceHost, host('evil.example', { effect: 'block' }), host('ci.example.com', { teamId: 'team-2' })],
      workspaceAdmin: false
    })

    expect(rows(wrapper)).toHaveLength(3)
    expect(buttons()).toEqual([])

    wrapper.unmount()

    await mountHosts({ items: [workspaceHost, teamHost], teamId: 'team-1', workspaceAdmin: false })

    expect(buttons()).toEqual(['Allow a host', 'Block a host', 'Remove'])
  })

  test('names the Teams that allow a host before it is blocked for the Workspace', async () => {
    const { changes } = await mountHosts({
      items: [host('*.example.com', { teamId: 'team-2' }), host('evil.example.com:8443', { teamId: 'team-1' })]
    })

    await press('Block a host')

    expect(dialog()).toContain('Nothing below the Workspace can open it')

    await typeHost('Evil.example.com')

    expect(dialog()).toContain('Allowed now by Design and Platform')
    expect(changes).toEqual([])

    await press('Block Evil.example.com')

    expect(changes).toEqual([
      {
        request: 'PUT /network-hosts/Evil.example.com',
        body: encodeJsonStringSync({ level: 'workspace', effect: 'block' })
      }
    ])
    expect(document.querySelector('[role="dialog"][data-state="open"]')).toBeNull()
  })

  test('allows a host for the Team whose page it is, and refuses what is not one', async () => {
    const { changes } = await mountHosts({ teamId: 'team-1' })

    await press('Allow a host')
    await typeHost('https://github.com')

    expect(submitButton()?.disabled).toBe(true)

    await typeHost(' github.com ')
    await press('Allow github.com')

    expect(changes).toEqual([
      { request: 'PUT /network-hosts/github.com', body: encodeJsonStringSync({ teamId: 'team-1', effect: 'allow' }) }
    ])
  })

  test('keeps the dialog open with the reason when the API refuses a host', async () => {
    await mountHosts({
      answerChange: forbidden
    })

    await press('Block a host')
    await typeHost('evil.example')
    await press('Block evil.example')

    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('Not blocked')
  })

  test('shows a host that is allowed and blocked as blocked, with the level that blocks it', async () => {
    const items = [
      host('*.example.com', { effect: 'block' }),
      host('a.example.com', { teamId: 'team-1' }),
      host('github.com'),
      host('github.com', { effect: 'block', teamId: 'team-1' })
    ]

    const { wrapper } = await mountHosts({ items, teamId: 'team-1' })

    expect(rows(wrapper).map(cells => cells.slice(0, 3))).toEqual([
      ['*.example.com', 'Blocked', 'Workspace'],
      ['a.example.com', 'Blocked Allowed here, but the Workspace blocks it', 'Design'],
      ['github.com', 'Blocked Allowed here, but Design blocks it', 'Workspace'],
      ['github.com', 'Blocked', 'Design']
    ])

    wrapper.unmount()

    const workspace = await mountHosts({ items })

    // Only Design blocks it, so every other Team still reaches it.
    expect(rows(workspace.wrapper).map(cells => cells.slice(0, 3))).toContainEqual([
      'github.com',
      'Allowed',
      'Workspace'
    ])
  })

  test('removing a block says when it applies, and removes only that block', async () => {
    const { wrapper, changes } = await mountHosts({
      items: [host('github.com'), host('github.com', { effect: 'block' })]
    })

    await press('Remove the block on github.com of the Workspace')

    expect(wrapper.text()).toContain('Applies from the next connection')
    expect(changes).toEqual([])

    await press('Stop blocking github.com for the Workspace')

    expect(changes).toEqual([{ request: 'DELETE /network-hosts/github.com?level=workspace&effect=block' }])
  })

  test("shows each repository's hosts as a link to its kitman.config.ts, with no Remove", async () => {
    const repositories = [
      { ...repository('repo-1', 'web', 'team-1'), sources: ['apps/web/kitman.config.ts'] },
      { ...repository('repo-2', 'infra'), sources: ['kitman.config.ts'] },
      { ...repository('repo-3', 'ci', 'team-2'), sources: ['kitman.config.ts'] },
      { ...repository('repo-4', 'notes'), sources: ['package.json'] }
    ]

    const { wrapper } = await mountHosts({ repositories })

    expect(rows(wrapper).map(([name, access, level]) => [name, access, level])).toEqual([
      ['Hosts in kitman.config.ts', 'Allowed Unless a level blocks them', 'acme/ci'],
      ['Hosts in kitman.config.ts', 'Allowed Unless a level blocks them', 'acme/infra'],
      ['Hosts in kitman.config.ts', 'Allowed Unless a level blocks them', 'acme/web']
    ])
    expect(wrapper.findAll('tbody a').map(link => link.attributes('href'))).toContain(
      'https://github.com/acme/web/blob/main/apps/web/kitman.config.ts'
    )
    expect(buttons()).not.toContain('Remove')

    wrapper.unmount()

    const team = await mountHosts({ repositories, teamId: 'team-1' })

    expect(rows(team.wrapper).map(([, , level]) => level)).toEqual(['acme/infra', 'acme/web'])
  })

  test('keeping a host closes the question and returns focus to its Remove', async () => {
    const { changes } = await mountHosts({ items: [host('github.com')] })

    await press('Remove the allowance of github.com of the Workspace')
    await press('Keep')

    expect(changes).toEqual([])
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Remove the allowance of github.com of the Workspace'
    )
  })

  test.each([
    ["a Team's page", { teamId: 'team-1' }],
    ['a Workspace they do not administer', { workspaceId: 'ws-2', workspaceAdmin: false }]
  ])('switching to %s closes an open question on a host it may not remove', async (_, scope) => {
    const { wrapper } = await mountHosts({ items: [workspaceHost] })

    await press(removeGithub)
    expect(buttons()).toContain(stopAllowingGithub)

    await wrapper.setProps(scope)
    await flushPromises()

    expect(rows(wrapper).map(([name]) => name)).toEqual(['github.com'])
    expect(buttons()).not.toContain(stopAllowingGithub)

    await wrapper.setProps({ teamId: undefined, workspaceId: 'ws-1', workspaceAdmin: true })
    await flushPromises()

    expect(buttons()).not.toContain(stopAllowingGithub)
  })

  test('losing the right to change a level closes an open question on its host', async () => {
    const { wrapper } = await mountHosts({ items: [workspaceHost] })

    await press(removeGithub)
    await wrapper.setProps({ workspaceAdmin: false })

    expect(buttons()).toEqual([])
  })

  test('a failed removal is told on the page it was made on, and not on another', async () => {
    const { wrapper } = await mountHosts({ items: [workspaceHost], answerChange: forbidden })

    await press(removeGithub)
    await press(stopAllowingGithub)

    expect(wrapper.text()).toContain('Not removed')

    await wrapper.setProps({ teamId: 'team-1' })

    expect(wrapper.text()).not.toContain('Not removed')
  })

  test('a removal that fails after the page switched is not told on the new one', async () => {
    const { answerChange, answer } = heldChange()
    const { wrapper } = await mountHosts({ items: [workspaceHost], answerChange })

    await press(removeGithub)
    await press(stopAllowingGithub)
    await wrapper.setProps({ teamId: 'team-1' })
    await answer(forbidden())

    expect(wrapper.text()).not.toContain('Not removed')
  })

  test('no other host is added while one is being removed', async () => {
    const { answerChange, answer } = heldChange()

    await mountHosts({ items: [workspaceHost], answerChange })
    await press(removeGithub)
    await press(stopAllowingGithub)

    const adders = () =>
      [...document.querySelectorAll('button')].flatMap(button =>
        /^(?:Allow|Block) a host$/u.test(button.textContent?.trim() ?? '') ? [[button.disabled, button.title]] : []
      )

    expect(adders()).toEqual([
      [true, 'Wait for the other change to finish'],
      [true, 'Wait for the other change to finish']
    ])

    await answer(Response.json({}))

    expect(adders()).toEqual([
      [false, ''],
      [false, '']
    ])
  })

  test('a failed removal returns focus to its Remove, unless focus moved on', async () => {
    const first = heldChange()

    const { wrapper } = await mountHosts({ items: [workspaceHost], answerChange: first.answerChange })

    await press(removeGithub)
    await press(stopAllowingGithub)
    await first.answer(forbidden())

    expect(document.activeElement?.getAttribute('aria-label')).toBe(removeGithub)

    wrapper.unmount()

    const second = heldChange()

    await mountHosts({ items: [workspaceHost], answerChange: second.answerChange })
    await press(removeGithub)
    await press(stopAllowingGithub)

    const elsewhere = document.createElement('button')

    document.body.append(elsewhere)
    elsewhere.focus()
    await second.answer(forbidden())

    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })

  test('says when no host is allowed or blocked', async () => {
    const { wrapper } = await mountHosts({})

    expect(wrapper.find('table').exists()).toBe(false)
    expect(wrapper.get('.kitman-settings-empty').text()).toContain('No hosts yet')
  })
})
