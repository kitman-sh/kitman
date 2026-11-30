import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ApprovedVerifications from './settings/ApprovedVerifications.vue'
import DeployBindings from './settings/DeployBindings.vue'
import Secrets from './settings/Secrets.vue'
import StandingConstraints from './settings/StandingConstraints.vue'
import TaskTypes from './settings/TaskTypes.vue'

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

const emptyLists = () => {
  const fetchFake = () => Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue({ items: [] }))))

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { provide: { [registryKey as symbol]: registry } }
}

const submit = (wrapper: VueWrapper, label: string) => {
  const button = wrapper.findAll('button[type="submit"]').find(candidate => candidate.text() === label)

  if (button === undefined) throw new Error(`No "${label}" submit button`)

  return button
}

const reason = (wrapper: VueWrapper, label: string) => {
  const button = submit(wrapper, label)

  return button.attributes('disabled') === undefined ? undefined : button.attributes('title')
}

describe('a disabled button says why on hover', () => {
  test('Set on a Secret asks for its name, then its value', async () => {
    const wrapper = await mountSuspended(Secrets, {
      props: { workspaceId: 'ws-1', title: 'Workspace Secrets', canChange: true },
      global: emptyLists()
    })

    await flushPromises()

    expect(reason(wrapper, 'Set')).toBe('Name the Secret first')

    await wrapper.get('input[placeholder="e.g. GRAFANA_TOKEN"]').setValue('GRAFANA_TOKEN')

    expect(reason(wrapper, 'Set')).toBe('Enter its value first')

    await wrapper.get('input[type="password"]').setValue('secret')

    expect(reason(wrapper, 'Set')).toBeUndefined()
  })

  test('Add on a standing constraint asks for the constraint', async () => {
    const wrapper = await mountSuspended(StandingConstraints, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding] },
      global: emptyLists()
    })

    await flushPromises()

    expect(reason(wrapper, 'Add')).toBe('Write the constraint first')

    await wrapper
      .get('input[placeholder="e.g. rule:protected_paths:db/migrations/released/**"]')
      .setValue('Keep the API')

    expect(reason(wrapper, 'Add')).toBeUndefined()
  })

  test('Approve on a verification asks for its name, then its command', async () => {
    const wrapper = await mountSuspended(ApprovedVerifications, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding] },
      global: emptyLists()
    })

    await flushPromises()

    expect(reason(wrapper, 'Approve')).toBe('Name the check first')

    await wrapper.get('input[placeholder="e.g. test"]').setValue('test')

    expect(reason(wrapper, 'Approve')).toBe('Give the command it runs first')

    await wrapper.get('input[placeholder="e.g. bun run test"]').setValue('bun run test')

    expect(reason(wrapper, 'Approve')).toBeUndefined()
  })

  test('Bind on a Deploy Binding asks for a repository first', async () => {
    const wrapper = await mountSuspended(DeployBindings, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding], canChange: true },
      global: emptyLists()
    })

    await flushPromises()

    expect(reason(wrapper, 'Bind')).toBe('Choose a repository first')
  })

  test('Bind on a Deploy Binding is left out until a repository is bound', async () => {
    const wrapper = await mountSuspended(DeployBindings, {
      props: { workspaceId: 'ws-1', repoBindings: [], canChange: true },
      global: emptyLists()
    })

    await flushPromises()

    expect(wrapper.findAll('button[type="submit"]').map(button => button.text())).not.toContain('Bind')
    expect(wrapper.text()).toContain('Bind a repository to deploy Kits from its branches.')
  })

  test('Add Type asks for the new Type’s name', async () => {
    const wrapper = await mountSuspended(TaskTypes, { props: { workspaceId: 'ws-1' }, global: emptyLists() })

    await flushPromises()

    expect(reason(wrapper, 'Add Type')).toBe('Name the Type first')

    await wrapper.get('input[aria-label="New Type name"]').setValue('Chore')

    expect(reason(wrapper, 'Add Type')).toBeUndefined()
  })
})
