import type { QuotaView, Runner } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import RunnersPage from './runners.vue'

const runner: Runner = {
  id: 'runner-1',
  workspaceId: 'ws-1',
  agentIdentityId: 'identity-1',
  ownership: { kind: 'workspace', teamAccess: 'all' },
  teamGrantIds: [],
  name: 'build-1',
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  container: false,
  automaticUpdates: true,
  capabilities: {
    harnesses: ['codex'],
    configWriters: [],
    sandboxBackends: [],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  },
  labels: [],
  lastHeartbeatAt: '2027-01-02T11:59:30.000Z',
  createdAt: '2027-01-01T00:00:00.000Z',
  updatedAt: '2027-01-02T11:59:30.000Z'
}

const quotaView: QuotaView = {
  workspaceId: 'ws-1',
  accountGrouping: 'per Runner',
  accountIdentity: 'unavailable',
  items: [
    {
      runnerId: 'runner-1',
      runnerName: 'build-1',
      harness: 'codex',
      model: 'gpt-5-codex',
      account: { label: 'per Runner', identity: 'unavailable' },
      currentHold: {
        harness: 'codex',
        model: 'gpt-5-codex',
        reason: 'out_of_quota',
        until: '2027-01-09T12:00:00.000Z',
        quotaResetsAt: '2027-01-09T12:00:00.000Z'
      },
      recentResets: [
        {
          id: 'hre-2',
          runnerId: 'runner-1',
          harness: 'codex',
          model: 'gpt-5-codex',
          reason: 'out_of_quota',
          reportedResetAt: '2027-01-09T12:00:00.000Z',
          reportedAt: '2027-01-02T11:00:00.000Z',
          attemptId: 'att-2'
        },
        {
          id: 'hre-1',
          runnerId: 'runner-1',
          harness: 'codex',
          model: 'gpt-5-codex',
          reason: 'out_of_quota',
          reportedResetAt: '2027-01-02T12:00:00.000Z',
          reportedAt: '2026-12-26T11:00:00.000Z',
          attemptId: 'att-1'
        }
      ],
      estimatedWindow: {
        lengthMs: 7 * 24 * 60 * 60 * 1000,
        label: 'estimated',
        gapCount: 1
      },
      usageSinceLastReset: {
        inputTokens: 100,
        outputTokens: 50,
        cachedTokens: 25,
        totalTokens: 175,
        priceUsd: 0.42,
        pricedAttempts: 1,
        unpricedAttempts: 1,
        attemptCount: 2
      }
    }
  ]
}

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: 'user-1', name: 'Ada', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useTeamDirectoryQuery', () => () => ({
  data: ref([{ id: 'team-1', name: 'Kitman' }]),
  hasMore: ref(false)
}))

mockNuxtImport('useRunnerOperationsQuery', () => () => ({
  data: ref({ items: [runner] }),
  isPending: ref(false),
  isError: ref(false),
  refetch: () => Promise.resolve()
}))

mockNuxtImport('useRunnerActivityQuery', () => () => ({
  data: ref(undefined),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useQuotaViewQuery', () => () => ({
  data: ref(quotaView),
  isPending: ref(false),
  isError: ref(false),
  error: ref(null),
  refetch: () => Promise.resolve()
}))

mockNuxtImport('useRunScopeLive', () => () => undefined)

let mounted: VueWrapper | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

describe('Runners page Quota section (AC4)', () => {
  test('lists holds with their ends, per Runner account label, and estimates labelled estimated', async () => {
    mounted = await mountSuspended(RunnersPage, {
      route: '/runners',
      global: { stubs: { RunnerPanel: true } }
    })
    await flushPromises()

    const section = mounted.get('section[aria-labelledby="runners-quota-heading"]')
    const text = section.text()

    expect(text).toContain('Quota')
    expect(text).toContain('per Runner')
    expect(text).toContain('unavailable')
    expect(text).toContain('gpt-5-codex')
    expect(text).toContain('out of quota until')
    expect(text).toContain('7d estimated')
    expect(text).toContain('175 tokens')
    expect(text).toContain('$0.4200')
    expect(text).toContain('1 unpriced')
    expect(text.toLowerCase()).not.toContain('cost')
  })
})
