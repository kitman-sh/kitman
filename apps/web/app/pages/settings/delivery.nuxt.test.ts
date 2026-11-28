import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import SettingsPage from './[[section]].vue'

const teamId = vi.hoisted(() => ({ current: { value: '' } }))

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useRouteTeam', () => () => {
  const team = ref('team-1')

  teamId.current = team

  return { teams: ref([]), team: ref(undefined), teamId: team, pending: ref(false), choose: () => undefined }
})

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ id: 'user-1', name: 'Ada', email: 'ada@example.test', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()
}

const button = (label: string) =>
  [...document.body.querySelectorAll('button')].find(element => element.textContent?.trim() === label)

let unmount = () => {}

afterEach(() => {
  unmount()
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

test('saves a delivery draft’s edits against the Team and revision it was opened with', async () => {
  let settings = {
    defaultRepoBindingId: 'disabled-binding',
    standardBranchTemplate: 'feature/{taskKey}',
    epicBranchTemplate: 'feature/{epicTaskKey}',
    isolatedChildBranchTemplate: 'feature/{epicTaskKey}-{taskKey}',
    delivery: 'gated',
    hoursPerPriorityLevel: 1,
    agentsStateScope: false,
    revision: 3
  }

  const patches: unknown[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const { pathname } = new URL(request.url)
    const isDelivery = pathname.endsWith('/delivery-settings')

    if (request.method === 'PATCH') patches.push([pathname, await request.json()])

    return new Response(encodeJsonStringSync(isDelivery ? settings : { items: [], files: [] }), {
      headers: { 'content-type': 'application/json' }
    })
  }

  vi.stubGlobal('fetch', fetchFake)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(SettingsPage, {
    route: '/settings/forges',
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  unmount = () => wrapper.unmount()
  await settle()

  button('Edit delivery')?.click()
  await settle()

  settings = { ...settings, agentsStateScope: true, revision: 4 }
  await useNuxtApp().vueApp.runWithContext(() => useQueryClient().invalidateQueries())
  teamId.current.value = 'team-2'
  await settle()

  const form = document.body.querySelector<HTMLFormElement>('#settings-action-form')

  const branch = [...(form?.querySelectorAll('input') ?? [])].find(input => input.value === 'feature/{taskKey}')

  if (form === null || branch === undefined) throw new Error('The delivery dialog did not open')

  branch.value = 'task/{taskKey}'
  branch.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()

  expect(patches).toEqual([
    [
      expect.stringMatching(/\/teams\/team-1\/delivery-settings$/),
      { standardBranchTemplate: 'task/{taskKey}', expectedRevision: 3 }
    ]
  ])
})
