import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { EmbedderOptOutDisclosure, TeamEmbedderSet, type TeamEmbedder } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TeamEmbedderSettings from './TeamEmbedderSettings.vue'

enableAutoUnmount(afterEach)

const decodeSetBody = Schema.decodeUnknownSync(Schema.fromJsonString(TeamEmbedderSet))

const makeTeam = (visibility: 'workspace' | 'private'): TeamDetail => ({
  id: 'team-1',
  key: 'SEC',
  name: 'Security',
  visibility,
  memberCount: 1,
  isMember: true,
  states: [],
  defaultStateId: 'state-1',
  milestoneMapping: {},
  members: [],
  nonMembers: [],
  triageRotation: { memberIds: [] }
})

const mountSection = async (team: TeamDetail, initial: TeamEmbedder) => {
  const requests: { readonly method: string; readonly path: string; readonly body?: unknown }[] = []
  let state = initial

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = new URL(input instanceof Request ? input.url : input).pathname
    const rawBody = init?.body
    const parsedBody = RuntimeType.isString(rawBody) ? decodeSetBody(rawBody) : undefined
    requests.push({ method, path, ...(parsedBody === undefined ? undefined : { body: parsedBody }) })

    if (method === 'PUT' && parsedBody !== undefined) {
      state = {
        ...state,
        optedOut: parsedBody.optedOut,
        disclosure: {
          ...state.disclosure,
          searchQueriesSent: state.selected !== null && !parsedBody.optedOut
        }
      }
    }

    return new Response(encodeJsonStringSync(state))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(TeamEmbedderSettings, {
    props: { workspaceId: 'ws-1', team },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, requests }
}

const baseState: TeamEmbedder = {
  teamId: 'team-1',
  visibility: 'private',
  optedOut: false,
  canChangeOptOut: true,
  selected: {
    embedderId: 'emb-1',
    spaceKey: 'a'.repeat(64),
    model: 'nomic-embed-text',
    revision: 'rev-1',
    dimensions: 768,
    state: 'active',
    onlineRunnerCount: 1,
    runnerStatus: 'online',
    savedBy: 'user-1',
    savedAt: '2026-12-30T12:00:00.000Z'
  },
  disclosure: {
    sourceKinds: ['decision', 'memory', 'task'],
    searchQueriesSent: true,
    runners: [
      {
        runnerId: 'runner-1',
        runnerName: 'local-runner',
        online: true,
        routes: [{ kind: 'runner_host', host: '127.0.0.1' }]
      },
      {
        runnerId: 'runner-2',
        runnerName: 'remote-runner',
        online: false,
        routes: [{ kind: 'network', host: 'embed.internal' }]
      }
    ],
    optOutNote: EmbedderOptOutDisclosure
  }
}

describe('Team settings › Finding related work', () => {
  test('shows Team disclosure and lets a Private Team opt out', async () => {
    const { wrapper, requests } = await mountSection(makeTeam('private'), baseState)

    expect(wrapper.text()).toContain('decision, memory, task')
    expect(wrapper.text()).toContain('Text people type into search is sent to embed the query.')
    expect(wrapper.text()).toContain('local-runner (online)')
    expect(wrapper.text()).toContain("on the Runner's host")
    expect(wrapper.text()).toContain('remote-runner (offline)')
    expect(wrapper.text()).toContain('sent to embed.internal')
    expect(wrapper.text()).toContain(EmbedderOptOutDisclosure)

    const toggle = wrapper.get('button[role="switch"]')
    await toggle.trigger('click')
    await flushPromises()

    expect(requests.filter(req => req.method === 'PUT')).toEqual([
      { method: 'PUT', path: '/v1/workspaces/ws-1/teams/team-1/embedder', body: { optedOut: true } }
    ])
    expect(wrapper.text()).toContain('Not sent (this Team is opted out).')
  })

  test('hides opt-out switch for non-private Teams', async () => {
    const { wrapper } = await mountSection(makeTeam('workspace'), {
      ...baseState,
      visibility: 'workspace',
      canChangeOptOut: false
    })

    expect(wrapper.find('button[role="switch"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('decision, memory, task')
  })
})
