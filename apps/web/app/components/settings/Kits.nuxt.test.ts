import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import Kits from './Kits.vue'

const deployed = {
  name: '@acme/config',
  layer: 'workspace',
  loops: ['triage'],
  agents: [],
  versions: [
    {
      number: 2,
      digest: 'a'.repeat(64),
      protocolVersion: 1,
      provenance: { commit: '0123456789abcdef', clean: true },
      deployedByActorType: 'human',
      deployedByActorId: 'user-ada',
      deployedAt: '2026-10-30T12:00:00.000Z',
      status: 'current'
    }
  ],
  schedules: [{ key: 'nightly', id: 'schedule-1', name: 'Nightly triage' }],
  drift: [{ kind: 'schedule', key: 'nightly', field: 'cron', declared: '0 2 * * *', live: '0 3 * * *' }]
}

const team = {
  id: 'team-1',
  key: 'KIT',
  name: 'Kitman',
  visibility: 'workspace',
  memberCount: 1,
  isMember: true,
  states: [],
  defaultStateId: 'state-1',
  milestoneMapping: {},
  members: [{ id: 'user-ada', name: 'Ada', email: 'ada@example.test' }],
  nonMembers: [],
  triageRotation: { memberIds: [] }
}

const research = {
  id: 'research-kit',
  kind: 'kit',
  name: 'Research',
  publisher: 'Acme',
  description: 'Researches.',
  category: 'Engineering',
  source: 'npm @acme/research',
  reference: { type: 'npm', name: '@acme/research' },
  status: { state: 'installed', version: '1.1.0' }
}

const researchPreview = {
  name: '@acme/research',
  version: '1.1.0',
  loops: [
    { id: 'research', title: 'Research', when: [] },
    { id: 'digest', title: 'Digest', when: [] }
  ],
  agents: [],
  skills: [],
  plugins: [],
  mcpServers: [],
  secrets: []
}

const mountKits = async () => {
  const requests: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'

    requests.push(`${method} ${url.pathname}${url.search}${RuntimeType.isString(init?.body) ? ` ${init.body}` : ''}`)

    const body = url.pathname.endsWith('/teams')
      ? {
          items: [
            { id: team.id, key: team.key, name: team.name, visibility: team.visibility, memberCount: 1, isMember: true }
          ]
        }
      : url.pathname.endsWith('/teams/team-1')
        ? team
        : url.pathname.endsWith('/marketplace') && method === 'GET'
          ? { items: [research] }
          : url.pathname.endsWith('/kit-installs/preview')
            ? researchPreview
            : url.pathname.endsWith('/marketplace/add')
              ? research
              : url.pathname.endsWith('/kits')
                ? {
                    items: [
                      { name: deployed.name, layer: deployed.layer, loops: deployed.loops, agents: deployed.agents }
                    ]
                  }
                : url.pathname.includes('/kits/')
                  ? deployed
                  : { name: '@acme/research', owner: 'workspace', version: '1.1.0' }

    return Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue(body))))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(Kits, {
    props: { workspaceId: 'ws-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, requests }
}

describe('Settings › Kits', () => {
  test("shows each deployed Kit's layer, versions, owned Schedules and their drift", async () => {
    const { wrapper } = await mountKits()

    expect(wrapper.text()).toContain('Workspace layer')
    expect(wrapper.get('[aria-label="@acme/config versions"]').text()).toContain('2 · current · 0123456789ab · by Ada')
    expect(wrapper.get('[aria-label="@acme/config Schedules"]').text()).toContain('nightly · Nightly triage')
    expect(wrapper.get('[aria-label="Drift"]').text()).toBe('Drift: cron is "0 3 * * *", deployed as "0 2 * * *"')
  })

  test("runs an installed Kit's controls against its install, as the Marketplace does", async () => {
    const { wrapper, requests } = await mountKits()

    await wrapper.get('[aria-label="Pin Research at 1.1.0"]').trigger('click')
    await flushPromises()
    await wrapper.get('button[aria-label="Actions for Research"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()
    ;[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find(item => item.textContent?.trim() === 'Remove')
      ?.click()
    await flushPromises()
    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Remove Research from this Workspace, with its 2 Loops')
      ?.trigger('click')
    await flushPromises()
    await wrapper.get('[aria-label="Check npm for a newer Research now"]').trigger('click')
    await flushPromises()

    expect(requests.filter(request => !request.startsWith('GET'))).toEqual([
      'PUT /v1/workspaces/ws-1/kit-installs/%40acme%2Fresearch/pin {"version":"1.1.0"}',
      'DELETE /v1/workspaces/ws-1/kit-installs/%40acme%2Fresearch',
      'POST /v1/workspaces/ws-1/marketplace/add {"kind":"kit","id":"research-kit"}'
    ])
  })
})
