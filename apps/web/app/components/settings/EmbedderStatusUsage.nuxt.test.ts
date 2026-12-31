import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { WorkspaceEmbedderStatus, WorkspaceEmbedderUsage } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import EmbedderStatusUsage from './EmbedderStatusUsage.vue'

enableAutoUnmount(afterEach)

const statusFixture: WorkspaceEmbedderStatus = {
  active: {
    embedderId: 'emb-active',
    spaceKey: 'a'.repeat(64),
    model: 'nomic-embed-text',
    revision: 'v1.5',
    dimensions: 768,
    state: 'active',
    onlineRunnerCount: 1,
    runnerOnline: true,
    runnerStatus: 'online',
    counts: { pending: 2, active: 5, stale: 1, failed: 1, total: 9 },
    byKind: [
      { sourceType: 'memory', pending: 0, active: 2, stale: 1, failed: 0, total: 3 },
      { sourceType: 'task', pending: 2, active: 3, stale: 0, failed: 1, total: 6 }
    ],
    enumerations: [
      { kind: 'memory', status: 'completed', completed: true, completedAt: '2026-12-30T10:00:00.000Z' },
      { kind: 'task', status: 'in_progress', completed: false, completedAt: null }
    ]
  },
  backfilling: {
    embedderId: 'emb-backfill',
    spaceKey: 'b'.repeat(64),
    model: 'bge-large-en',
    revision: 'v1.5',
    dimensions: 1024,
    state: 'backfilling',
    onlineRunnerCount: 0,
    runnerOnline: false,
    runnerStatus: 'no_runner_online',
    counts: { pending: 4, active: 1, stale: 0, failed: 0, total: 5 },
    byKind: [{ sourceType: 'task', pending: 4, active: 1, stale: 0, failed: 0, total: 5 }],
    enumerations: [{ kind: 'task', status: 'pending', completed: false, completedAt: null }]
  },
  onlineRunnerCount: 1,
  runnerOnline: true,
  runnerStatus: 'online'
}

const usageFixture: WorkspaceEmbedderUsage = {
  since: null,
  rows: [
    { day: '2026-12-20', purpose: 'index', requests: 15, inputTokens: 2200, unreportedRequests: 3, cost: 'unknown' },
    { day: '2026-12-20', purpose: 'query', requests: 3, inputTokens: 120, unreportedRequests: 0, cost: 'unknown' }
  ],
  totals: { requests: 18, inputTokens: 2320, unreportedRequests: 3, cost: 'unknown' }
}

const mountSection = async (status: WorkspaceEmbedderStatus, usage: WorkspaceEmbedderUsage) => {
  const requests: string[] = []

  const fetchFake = async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input)
    requests.push(`${url.pathname}${url.search}`)

    if (url.pathname.endsWith('/embedder/status')) {
      return new Response(encodeJsonStringSync(status))
    }

    if (url.pathname.endsWith('/embedder/usage')) {
      const since = url.searchParams.get('since')
      const rows = since === null ? usage.rows : usage.rows.filter(row => row.day >= since)

      return new Response(
        encodeJsonStringSync({
          since,
          rows,
          totals: {
            requests: rows.reduce((sum, row) => sum + row.requests, 0),
            inputTokens: rows.reduce((sum, row) => sum + row.inputTokens, 0),
            unreportedRequests: rows.reduce((sum, row) => sum + row.unreportedRequests, 0),
            cost: 'unknown'
          }
        })
      )
    }

    return new Response('{}', { status: 404 })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(EmbedderStatusUsage, {
    props: { workspaceId: 'ws-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, requests }
}

describe('Settings › Embedding status & usage', () => {
  test('shows active and backfilling Embedders, counts, enumerations, online Runner badges, and usage with cost unknown', async () => {
    const { wrapper, requests } = await mountSection(statusFixture, usageFixture)

    expect(requests).toContain('/v1/workspaces/ws-1/embedder/status')
    expect(requests).toContain('/v1/workspaces/ws-1/embedder/usage')

    const text = wrapper.text()
    expect(text).toContain('Active Embedder: nomic-embed-text')
    expect(text).toContain('Backfilling Embedder: bge-large-en')
    expect(text).toContain('1 Runner online')
    expect(text).toContain('no Runner online')
    expect(text).toContain('memory')
    expect(text).toContain('task')
    expect(text).toContain('completed')
    expect(text).toContain('in_progress')
    expect(text).toContain('2026-12-20')
    expect(text).toContain('2,200')
    expect(text).toContain('2,320')
    expect(text).toContain('unknown')
    expect(text).not.toContain('$')

    const sinceInput = wrapper.find('input[type="date"]')
    await sinceInput.setValue('2026-12-25')
    await flushPromises()

    expect(requests).toContain('/v1/workspaces/ws-1/embedder/usage?since=2026-12-25')
    expect(wrapper.text()).toContain('No embedding usage recorded for this range.')
  })

  test('shows no Runner online when no active or backfilling Embedder exists', async () => {
    const { wrapper } = await mountSection(
      {
        active: null,
        backfilling: null,
        onlineRunnerCount: 0,
        runnerOnline: false,
        runnerStatus: 'no_runner_online'
      },
      { since: null, rows: [], totals: { requests: 0, inputTokens: 0, unreportedRequests: 0, cost: 'unknown' } }
    )

    expect(wrapper.text()).toContain('no Runner online')
    expect(wrapper.text()).toContain('No active or backfilling Embedder is configured for this Workspace.')
    expect(wrapper.text()).toContain('No embedding usage recorded for this range.')
    expect(wrapper.text()).toContain('unknown')
  })
})
