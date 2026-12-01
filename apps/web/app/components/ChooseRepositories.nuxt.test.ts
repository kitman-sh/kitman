import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import ChooseRepositories from './ChooseRepositories.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

afterEach(() => {
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const connection = (id: string, provider: string, login: string) => ({
  id,
  workspaceId: 'ws-1',
  provider,
  host: `${provider}.example.com`,
  baseUrl: `https://${provider}.example.com`,
  authKind: 'access_token',
  status: 'connected',
  credentialConfigured: true,
  capabilities: ['repository_read'],
  tls: {},
  supportEvidence: [],
  webhookActive: false,
  eventIngress: 'webhooks',
  externalAccountLogin: login,
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z'
})

const repository = (connectionId: string, index: number) => ({
  providerRepositoryId: `${connectionId}-${index}`,
  provider: 'forgejo',
  host: 'forgejo.example.com',
  owner: connectionId,
  name: `repo-${index}`,
  fullPath: `${connectionId}/repo-${index}`,
  repositoryUrl: `https://forgejo.example.com/${connectionId}/repo-${index}`,
  defaultTargetBranch: 'main',
  bound: false
})

/** Each connection has two forge pages of 20 repositories. */
const mountChooser = async (props: { initialConnectionId?: string } = {}) => {
  const requested: string[] = []

  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const match = /forge-connections\/([^/]+)\/repositories$/u.exec(url.pathname)
    let body: Parameters<typeof encodeJsonStringSync>[0] = { items: [] }

    if (url.pathname.endsWith('/forge-connections'))
      body = { items: [connection('fc-1', 'forgejo', 'ada'), connection('fc-2', 'gitea', 'grace')] }
    else if (match) {
      const page = Number(url.searchParams.get('page') ?? '1')
      requested.push(`${match[1]} ${page}`)
      body = {
        items: Array.from({ length: 20 }, (_, index) => repository(match[1] ?? '', (page - 1) * 20 + index)),
        ...(page < 2 ? { nextPage: page + 1 } : undefined)
      }
    }

    return Promise.resolve(
      new Response(encodeJsonStringSync(body), { headers: { 'content-type': 'application/json' } })
    )
  })

  const wrapper = await mountSuspended(ChooseRepositories, { props })
  await settle()

  return { wrapper, requested }
}

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 20))
  await flushPromises()
}

const shown = (wrapper: Awaited<ReturnType<typeof mountChooser>>['wrapper']) =>
  wrapper.findAll('ul[aria-label="Repositories"] li').map(item => item.find('label').text())

const button = (wrapper: Awaited<ReturnType<typeof mountChooser>>['wrapper'], text: string) =>
  wrapper
    .get('nav[aria-label="Repository pages"]')
    .findAll('button')
    .find(candidate => candidate.text() === text)

test("Next on the last loaded page fetches the forge's next page and shows it", async () => {
  const { wrapper, requested } = await mountChooser()

  expect(requested).toEqual(['fc-1 1'])
  expect(shown(wrapper)[0]).toBe('fc-1/repo-0')
  expect(wrapper.text()).toContain('Page 1 of 1 or more')

  await button(wrapper, 'Next')?.trigger('click')
  await settle()

  expect(requested).toEqual(['fc-1 1', 'fc-1 2'])
  expect(shown(wrapper)[0]).toBe('fc-1/repo-20')
  expect(wrapper.text()).toContain('Page 2 of 2')
  expect(button(wrapper, 'Next')?.attributes('disabled')).toBeDefined()
})

test('a search goes back to the first page', async () => {
  const { wrapper } = await mountChooser()

  await button(wrapper, 'Next')?.trigger('click')
  await settle()
  await wrapper.get('input[aria-label="Search"]').setValue('repo-1')
  await settle()

  expect(shown(wrapper)).toEqual([
    'fc-1/repo-1',
    ...Array.from({ length: 10 }, (_, index) => `fc-1/repo-${10 + index}`)
  ])
})

test('opens on the connection it is given', async () => {
  const { wrapper, requested } = await mountChooser({ initialConnectionId: 'fc-2' })

  expect(requested).toEqual(['fc-2 1'])
  expect(shown(wrapper)[0]).toBe('fc-2/repo-0')
})

test('opens the connection a fix action asks for each time, and a refetch leaves the choice alone', async () => {
  const { wrapper } = await mountChooser({ initialConnectionId: 'fc-2' })
  const chooser = wrapper.vm

  chooser.selectConnection('fc-1')
  await settle()

  expect(shown(wrapper)[0]).toBe('fc-1/repo-0')

  await useNuxtApp().vueApp.runWithContext(() => useQueryClient().invalidateQueries({ queryKey: ['kitman'] }))
  await settle()

  expect(shown(wrapper)[0]).toBe('fc-1/repo-0')

  chooser.selectConnection('fc-2')
  await settle()

  expect(shown(wrapper)[0]).toBe('fc-2/repo-0')
})

test('keeps the bind button in a form apart from the list, saying what binding does', async () => {
  const { wrapper } = await mountChooser()

  expect(wrapper.text()).toContain('Kitman works only in the repositories you bind')
  expect(wrapper.text()).toContain('Kitman makes a webhook on each')
  expect(wrapper.get('form.kitman-choice-save').find('button[type="submit"]').text()).toBe('Choose something to bind')
})
