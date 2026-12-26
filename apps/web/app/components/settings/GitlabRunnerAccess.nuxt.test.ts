import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { ForgeConnection, RepoBinding, RepoTokenSummary, RunnerAccess } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import GitlabRunnerAccess from './GitlabRunnerAccess.vue'

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()

const connection = (over: Partial<ForgeConnection> = {}): ForgeConnection => ({
  id: 'fc-1',
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.example.com',
  authKind: 'access_token',
  status: 'connected',
  eventIngress: 'webhooks',
  capabilities: ['repository_read'],
  credentialConfigured: true,
  webhookActive: true,
  makesRunnerTokens: false,
  tls: {},
  supportEvidence: [],
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z',
  ...over
})

const repository = (name: string, runnerAccess?: RunnerAccess): RepoBinding => ({
  id: `repo-${name}`,
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.example.com',
  owner: 'acme/tools',
  name,
  defaultTargetBranch: 'main',
  credentialRefs: [],
  status: 'active',
  ...(runnerAccess === undefined ? undefined : { runnerAccess }),
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z'
})

const token = (purpose: RepoTokenSummary['purpose'], endsAt?: string): RepoTokenSummary => ({
  purpose,
  enteredByUserId: 'user-ada',
  enteredAt: '2026-12-01T09:00:00.000Z',
  ...(endsAt === undefined ? undefined : { endsAt })
})

type Mounted = {
  readonly bindings: readonly RepoBinding[] | undefined
  readonly bindingsFailed?: boolean
  readonly tokens?: Readonly<Record<string, readonly RepoTokenSummary[]>>
  readonly over?: Partial<ForgeConnection>
  /** The API lists a repository's tokens only to whoever may change them. */
  readonly mayChange?: boolean
  /** How the API answers a change; it takes every one when left out. */
  readonly answerChange?: () => Response | Promise<Response>
}

let mounted: VueWrapper | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.innerHTML = ''
})

const mountAccess = async ({
  bindings,
  bindingsFailed = false,
  tokens = {},
  over,
  mayChange = true,
  answerChange
}: Mounted) => {
  const changes: { readonly request: string; readonly body?: unknown }[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'
    const path = url.pathname.replace('/v1/workspaces/ws-1', '')

    if (method !== 'GET') {
      changes.push({
        request: `${method} ${path}`,
        ...(init?.body === undefined ? undefined : { body: init.body })
      })

      return Promise.resolve(
        answerChange?.() ?? Response.json(method === 'PUT' ? token('fetch') : { removed: 'fetch' })
      )
    }

    if (path === '/teams')
      return Promise.resolve(Response.json({ items: [{ id: 'team-1', name: 'Core', key: 'COR' }] }))

    if (path === '/teams/team-1')
      return Promise.resolve(
        Response.json({ id: 'team-1', members: [{ id: 'user-ada', name: 'Ada' }], nonMembers: [] })
      )

    const id = /^\/repo-bindings\/([^/]+)\/tokens$/u.exec(path)?.[1]

    if (id !== undefined && !mayChange)
      return Promise.resolve(Response.json({ error: 'forbidden', message: 'Not a member' }, { status: 403 }))

    return Promise.resolve(Response.json({ items: id === undefined ? [] : (tokens[id] ?? []) }))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(GitlabRunnerAccess, {
    props: { workspaceId: 'ws-1', connection: connection(over), bindings, bindingsFailed },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  mounted = wrapper
  await vi.waitFor(() => expect(wrapper.find('ul').exists()).toBe(bindings !== undefined))
  await flushPromises()

  return { wrapper, changes }
}

const words = (text: string | null | undefined) => (text ?? '').replace(/\s+/gu, ' ').trim()

const rowsOf = (wrapper: VueWrapper) =>
  wrapper.findAll('ul[aria-label="Runner access at gitlab.example.com"] > li').map(row => words(row.text()))

const waysOf = (wrapper: VueWrapper) =>
  wrapper.findAll('ul[aria-label="Runner access at gitlab.example.com"] > li').map(row => {
    const read = document.createElement('div')
    read.innerHTML = row.html()

    for (const button of read.querySelectorAll('button')) button.remove()

    return words(read.textContent)
  })

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')

const field = () => {
  const input = dialog()?.querySelector<HTMLInputElement>('input[type="password"]')

  if (!input) throw new Error('no token field')

  return input
}

const openDialog = async (wrapper: VueWrapper, label: string) => {
  await wrapper.get(`button[aria-label="${label}"]`).trigger('click')
  await vi.waitFor(() => expect(dialog()).not.toBeNull())
}

const enter = async (value: string) => {
  const input = field()
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
  dialog()
    ?.querySelector('form')
    ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flushPromises()
}

const permissions = () => [...(dialog()?.querySelectorAll('li') ?? [])].map(item => words(item.textContent))

test('shows each way Runners reach a repository, the missing and soonest ending ones first', async () => {
  const [soon, later] = [inDays(5), inDays(40)]

  const { wrapper } = await mountAccess({
    bindings: [
      repository('made', { state: 'made' }),
      repository('entered', { state: 'entered' }),
      repository('connection', { state: 'connection', endsAt: soon }),
      repository('missing', { state: 'missing', purposes: ['fetch', 'push'] })
    ],
    tokens: { 'repo-entered': [token('fetch', later), token('push')] }
  })

  await vi.waitFor(() => expect(wrapper.text()).toContain('Ada'))

  expect(waysOf(wrapper)).toEqual([
    'acme/tools/missing Token missing',
    `acme/tools/connection Uses the connection's own token until ${formatKitmanDate(soon, 'date')}`,
    `acme/tools/entered Token entered by Ada for fetch, ends ${formatKitmanDate(later, 'date')} Token entered by Ada for push, with no end`,
    'acme/tools/made Kitman makes a token for each piece of work'
  ])
})

test('names the transfer that lacks a token, and a token that has ended', async () => {
  const ended = inDays(-3)

  const { wrapper } = await mountAccess({
    bindings: [repository('api', { state: 'missing', purposes: ['push'] })],
    tokens: { 'repo-api': [token('fetch', inDays(9)), token('push', ended)] }
  })

  await vi.waitFor(() => expect(wrapper.text()).toContain('Ada'))

  expect(rowsOf(wrapper)[0]).toContain('Token missing for push')
  expect(rowsOf(wrapper)[0]).toContain(`Token entered by Ada for push, ended ${formatKitmanDate(ended, 'date')}`)
  expect(wrapper.find('[aria-label="Replace the fetch token of acme/tools/api"]').exists()).toBe(true)
  expect(wrapper.find('[aria-label="Replace the push token of acme/tools/api"]').exists()).toBe(false)
})

test('sends an entered token once and leaves its field empty', async () => {
  let answer = (_response: Response) => {}

  const { wrapper, changes } = await mountAccess({
    bindings: [repository('api', { state: 'missing', purposes: ['fetch', 'push'] })],
    answerChange: () => new Promise(resolve => (answer = resolve))
  })

  await openDialog(wrapper, 'Enter token for acme/tools/api')
  await enter(' glpat-entered ')
  dialog()
    ?.querySelector('form')
    ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flushPromises()
  answer(Response.json(token('fetch')))

  await vi.waitFor(() => expect(wrapper.emitted('changed')).toHaveLength(1))
  await vi.waitFor(() => expect(dialog()).toBeNull())

  expect(changes).toEqual([{ request: 'PUT /repo-bindings/repo-api/tokens/fetch', body: '{"token":"glpat-entered"}' }])

  await openDialog(wrapper, 'Enter token for acme/tools/api')

  expect(field().value).toBe('')
})

test('shows why Kitman refused a token and keeps the dialog open', async () => {
  const reason = 'This token lacks read_repository. A token to fetch needs that scope'

  const { wrapper } = await mountAccess({
    bindings: [repository('api', { state: 'missing', purposes: ['fetch', 'push'] })],
    answerChange: () => Response.json({ error: 'bad_request', message: reason }, { status: 400 })
  })

  await openDialog(wrapper, 'Enter token for acme/tools/api')
  await enter('glpat-refused')

  await vi.waitFor(() => expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(reason))
  expect(wrapper.emitted('changed')).toBeUndefined()
})

test('shows a person who may not change them every repository and no button', async () => {
  const { wrapper } = await mountAccess({
    bindings: [
      repository('missing', { state: 'missing', purposes: ['fetch', 'push'] }),
      repository('entered', { state: 'entered' }),
      repository('made', { state: 'made' })
    ],
    tokens: { 'repo-entered': [token('fetch'), token('push')] },
    mayChange: false
  })

  expect(rowsOf(wrapper)).toHaveLength(3)
  expect(wrapper.findAll('button')).toEqual([])
})

test('names a project access token and its scope on an older GitLab, which takes none for agents', async () => {
  const { wrapper } = await mountAccess({
    bindings: [repository('api', { state: 'missing', purposes: ['fetch', 'push'] })]
  })

  await openDialog(wrapper, 'Enter token for acme/tools/api')

  expect(dialog()?.textContent).toContain('acme/tools/api')
  expect(permissions()).toEqual(['read_repository'])
  expect(dialog()?.querySelector('a')?.href).toBe('https://gitlab.example.com/acme/tools/api/-/settings/access_tokens')

  const purposes = [...(dialog()?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])]

  expect(purposes).toHaveLength(2)
  purposes[1]?.click()
  await flushPromises()

  expect(permissions()).toEqual(['write_repository'])
})

test('names the fine-grained permissions of each purpose from GitLab 19.2', async () => {
  const { wrapper, changes } = await mountAccess({
    bindings: [repository('api', { state: 'made' })],
    over: { makesRunnerTokens: true, externalAccountLogin: 'kitman-bot' }
  })

  await openDialog(wrapper, 'Enter token for acme/tools/api')

  const readsItself =
    'Personal Access Token: Read (read_personal_access_token), under User, so Kitman can check the token'

  const purposes = [...(dialog()?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])]

  expect(permissions()).toEqual(['Code: Download (download_code)', readsItself])
  expect(dialog()?.textContent).toContain('make it as kitman-bot')
  expect(dialog()?.querySelector('a')?.href).toBe(
    'https://gitlab.example.com/-/user_settings/personal_access_tokens/granular/new'
  )

  purposes[1]?.click()
  await flushPromises()
  expect(permissions()).toEqual(['Code: Push (push_code)', readsItself])

  purposes[2]?.click()
  await flushPromises()

  expect(permissions()).toEqual([
    'Project: Read (read_project)',
    'Code: Download (download_code)',
    'Merge Request: Read (read_merge_request)',
    'Work Item: Create (create_work_item)',
    readsItself
  ])

  await enter('glpat-agent')
  expect(changes.map(change => change.request)).toEqual(['PUT /repo-bindings/repo-api/tokens/agent'])
})

test('replaces the token of one purpose', async () => {
  const { wrapper, changes } = await mountAccess({
    bindings: [repository('api', { state: 'entered' })],
    tokens: { 'repo-api': [token('fetch'), token('push')] }
  })

  await openDialog(wrapper, 'Replace the push token of acme/tools/api')
  expect(dialog()?.querySelectorAll('[role="radio"]')).toHaveLength(0)
  await enter('glpat-new')

  expect(changes.map(change => change.request)).toEqual(['PUT /repo-bindings/repo-api/tokens/push'])
})

test('says what stops working before it removes a token', async () => {
  const { wrapper, changes } = await mountAccess({
    bindings: [repository('api', { state: 'entered' })],
    tokens: { 'repo-api': [token('fetch'), token('push')] }
  })

  await wrapper.get('[aria-label="Remove the push token of acme/tools/api"]').trigger('click')

  expect(wrapper.text()).toContain('Runners can no longer push to acme/tools/api until someone enters another')
  expect(changes).toEqual([])

  const confirm = wrapper.findAll('button').find(button => button.text() === 'Remove the push token of acme/tools/api')

  await confirm?.trigger('click')
  await vi.waitFor(() => expect(wrapper.emitted('changed')).toHaveLength(1))

  expect(changes).toEqual([{ request: 'DELETE /repo-bindings/repo-api/tokens/push' }])
})

test('offers no token to enter until Kitman has read the version of the GitLab', async () => {
  const { makesRunnerTokens: _unread, ...unread } = connection()
  const { wrapper } = await mountAccess({ bindings: [repository('api')] })

  await wrapper.setProps({ connection: unread })

  expect(rowsOf(wrapper)[0]).toContain('Not known yet')
  expect(wrapper.text()).toContain("Kitman has not read this GitLab's version yet")
  expect(wrapper.findAll('button')).toEqual([])
})

test('chooses the transfer whose token GitLab refused to make', async () => {
  const { wrapper } = await mountAccess({
    bindings: [repository('api', { state: 'missing', purposes: ['push'] })],
    over: { makesRunnerTokens: true }
  })

  expect(rowsOf(wrapper)[0]).toContain('Token missing for push')

  await openDialog(wrapper, 'Enter token for acme/tools/api')

  expect(dialog()?.textContent).toContain('Enter the push token of acme/tools/api')
  expect(permissions()[0]).toBe('Code: Push (push_code)')
})

test('takes no token while the connection does not work, and still removes one', async () => {
  const { wrapper } = await mountAccess({
    bindings: [repository('api')],
    tokens: { 'repo-api': [token('fetch')] },
    over: { status: 'degraded' }
  })

  expect(wrapper.text()).toContain('Reconnect it to see how Runners reach a repository and to enter a token')
  expect(wrapper.findAll('button').map(button => button.attributes('aria-label'))).toEqual([
    'Remove the fetch token of acme/tools/api'
  ])
})

test('says when the repositories could not be read', async () => {
  const { wrapper } = await mountAccess({ bindings: undefined, bindingsFailed: true })

  expect(wrapper.get('[role="alert"]').text()).toContain('Repositories unavailable')
  expect(wrapper.find('[role="status"]').exists()).toBe(false)
})

test('shows that the repositories are being read', async () => {
  const { wrapper } = await mountAccess({ bindings: undefined })

  expect(wrapper.find('[role="status"]').exists()).toBe(true)
  expect(wrapper.text()).not.toContain('Repositories unavailable')
})
