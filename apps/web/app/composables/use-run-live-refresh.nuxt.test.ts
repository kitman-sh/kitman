import type { LiveSubscribeInput } from '@kitman/core'
import type { LiveEventSink } from '@kitman/live'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { expect, test, vi } from 'vitest'
import { useScopeLive } from './use-run-live-refresh'

const { sinks } = vi.hoisted(() => ({ sinks: new Array<LiveEventSink>() }))

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(true),
  subscribe: async (_input: LiveSubscribeInput, sink: LiveEventSink) => {
    sinks.push(sink)

    return { close: async () => undefined }
  }
}))

test('a page reads again when its subscription missed something', async () => {
  const read: string[] = []

  const follow = (attached?: () => void) =>
    useScopeLive({
      workspaceId: ref('ws-1'),
      scope: () => ({ kind: 'workspace', workspaceId: 'ws-1' }),
      changed: () => false,
      refresh: events => void read.push(`refresh ${events.length}`),
      ...(attached === undefined ? undefined : { attached })
    })

  const mounted = await mountSuspended({
    setup: () => {
      follow()
      follow(() => void read.push('attached'))

      return () => null
    }
  })

  await flushPromises()
  read.length = 0

  for (const sink of sinks) await sink.reset?.()
  expect(read).toEqual(['refresh 0', 'attached'])
  mounted.unmount()
})
