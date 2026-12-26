import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import DeployTargets from './DeployTargets.vue'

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

/** A repository whose `eu` target a Deploy named and its list leaves out. */
const fakeApi = () => {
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
    }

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
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding], canChange: true },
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
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding], canChange: true },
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
