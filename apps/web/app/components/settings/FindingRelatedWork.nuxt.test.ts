import { AtomRegistry, registryKey } from '@effect/atom-vue'
import {
  EmbedderOptOutDisclosure,
  WorkspaceEmbedderSet,
  type EmbedderDisclosure,
  type WorkspaceEmbedder
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import FindingRelatedWork from './FindingRelatedWork.vue'

enableAutoUnmount(afterEach)

const onlineSpaceKey = 'a'.repeat(64)

const offlineSpaceKey = 'b'.repeat(64)

const onlineSpace = {
  spaceKey: onlineSpaceKey,
  model: 'nomic-embed-text',
  revision: 'sha256:online',
  dimensions: 768,
  firstSeenAt: '2026-12-30T10:00:00.000Z',
  lastSeenAt: '2026-12-30T12:00:00.000Z',
  runnerCount: 2,
  onlineRunnerCount: 1,
  runnerStatus: 'online' as const,
  routes: [
    { kind: 'network' as const, host: 'embed.internal' },
    { kind: 'runner_host' as const, host: '127.0.0.1' }
  ],
  runners: [
    {
      runnerId: 'runner-1',
      runnerName: 'alpha-runner',
      online: true,
      routes: [{ kind: 'runner_host' as const, host: '127.0.0.1' }]
    },
    {
      runnerId: 'runner-2',
      runnerName: 'beta-runner',
      online: false,
      routes: [{ kind: 'network' as const, host: 'embed.internal' }]
    }
  ]
}

const offlineSpace = {
  spaceKey: offlineSpaceKey,
  model: 'bge-small-en',
  revision: 'v1.5',
  dimensions: 384,
  firstSeenAt: '2026-12-30T09:00:00.000Z',
  lastSeenAt: '2026-12-30T09:30:00.000Z',
  runnerCount: 1,
  onlineRunnerCount: 0,
  runnerStatus: 'no_runner_online' as const,
  routes: [{ kind: 'network' as const, host: 'api.example.com' }],
  runners: [
    {
      runnerId: 'runner-3',
      runnerName: 'offline-runner',
      online: false,
      routes: [{ kind: 'network' as const, host: 'api.example.com' }]
    }
  ]
}

const decodeSetBody = Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceEmbedderSet))

const mountSection = async (initial: WorkspaceEmbedder, canChange = true) => {
  const requests: { readonly method: string; readonly path: string; readonly body?: unknown }[] = []
  let state = initial

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = new URL(input instanceof Request ? input.url : input).pathname
    const rawBody = init?.body
    const parsedBody = RuntimeType.isString(rawBody) ? decodeSetBody(rawBody) : undefined
    requests.push({ method, path, ...(parsedBody === undefined ? undefined : { body: parsedBody }) })

    if (method === 'PUT' && parsedBody !== undefined) {
      const requested = parsedBody.spaceKey
      const match = requested === null ? undefined : state.spaces.find(space => space.spaceKey === requested)

      state = {
        ...state,
        selected:
          match === undefined
            ? null
            : {
                embedderId: 'emb-saved',
                spaceKey: match.spaceKey,
                model: match.model,
                revision: match.revision,
                dimensions: match.dimensions,
                state: 'backfilling',
                onlineRunnerCount: match.onlineRunnerCount,
                runnerStatus: match.runnerStatus,
                savedBy: 'user-1',
                savedAt: '2026-12-30T12:05:00.000Z'
              }
      }
    }

    return new Response(encodeJsonStringSync(state))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(FindingRelatedWork, {
    props: { workspaceId: 'ws-1', canChange },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, requests }
}

const emptyDisclosure: EmbedderDisclosure = {
  sourceKinds: ['decision', 'memory', 'task'],
  searchQueriesSent: false,
  runners: [],
  optOutNote: EmbedderOptOutDisclosure
}

describe('Settings › Finding related work', () => {
  test('renders none with no provider, endpoint, key, or model text inputs', async () => {
    const { wrapper } = await mountSection({
      selected: null,
      spaces: [],
      disclosure: emptyDisclosure,
      optedOutPrivateTeams: []
    })

    expect(wrapper.text()).toContain('Finding related work')
    expect(wrapper.text()).toContain('none')
    expect(wrapper.text()).toContain("No Embedder spaces have been reported by this Workspace's Runners yet.")
    expect(wrapper.text()).toContain('decision, memory, task')
    expect(wrapper.text()).toContain(EmbedderOptOutDisclosure)
    expect(wrapper.findAll('input[type="text"], input[type="url"], input[type="password"], textarea')).toHaveLength(0)
  })

  test('renders an online space with its Runners, online count, and routes', async () => {
    const { wrapper } = await mountSection({
      selected: {
        embedderId: 'emb-1',
        spaceKey: onlineSpaceKey,
        model: onlineSpace.model,
        revision: onlineSpace.revision,
        dimensions: onlineSpace.dimensions,
        state: 'backfilling',
        onlineRunnerCount: 1,
        runnerStatus: 'online',
        savedBy: 'user-1',
        savedAt: '2026-12-30T12:00:00.000Z'
      },
      spaces: [onlineSpace],
      disclosure: {
        sourceKinds: ['decision', 'memory', 'task'],
        searchQueriesSent: true,
        runners: onlineSpace.runners,
        optOutNote: EmbedderOptOutDisclosure
      },
      optedOutPrivateTeams: [{ teamId: 'team-secret', teamName: 'Secret Team', teamKey: 'SEC' }]
    })

    expect(wrapper.text()).toContain('nomic-embed-text')
    expect(wrapper.text()).toContain('sha256:online')
    expect(wrapper.text()).toContain('backfilling')
    expect(wrapper.text()).toContain('1 of 2 Runners online')
    expect(wrapper.text()).toContain('alpha-runner (online)')
    expect(wrapper.text()).toContain('beta-runner (offline)')
    expect(wrapper.text()).toContain("on the Runner's host")
    expect(wrapper.text()).toContain('sent to embed.internal')
    expect(wrapper.text()).toContain('Text people type into search is sent to embed the query.')
    expect(wrapper.text()).toContain('Secret Team (SEC)')
    expect(wrapper.text()).toContain(EmbedderOptOutDisclosure)
  })

  test('renders an offline space as "no Runner online" and allows selecting and saving it', async () => {
    const { wrapper, requests } = await mountSection({
      selected: null,
      spaces: [onlineSpace, offlineSpace],
      disclosure: emptyDisclosure,
      optedOutPrivateTeams: []
    })

    expect(wrapper.text()).toContain('no Runner online')
    expect(wrapper.text()).toContain('offline-runner (offline)')

    const radio = wrapper.get(`input[type="radio"][value="${offlineSpaceKey}"]`)
    await radio.setValue(true)
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    expect(requests.filter(req => req.method === 'PUT')).toEqual([
      { method: 'PUT', path: '/v1/workspaces/ws-1/embedder', body: { spaceKey: offlineSpaceKey } }
    ])
    expect(wrapper.text()).toContain('no Runner online')
    expect(wrapper.text()).toContain('backfilling')
  })

  test('is read-only for members who are not owner or admin', async () => {
    const { wrapper } = await mountSection(
      { selected: null, spaces: [onlineSpace], disclosure: emptyDisclosure, optedOutPrivateTeams: [] },
      false
    )

    expect(wrapper.text()).toContain('Only Workspace owners and admins can change this setting.')
    expect(wrapper.find('button[type="submit"]').exists()).toBe(false)
    expect(wrapper.get(`input[type="radio"][value="${onlineSpaceKey}"]`).attributes('disabled')).toBeDefined()
  })
})
