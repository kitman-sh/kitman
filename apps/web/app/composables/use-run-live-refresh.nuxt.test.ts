import { useAtomValue } from '@effect/atom-vue'
import type { LiveSubscribeInput } from '@kitman/core'
import type { LiveEventSink } from '@kitman/live'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import * as Effect from 'effect/Effect'
import { describe, expect, test, vi } from 'vitest'
import { forgetUnheld } from '~~/test/forget-unheld'
import { kitmanRuntime, readValue, readView } from '~/utils/kitman-atoms'
import { useReadInTurn, useRefetchInTurn, useScopeLive } from './use-run-live-refresh'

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

/** A page whose read brings the changes there were when it began, once the test lets it finish. */
const mountPage = async (
  follow: (read: (signal: AbortSignal) => Promise<number>) => {
    readonly shown: () => number | undefined
    readonly refresh: () => void
  }
) => {
  const began: { readonly finish: () => void; readonly signal: AbortSignal }[] = []
  let changes = 0
  let refresh = () => {}

  const mounted = await mountSuspended({
    setup: () => {
      const page = follow(signal => {
        const { promise, resolve } = Promise.withResolvers<number>()
        const seen = changes
        began.push({ finish: () => resolve(seen), signal })

        return promise
      })

      refresh = page.refresh

      return () => `${page.shown() ?? 'nothing'}`
    }
  })

  await vi.waitFor(() => expect(began).toHaveLength(1))

  return {
    began,
    change: () => {
      changes += 1
      refresh()
    },
    mounted
  }
}

describe.each([
  [
    'an atom',
    () =>
      mountPage(read => {
        const atom = kitmanRuntime.atom(Effect.promise(read))
        const value = useAtomValue(() => atom)

        return { shown: () => readValue(readView(value.value)), refresh: useReadInTurn(() => atom) }
      })
  ],
  [
    'a query',
    () =>
      mountPage(read => {
        const queryKey = ['kitman', 'run', crypto.randomUUID(), 'overview']
        const query = useQuery({ queryKey, queryFn: ({ signal }) => read(signal) })
        const refetchInTurn = useRefetchInTurn()

        return { shown: () => query.data.value, refresh: () => void refetchInTurn({ queryKey }) }
      })
  ]
])('a page with %s', (_, mount) => {
  test('shows every answer, and reads once more however many changes came meanwhile', async () => {
    const { began, change, mounted } = await mount()

    for (const [index, shown] of ['0', '3', '6'].entries()) {
      for (let count = 0; count < 3; count += 1) change()

      began[index]?.finish()
      await vi.waitFor(() => expect(began).toHaveLength(index + 2))
      await vi.waitFor(() => expect(mounted.text()).toBe(shown))
    }

    began[3]?.finish()
    await vi.waitFor(() => expect(mounted.text()).toBe('9'))

    expect(began.map(({ signal }) => signal.aborted)).toEqual([false, false, false, false])
    mounted.unmount()
  })

  test('stops reading when it closes, also when a change came meanwhile', async () => {
    const { began, change, mounted } = await mount()

    change()
    await flushPromises()
    mounted.unmount()
    await forgetUnheld()

    expect(began.map(({ signal }) => signal.aborted)).toEqual([true])
  })
})
