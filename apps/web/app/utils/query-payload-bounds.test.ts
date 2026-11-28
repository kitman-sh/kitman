import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import {
  applyQueryPayloadBounds,
  filterDehydratedQueries,
  prepareQueryClientForSsr,
  utf8ByteLength,
  withinPayloadBound,
  type SsrQueryState
} from './query-payload-bounds'

describe('dehydrated query payload bounds', () => {
  test('measures UTF-8 bytes rather than JavaScript character count', () => {
    expect(utf8ByteLength('é')).toBe(4)
    expect(utf8ByteLength('😀')).toBe(6)
  })

  test('filters payload state to the query class being measured', () => {
    const state = {
      queries: [
        { queryKey: ['kitman', 'scope-directory', 'workspaces', []], state: { data: 'shell' } },
        { queryKey: ['kitman', 'dashboard', 'overview', 'workspace-1', 'team-1'], state: { data: 'route' } }
      ],
      mutations: []
    }

    expect(filterDehydratedQueries(state, query => query.queryKey[1] === 'dashboard')).toEqual({
      queries: [state.queries[1]],
      mutations: []
    })
  })

  test('reports whether a filtered dehydrated state fits its byte bound', () => {
    expect(withinPayloadBound({ text: '😀' }, 4)).toBe(false)
    expect(withinPayloadBound({ text: '😀' }, 20)).toBe(true)
  })

  test('removes an oversized query class from the actual dehydrated state', () => {
    const state = {
      queries: [
        { queryKey: ['kitman', 'scope-directory', 'workspaces', []], state: { data: 'shell'.repeat(20) } },
        { queryKey: ['kitman', 'dashboard', 'overview', 'workspace-1', 'team-1'], state: { data: 'route' } }
      ],
      mutations: []
    }

    const result = applyQueryPayloadBounds(state, {
      appShellMaximumBytes: 64,
      routePrimaryMaximumBytes: 2_000
    })

    expect(result.appShellExceeded).toBe(true)
    expect(result.routePrimaryExceeded).toBe(false)
    expect(result.state.queries).toEqual([state.queries[1]])
  })

  test('bounds route-primary data independently from the app shell', () => {
    const state = {
      queries: [
        { queryKey: ['kitman', 'scope-directory', 'workspaces', []], state: { data: 'shell' } },
        { queryKey: ['kitman', 'tasks', 'task-1', 'detail'], state: { data: 'route'.repeat(20) } }
      ],
      mutations: []
    }

    const result = applyQueryPayloadBounds(state, {
      appShellMaximumBytes: 2_000,
      routePrimaryMaximumBytes: 64
    })

    expect(result.appShellExceeded).toBe(false)
    expect(result.routePrimaryExceeded).toBe(true)
    expect(result.state.queries).toEqual([state.queries[0]])
  })

  test('resets oversized successful queries to a stable SSR pending state', () => {
    let state: SsrQueryState = {
      data: { payload: 'x'.repeat(200) },
      dataUpdatedAt: Date.now(),
      dataUpdateCount: 1,
      error: null,
      errorUpdatedAt: 0,
      errorUpdateCount: 0,
      fetchFailureCount: 0,
      fetchFailureReason: null,
      fetchStatus: 'idle',
      status: 'success'
    }

    const queryClient = {
      getQueryCache: () => ({
        getAll: () => [
          {
            queryHash: 'dashboard',
            queryKey: ['kitman', 'dashboard', 'overview', 'workspace-1', 'team-1'],
            get state() {
              return state
            },
            setState(nextState: SsrQueryState) {
              state = nextState
            }
          }
        ]
      })
    }

    const result = prepareQueryClientForSsr(queryClient, { routePrimaryMaximumBytes: 64 })

    expect(result.routePrimaryExceeded).toBe(true)
    expect(state).toMatchObject({ data: undefined, status: 'pending', fetchStatus: 'idle' })
    expect(result.state.queries).toEqual([])
  })

  test('leaves gcTime to its defaults, so a server render frees its query cache with its request', () => {
    // A set gcTime replaces the server's default of Infinity with timers that keep each request's cache that long.
    const nuxtConfig = readFileSync(new URL('../../nuxt.config.ts', import.meta.url), 'utf8')

    expect(nuxtConfig).not.toMatch(/gcTime:/)
  })
})
