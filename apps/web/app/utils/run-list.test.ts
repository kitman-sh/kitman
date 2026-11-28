import type { RunListItem } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  isRunListChange,
  miniGraphLabel,
  runFilterOf,
  runFilterQuery,
  runFilters,
  runListOptions,
  runLoopOf,
  runListRow
} from './run-list'

const at = (minute: number) => new Date(Date.UTC(2026, 9, 9, 10, minute)).toISOString()

describe('Run filters', () => {
  test.each([
    [{}, 'all', { filter: undefined }, {}],
    [{ filter: 'needs-you' }, 'needs-you', { filter: 'needs-you' }, { states: ['needs_you'] }],
    [{ filter: 'running' }, 'running', { filter: 'running' }, { states: ['queued', 'running'] }],
    [{ filter: 'blocked-failed' }, 'blocked-failed', { filter: 'blocked-failed' }, { states: ['blocked', 'failed'] }],
    [{ filter: 'done' }, 'done', { filter: 'done' }, { states: ['succeeded', 'partial', 'stopped'] }]
  ] as const)('%o reads as %s, writes back as %o and reads %o', (query, filter, written, options) => {
    expect(runFilterOf(query)).toBe(filter)
    expect(runFilterQuery(filter)).toEqual(written)
    expect(runListOptions(filter, '')).toEqual(options)
  })

  test('reads All for an unknown or repeated filter', () => {
    expect(runFilterOf({ filter: 'sideways' })).toBe('all')
    expect(runFilterOf({ filter: ['done', 'running'] })).toBe('done')
  })

  test('narrows to the selected Team when there is one', () => {
    expect(runListOptions('all', 'team-1')).toEqual({ teamId: 'team-1' })
    expect(runListOptions('done', 'team-1')).toEqual({
      states: ['succeeded', 'partial', 'stopped'],
      teamId: 'team-1'
    })
  })

  test('narrows to the Loop a link names', () => {
    expect(runLoopOf({ loop: 'build' })).toBe('build')
    expect(runLoopOf({})).toBe('')
    expect(runListOptions('done', '', 'build')).toEqual({ states: ['succeeded', 'partial', 'stopped'], loop: 'build' })
    expect(runListOptions('all', 'team-1', '')).toEqual({ teamId: 'team-1' })
  })

  test('offers every filter in the order the page shows them', () => {
    expect(runFilters.map(filter => filter.label)).toEqual(['All', 'Needs you', 'Running', 'Blocked or failed', 'Done'])
  })
})

describe('miniGraphLabel', () => {
  test('names each column’s state in order', () => {
    expect(miniGraphLabel(['succeeded', 'succeeded', 'failed', 'queued', 'queued'])).toBe(
      '5 columns: succeeded, succeeded, failed, queued, queued'
    )
    expect(miniGraphLabel(['needs_you'])).toBe('1 column: needs you')
  })

  test('says so when the Run has no Steps yet', () => {
    expect(miniGraphLabel([])).toBe('No Steps yet')
  })
})

describe('isRunListChange', () => {
  const event = (type: string) => ({ type, data: { runId: 'run-1' } })

  test.each([
    ['dev.kitman.run.created.v1', true],
    ['dev.kitman.run.status.changed.v1', true],
    ['dev.kitman.run.step.changed.v1', true],
    ['dev.kitman.runner.status.changed.v1', true],
    ['dev.kitman.runner_replica.status.changed.v1', true],
    ['dev.kitman.runner.replica.heartbeat.recorded.v1', true],
    ['dev.kitman.runner.work_unit.lease.changed.v1', false],
    ['dev.kitman.task.updated.v1', false],
    ['dev.kitman.run.message.created.v1', false]
  ])('%s refetches: %s', (type, refetches) => {
    expect(isRunListChange(event(type))).toBe(refetches)
  })
})

describe('runListRow', () => {
  const item: RunListItem = {
    run: {
      id: 'run-1',
      workspaceId: 'workspace-1',
      loopId: 'loop-1',
      resourceVersion: 1,
      status: 'failed',
      trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at(0), metadata: {} },
      state: { stepStates: [], resultMetadata: {} },
      createdAt: at(0),
      startedAt: at(2),
      completedAt: at(20),
      updatedAt: at(20)
    },
    loop: { id: 'loop-1', title: 'Build' },
    task: { id: 'task-1', key: 'KIT-131', title: 'Fix the flaky heartbeat test' },
    display: { state: 'failed', retried: true, summary: 'verify:1: test failed' },
    miniGraph: ['succeeded', 'failed']
  }

  test('leads a Run of a Task with the Task, and says what happened and how long it took', () => {
    expect(runListRow(item, new Date(at(30)))).toMatchObject({
      id: 'run-1',
      to: '/runs/run-1',
      key: 'KIT-131',
      title: 'Fix the flaky heartbeat test',
      loop: 'Build',
      status: { label: 'Failed', role: 'failed', name: 'Run of KIT-131: Failed' },
      retried: true,
      whatNow: 'verify:1: test failed',
      startedAt: at(2),
      duration: '18m',
      miniGraph: ['succeeded', 'failed']
    })
  })

  test('leads a Run with no Task with its Loop, timed from when it was made until now while unstarted', () => {
    const { task: _task, ...withoutTask } = item
    const { startedAt: _startedAt, completedAt: _completedAt, ...unstarted } = item.run

    const row = runListRow(
      {
        ...withoutTask,
        run: { ...unstarted, status: 'pending' },
        display: { state: 'queued', retried: false }
      },
      new Date(at(3))
    )

    expect(row).toMatchObject({
      title: 'Build',
      status: { name: 'Run of Build: Queued' },
      startedAt: at(0),
      duration: '3m'
    })
    expect(row.key).toBeUndefined()
    expect(row.whatNow).toBeUndefined()
    expect(
      runListRow(
        { ...item, display: { state: 'partial', retried: false, summary: `f1:\n${'x'.repeat(2_000)}` } },
        new Date(at(30))
      ).whatNow
    ).toMatch(/^f1: x+…$/)
  })
})
