import { AtomRegistry } from '@effect/atom-vue'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Cause from 'effect/Cause'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  failureMessage,
  kitmanRuntime,
  kitmanRuntimeLayer,
  kitmanServerApiLayer,
  queryReadView,
  readView,
  withApi
} from './kitman-atoms'

const clientError = (fields: { status?: number; responseMessage?: string }) =>
  Cause.fail(new KitmanClientError({ operation: 'getTask', message: 'Request failed', ...fields }))

describe('failureMessage', () => {
  test('hides the API text of a server error', () => {
    const message = failureMessage(clientError({ status: 500, responseMessage: 'pg: relation missing' }))

    expect(message).not.toContain('pg: relation missing')
    expect(message).toBe('Kitman is having trouble right now. Try again in a moment.')
  })

  test('shows the API text of a client error', () => {
    expect(failureMessage(clientError({ status: 403, responseMessage: 'Workspace admin required.' }))).toBe(
      'Workspace admin required.'
    )
  })

  test.each([
    [403, 'You don’t have access to do that.'],
    [409, 'This changed since you loaded it. Refresh and try again.']
  ])('names a %i without API text in plain words', (status, words) => {
    expect(failureMessage(clientError({ status }))).toBe(words)
  })

  test.each([
    ['a client error with no status', clientError({})],
    ['a non-client error', Cause.fail(new Error('boom'))]
  ])('reads %s as unreachable', (_, cause) => {
    expect(failureMessage(cause)).toBe('Couldn’t reach Kitman. Check your connection and try again.')
  })
})

describe('queryReadView', () => {
  const failed = new Error('The Run could not be read')

  test('tells a failed first read from one still loading, and keeps the last value when reading again fails', () => {
    expect(queryReadView({ data: undefined, error: null, isFetching: true })).toEqual({ state: 'loading' })
    expect(queryReadView({ data: undefined, error: failed, isFetching: false })).toEqual({
      state: 'failed',
      message: 'The Run could not be read'
    })
    expect(queryReadView({ data: [], error: failed, isFetching: false })).toEqual({
      state: 'stale',
      value: [],
      message: 'The Run could not be read'
    })
    expect(queryReadView({ data: [], error: null, isFetching: true })).toEqual({
      state: 'ready',
      value: [],
      refreshing: true
    })
  })
})

describe('kitmanServerApiLayer', () => {
  afterEach(() => vi.unstubAllGlobals())

  test('keeps atom reads in loading without firing unauthenticated fetches and disposes cleanly', async () => {
    const fetchSpy = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchSpy)

    const sampleAtom = kitmanRuntime.atom(withApi(api => api.listTeams('ws-1')))

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanServerApiLayer)]]
    })

    const observed: ReturnType<typeof readView>[] = []

    const unsubscribe = registry.subscribe(
      sampleAtom,
      result => {
        observed.push(readView(result))
      },
      { immediate: true }
    )

    await Promise.resolve()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(observed).toEqual([{ state: 'loading' }])

    unsubscribe()
    registry.dispose()
  })
})
