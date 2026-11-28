import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import Settings from './[[section]].vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(false),
  subscribe: async () => ({ close: async () => undefined })
}))

const owner = {
  id: 'mem-1',
  organizationId: 'ws-1',
  userId: 'user-1',
  role: 'owner',
  createdAt: '2026-10-01T00:00:00.000Z',
  user: { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com' }
}

const members = [
  owner,
  {
    id: 'mem-2',
    organizationId: 'ws-1',
    userId: 'user-2',
    role: 'admin',
    createdAt: '2026-10-02T00:00:00.000Z',
    user: { id: 'user-2', name: 'Grace Hopper', email: 'grace@example.com' }
  },
  {
    id: 'mem-3',
    organizationId: 'ws-1',
    userId: 'user-3',
    role: 'member',
    createdAt: '2026-10-03T00:00:00.000Z',
    user: { id: 'user-3', name: 'Alan Turing', email: 'alan@example.com' }
  }
]

const url = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input))

const notFound = () => new Response(encodeJsonStringSync({ message: 'Not here' }), { status: 404 })

/** Serves list-members for Workspace ws-1 only, a page at a time, like Better Auth (default limit 100). */
const membersFetchOf = (all: readonly (typeof members)[number][]) => async (input: RequestInfo | URL) => {
  const requested = new URL(url(input))

  if (!requested.pathname.endsWith('/organization/list-members')) return notFound()

  if (requested.searchParams.get('organizationId') !== 'ws-1') return notFound()

  const offset = Number(requested.searchParams.get('offset') ?? 0)
  const limit = Number(requested.searchParams.get('limit') ?? 100)

  return new Response(encodeJsonStringSync({ members: all.slice(offset, offset + limit), total: all.length }))
}

const membersFetch = membersFetchOf(members)

const manyMembers = Array.from({ length: 230 }, (_, index) => ({
  ...owner,
  id: `mem-many-${index}`,
  userId: `user-many-${index}`,
  user: { id: `user-many-${index}`, name: `Person ${index}`, email: `person-${index}@example.com` }
}))

const failingFetch = async () => new Response(encodeJsonStringSync({ message: 'Down' }), { status: 500 })

const mountMembers = async (fetchFake: (input: RequestInfo | URL) => Promise<Response>) => {
  vi.stubGlobal('fetch', fetchFake)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(Settings, {
    route: '/settings/members',
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper.get('section#people')
}

/** The innermost element that names this member: their row. */
const memberRow = (root: Element, email: string) =>
  [...root.querySelectorAll('*')].findLast(
    element =>
      element.textContent?.includes(email) &&
      element.children.length > 0 &&
      [...element.children].some(child => !child.textContent?.includes(email))
  )

afterEach(() => {
  vi.unstubAllGlobals()
  // The Nuxt app, and its query cache, outlive each mount.
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

describe('Settings › Members', () => {
  test('lists every Workspace member with their name, email and role', async () => {
    const section = await mountMembers(membersFetch)

    for (const member of members) {
      expect(section.text()).toContain(member.user.email)

      const row = memberRow(section.element, member.user.email)

      expect(row?.textContent).toContain(member.user.name)
      expect(row?.textContent?.toLowerCase()).toContain(member.role)
    }
  })

  test('lists members beyond the first page', async () => {
    const section = await mountMembers(membersFetchOf(manyMembers))

    expect(section.findAll('li')).toHaveLength(manyMembers.length)
    expect(section.text()).toContain('person-229@example.com')
  })

  test('shows an error state instead of a blank area when the members fail to load', async () => {
    const section = await mountMembers(failingFetch)

    expect(section.find('[role="alert"]').exists()).toBe(true)
  })

  test('retries loading the members from the error state', async () => {
    let healthy = false
    const section = await mountMembers(async input => (healthy ? membersFetch(input) : failingFetch()))

    healthy = true
    await section.get('[role="alert"] button').trigger('click')
    await flushPromises()

    expect(section.text()).toContain(owner.user.email)
  })
})
