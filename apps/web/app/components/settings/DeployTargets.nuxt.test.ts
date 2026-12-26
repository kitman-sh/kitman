import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { DeployTargetRunner, RepoBinding, Runner } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { computed, ref } from 'vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import DeployTargets from './DeployTargets.vue'

mockNuxtImport('useSignedInPersonId', () => () => computed(() => 'user-1'))

mockNuxtImport('useRunScopeLive', () => () => ref(false))

enableAutoUnmount(afterEach)

const repoBinding: RepoBinding = {
  id: 'repo-1',
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  name: 'platform',
  defaultTargetBranch: 'main',
  credentialRefs: [],
  status: 'active',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
}

/** A Runner as far as the API's list needs it, registered for any work unless `more` says otherwise. */
const runner = (id: string, name: string, more: Partial<Pick<Runner, 'ownership' | 'role' | 'status'>> = {}) => ({
  id,
  workspaceId: 'ws-1',
  agentIdentityId: `${id}-agent`,
  ownership: { kind: 'workspace', teamAccess: 'all' },
  teamGrantIds: [],
  name,
  status: 'active',
  state: 'online',
  credentialStatus: 'active',
  capabilities: {
    harnesses: [],
    configWriters: [],
    sandboxBackends: [],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: [],
    resourceLimits: {}
  },
  labels: [],
  container: false,
  automaticUpdates: true,
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z',
  ...more
})

const workspaceRunners = [
  runner('runner-eu', 'fleet-eu', { role: 'deploy' }),
  runner('runner-us', 'fleet-us'),
  runner('runner-mine', 'my-laptop', { ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' } }),
  runner('runner-theirs', 'their-laptop', {
    ownership: { kind: 'personal', ownerUserId: 'user-2', teamAccess: 'all' }
  }),
  runner('runner-gone', 'gone', { status: 'disabled' })
]

/** A repository whose `eu` target a Deploy named and its list leaves out. */
const fakeApi = (named: readonly DeployTargetRunner[] = []) => {
  let stagingRunners = named
  const writes: { readonly method: string; readonly path: string; readonly body: unknown }[] = []
  let order: readonly string[] = ['staging']
  let reading: Promise<unknown> = Promise.resolve()

  const deployTargets = () => ({
    repoBindingId: 'repo-1',
    repository: 'acme/platform',
    order,
    targets: [...order, ...(order.includes('eu') ? [] : ['eu'])].map(target => ({
      target,
      listed: order.includes(target),
      ...(target === 'staging' && stagingRunners.length > 0
        ? {
            runners: stagingRunners,
            consent: { repository: 'gitlab.com/acme/platform', variables: ['NPM_TOKEN', 'REGION'] }
          }
        : undefined),
      ...(target === 'eu'
        ? { running: { tag: 'v1.2.0', revision: 'abcdef1234567890', since: '2026-11-20T10:00:00.000Z' } }
        : undefined)
    }))
  })

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)

    if (init?.method === 'PUT' && RuntimeType.isString(init.body)) {
      const body = decodeJsonStringSync(init.body)
      writes.push({ method: init.method, path: url.pathname, body })

      if (RuntimeType.isJsonObject(body) && Array.isArray(body.targets)) order = body.targets.map(String)

      if (RuntimeType.isJsonObject(body) && Array.isArray(body.runners))
        stagingRunners = body.runners.map(id => ({
          id: String(id),
          name: workspaceRunners.find(known => known.id === id)?.name ?? String(id)
        }))
    }

    if (url.pathname.endsWith('/workspaces/ws-1/runners'))
      return Promise.resolve(Response.json({ items: workspaceRunners }))

    const answered = () => Response.json(deployTargets())

    return init?.method === 'PUT' ? Promise.resolve(answered()) : reading.then(answered)
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  /** Holds the reads that follow until the function it gives back is called. */
  const holdReads = () => {
    const held = Promise.withResolvers<undefined>()
    reading = held.promise

    return () => held.resolve(undefined)
  }

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { writes, holdReads, global: { provide: { [registryKey as symbol]: registry } } }
}

describe("A repository's Deploy Targets", () => {
  test('shows what each runs, lists one a Deploy named, adds another, reorders and unlists them', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(DeployTargets, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding], canNameRunners: false },
      global
    })

    const names = () => wrapper.findAll('li strong').map(name => name.text())

    const press = async (label: string) => {
      await wrapper.get(`button[aria-label="${label}"]`).trigger('click')
      await flushPromises()
    }

    await flushPromises()

    expect(names()).toEqual(['staging', 'eu'])
    expect(wrapper.text()).toContain('Runs nothing Kitman knows')
    expect(wrapper.text()).toContain('Runs v1.2.0')

    await press('List eu')

    const field = wrapper.get('input[aria-label="Deploy Target to list"]')

    await field.setValue('two words')
    expect(wrapper.text()).toContain('Use letters, digits')

    await field.setValue('canary')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await press('Move canary earlier')
    await press('Unlist staging')

    expect(writes.map(write => write.body)).toEqual([
      { targets: ['staging', 'eu'] },
      { targets: ['staging', 'eu', 'canary'] },
      { targets: ['staging', 'canary', 'eu'] },
      { targets: ['canary', 'eu'] }
    ])
    expect(writes.every(write => write.path === '/v1/workspaces/ws-1/repo-bindings/repo-1/deploy-targets')).toBe(true)
    expect(names()).toEqual(['canary', 'eu'])
  })

  test('takes no other change until it has read the list the last one saved', async () => {
    const { writes, holdReads, global } = fakeApi()

    const wrapper = await mountSuspended(DeployTargets, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding], canNameRunners: false },
      global
    })

    await flushPromises()
    const release = holdReads()

    await wrapper.get('button[aria-label="List eu"]').trigger('click')
    await flushPromises()
    await wrapper.get('button[aria-label="Unlist staging"]').trigger('click')
    await flushPromises()

    expect(writes.map(write => write.body)).toEqual([{ targets: ['staging', 'eu'] }])

    release()
    await flushPromises()
    await wrapper.get('button[aria-label="Unlist staging"]').trigger('click')
    await flushPromises()

    expect(writes.map(write => write.body)).toEqual([{ targets: ['staging', 'eu'] }, { targets: ['eu'] }])
  })
})

describe('The Runners of a Deploy Target', () => {
  const mountFor = async (named: readonly DeployTargetRunner[], canNameRunners = true) => {
    const { writes, global } = fakeApi(named)

    const wrapper = await mountSuspended(DeployTargets, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding], canNameRunners },
      global
    })

    await flushPromises()

    return { writes, wrapper, staging: () => wrapper.get('[data-target="staging"]') }
  }

  test('are named from those of the Workspace, each with its role, and removed again', async () => {
    const { writes, staging } = await mountFor([])

    expect(staging().text()).toContain('None. It deploys from the personal Runner of whoever starts it.')

    const menu = () => staging().getComponent({ name: 'USelectMenu' })

    expect(menu().props('items')).toEqual([
      { value: 'runner-eu', label: 'fleet-eu · Deploys only' },
      { value: 'runner-us', label: 'fleet-us · Any work' },
      { value: 'runner-mine', label: 'my-laptop · Any work' }
    ])

    menu().vm.$emit('update:modelValue', 'runner-eu')
    await flushPromises()

    expect(writes).toEqual([
      {
        method: 'PUT',
        path: '/v1/workspaces/ws-1/repo-bindings/repo-1/deploy-target-runners',
        body: { target: 'staging', runners: ['runner-eu'] }
      }
    ])
    expect(staging().get('[data-runner="runner-eu"]').text()).toContain('fleet-eu')

    menu().vm.$emit('update:modelValue', 'runner-us')
    await flushPromises()
    await staging().get('button[aria-label="Remove fleet-eu from staging"]').trigger('click')
    await flushPromises()

    expect(writes.slice(1).map(write => write.body)).toEqual([
      { target: 'staging', runners: ['runner-eu', 'runner-us'] },
      { target: 'staging', runners: ['runner-us'] }
    ])
  })

  test('show the command to run on a machine that has not accepted the target', async () => {
    const { staging } = await mountFor([
      { id: 'runner-eu', name: 'fleet-eu', role: 'deploy', accepts: ['NPM_TOKEN', 'REGION'] },
      { id: 'runner-us', name: 'fleet-us' },
      { id: 'runner-part', name: 'fleet-part', accepts: ['NPM_TOKEN'] },
      { id: 'runner-gone', name: 'gone', outOfReach: true }
    ])

    const consentOf = (id: string) => staging().get(`[data-runner="${id}"]`)

    const command = 'kitman runner deploys accept gitlab.com/acme/platform staging --allow NPM_TOKEN,REGION'

    expect(consentOf('runner-us').text()).toContain('Not accepted by the machine yet')
    expect(consentOf('runner-us').get('[data-command]').text()).toBe(command)
    expect(consentOf('runner-part').text()).toContain('but not with REGION')
    expect(consentOf('runner-part').get('[data-command]').text()).toBe(command)

    expect(consentOf('runner-eu').text()).toContain('Deploys only')
    expect(consentOf('runner-eu').text()).toContain('Accepted by the machine')
    expect(consentOf('runner-eu').get('[data-accepts]').text()).toBe('It may set NPM_TOKEN, REGION')
    expect(consentOf('runner-eu').find('[data-command]').exists()).toBe(false)
    expect(consentOf('runner-gone').text()).toContain('gets no deploys')
    expect(consentOf('runner-gone').find('[data-command]').exists()).toBe(false)
  })

  test('are read-only for anyone but an owner or admin', async () => {
    const { staging, wrapper } = await mountFor([{ id: 'runner-us', name: 'fleet-us' }], false)

    expect(staging().text()).toContain('fleet-us')
    expect(staging().findComponent({ name: 'USelectMenu' }).exists()).toBe(false)
    expect(staging().find('button[aria-label^="Remove"]').exists()).toBe(false)
    expect(wrapper.text()).toContain("Only Workspace owners and admins choose a target's Runners.")
  })
})
