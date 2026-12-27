import type { LiveSubscribeInput } from '@kitman/core'
import type { LiveEventSink } from '@kitman/live'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { expect, test, vi } from 'vitest'
import { useRefetchInTurn, useScopeLive } from './use-run-live-refresh'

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

test('a query shows every answer, and begins once more however many changes came meanwhile', async () => {
  const began: { readonly finish: () => void; readonly signal: AbortSignal }[] = []
  let changes = 0
  let refetch = async () => {}

  const mounted = await mountSuspended({
    setup: () => {
      const refetchInTurn = useRefetchInTurn()
      const queryKey = ['kitman', 'run', 'run-1', 'overview']

      const query = useQuery({
        queryKey,
        queryFn: ({ signal }) => {
          const { promise, resolve } = Promise.withResolvers<number>()
          const seen = changes
          began.push({ finish: () => resolve(seen), signal })

          return promise
        }
      })

      refetch = () => refetchInTurn({ queryKey })

      return () => `${query.data.value ?? 'nothing'}`
    }
  })

  await vi.waitFor(() => expect(began).toHaveLength(1))

  for (const [index, shown] of ['0', '3', '6'].entries()) {
    for (let change = 0; change < 3; change += 1) {
      changes += 1
      void refetch()
    }

    began[index]?.finish()
    await vi.waitFor(() => expect(began).toHaveLength(index + 2))
    await vi.waitFor(() => expect(mounted.text()).toBe(shown))
  }

  began[3]?.finish()
  await vi.waitFor(() => expect(mounted.text()).toBe('9'))

  expect(began.map(({ signal }) => signal.aborted)).toEqual([false, false, false, false])
  mounted.unmount()
})
