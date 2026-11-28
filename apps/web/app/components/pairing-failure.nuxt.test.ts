import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import RunnersPage from '~/pages/runners.vue'
import PairMachine from './PairMachine.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({
    actorType: 'human',
    userId: 'user-1',
    name: 'Ada',
    workspaceRole: 'admin'
  }),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({
  data: ref([{ id: 'ws-1', name: 'Acme' }])
}))

mockNuxtImport('useTeamDirectoryQuery', () => () => ({
  data: ref([{ id: 'team-1', name: 'Kitman' }])
}))

mockNuxtImport('useRunnerOperationsQuery', () => () => ({
  data: ref({ items: [] }),
  isPending: ref(false),
  isError: ref(false),
  refetch: () => Promise.resolve()
}))

mockNuxtImport('useRunnerActivityQuery', () => () => ({
  data: ref(undefined),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useRunScopeLive', () => () => undefined)

const trouble = 'Kitman is having trouble right now. Try again in a moment.'

/** Every Pairing Code mint fails as a server in trouble answers. */
const failingMint = () => {
  const mints: string[] = []

  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://api.test')
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')

    if (method === 'POST' && url.pathname.includes('pairing')) mints.push(url.pathname)

    return Promise.resolve(
      new Response(encodeJsonStringSync({ error: { code: 'internal' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      })
    )
  })

  return mints
}

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()
}

const button = (text: string) =>
  [...document.body.querySelectorAll('button')].find(element => element.textContent?.trim() === text)

const errorAlert = () =>
  [...document.body.querySelectorAll('[role="alert"]')].find(element => element.textContent?.includes(trouble))

let mounted: VueWrapper | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  vi.unstubAllGlobals()
})

describe('A Pairing Code that fails to mint', () => {
  test('Pair a machine shows the failure as an error with a Retry that asks again', async () => {
    const mints = failingMint()

    mounted = await mountSuspended(PairMachine, { attachTo: document.body })
    await settle()

    expect(mints).toHaveLength(1)
    expect(errorAlert()).toBeDefined()
    expect(button('Retry')).toBeDefined()

    button('Retry')?.click()
    await settle()

    expect(mints).toHaveLength(2)
  })

  test('Pair a shared Runner shows the failure as an error with Retry and Back, not Done', async () => {
    const mints = failingMint()

    mounted = await mountSuspended(RunnersPage, { attachTo: document.body })
    await settle()

    button('Shared Runner')?.click()
    await settle()

    const name = document.body.querySelector<HTMLInputElement>('#pair-shared-runner-form input')

    if (name === null) throw new Error('The shared Runner form did not open.')

    name.value = 'Build runner'
    name.dispatchEvent(new Event('input'))

    mounted.findComponent({ name: 'USelect' }).vm.$emit('update:modelValue', 'team-1')
    await settle()

    button('Show the pairing command')?.click()
    await settle()

    expect(mints).toHaveLength(1)
    expect(errorAlert()).toBeDefined()
    expect(button('Retry')).toBeDefined()
    expect(button('Back')).toBeDefined()
    expect(button('Done')).toBeUndefined()

    button('Back')?.click()
    await settle()

    expect(document.body.querySelector('#pair-shared-runner-form')).not.toBeNull()
  })
})
