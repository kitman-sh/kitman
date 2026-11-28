import { LiveEventTypes, type LiveEvent } from '@kitman/core'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { liveInvalidationSink, scopeKey } from './live-invalidation'

const event = (keys?: string[]): LiveEvent => ({
  id: 'event-1',
  specversion: '1.0',
  type: LiveEventTypes.TaskUpdated,
  source: '/workspaces/ws-1/tasks/task-1',
  time: '2026-10-14T10:00:00.000Z',
  datacontenttype: 'application/json',
  workspaceid: 'ws-1',
  ...(keys === undefined ? undefined : { keys }),
  data: {}
})

describe('the live invalidation bridge', () => {
  beforeEach(() => vi.useFakeTimers())

  afterEach(() => vi.useRealTimers())

  const bridge = () => {
    const invalidated: (readonly string[])[] = []

    const sink = liveInvalidationSink({
      scope: { kind: 'workspace', workspaceId: 'ws-1' },
      invalidate: keys => void invalidated.push(keys)
    })

    return { sink, invalidated }
  }

  test("invalidates each event's keys", async () => {
    const { sink, invalidated } = bridge()

    await sink.deliver(event(['task:task-1', 'team:team-1:tasks']))
    await vi.runAllTimersAsync()

    expect(invalidated).toEqual([['task:task-1', 'team:team-1:tasks']])
  })

  test('coalesces a burst of events into one invalidation per key', async () => {
    const { sink, invalidated } = bridge()

    await sink.deliver(event(['task:task-1', 'team:team-1:tasks']))
    await sink.deliverBatch([event(['task:task-2', 'team:team-1:tasks']), event(['task:task-1'])])
    await vi.advanceTimersByTimeAsync(20)
    await sink.deliver(event(['user:ada:tasks']))

    expect(invalidated).toEqual([])

    await vi.runAllTimersAsync()

    expect(invalidated).toEqual([['task:task-1', 'team:team-1:tasks', 'task:task-2', 'user:ada:tasks']])
  })

  test('ignores events that carry no keys', async () => {
    const { sink, invalidated } = bridge()

    await sink.deliver(event())
    await sink.ping({ sentAt: '2026-10-14T10:00:00.000Z' })
    await vi.runAllTimersAsync()

    expect(invalidated).toEqual([])
  })

  test('invalidates every key of the scope when delivery restarts because its cursor could not be resumed', async () => {
    const { sink, invalidated } = bridge()

    await sink.reset()
    await vi.runAllTimersAsync()

    expect(invalidated).toEqual([['workspace:ws-1']])
  })

  test('names one key for everything a scope delivers', () => {
    expect(scopeKey({ kind: 'workspace', workspaceId: 'ws-1' })).toBe('workspace:ws-1')
    expect(scopeKey({ kind: 'team', workspaceId: 'ws-1', teamId: 'team-1' })).toBe('team:team-1')
  })
})
