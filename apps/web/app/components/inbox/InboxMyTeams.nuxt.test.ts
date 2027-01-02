import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { MyTeams } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import InboxMyTeams from './InboxMyTeams.vue'

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(false),
  subscribe: async () => ({ close: async () => undefined })
}))

const runId = '01a1cb76-2f3e-7c1a-9b4d-5e6f7a8b9c0d'

// A Run with no Task, stopped by a person: `stop` records its default reason, 'Stopped', as the failure summary.
const myTeams: MyTeams = {
  needsYou: [
    {
      id: `run:${runId}`,
      runs: [
        {
          id: runId,
          workspaceId: 'ws-1',
          loopId: 'mission-update',
          resourceVersion: 1,
          status: 'canceled',
          failureSummary: 'Stopped',
          trigger: {
            event: 'manual.requested',
            eventId: 'event-1',
            occurredAt: '2026-11-14T00:00:00.000Z',
            metadata: {}
          },
          state: { stepStates: [], resultMetadata: {} },
          createdAt: '2026-11-14T00:00:00.000Z',
          updatedAt: '2026-11-14T00:00:00.000Z',
          display: { state: 'stopped', retried: false },
          projectedStatus: shownRunStatus('stopped')
        }
      ],
      questions: [],
      changeRequests: [],
      proposals: [],
      updatedAt: '2026-11-14T00:00:00.000Z'
    }
  ],
  waitingOnYou: [],
  working: [],
  finished: []
}

const mountMyTeams = async () => {
  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)

    if (new URL(request.url).pathname.endsWith('/inbox/my-teams'))
      return new Response(encodeUnknownJsonStringSync(myTeams))

    return new Response('{}', { status: 404 })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(InboxMyTeams, {
    props: { workspaceId: 'ws-1', userId: 'user-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

describe('Inbox My Teams (KIT-347)', () => {
  test('titles a Run with no Task readably, shows its status once and collapses empty sections', async () => {
    const wrapper = await mountMyTeams()
    const card = wrapper.find('article')

    expect(card.exists()).toBe(true)
    expect.soft(card.find('strong').text()).not.toContain(runId)
    expect.soft(card.find('strong').text()).toBe('Run of Mission update')
    expect.soft(card.find('li a').text()).toBe('Mission update')
    expect
      .soft(
        card
          .find('li')
          .text()
          .match(/Stopped/g)
      )
      .toHaveLength(1)
    expect
      .soft(wrapper.findAll('section').map(section => section.find('h2').text()))
      .toEqual([expect.stringContaining('Needs you')])

    wrapper.unmount()
  })
})
