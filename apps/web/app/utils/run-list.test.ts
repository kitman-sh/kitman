import type { RunListItem } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { describe, expect, test } from 'vitest'
import {
  isRunListChange,
  miniGraphLabel,
  runFilterOf,
  runFilterQuery,
  runFilters,
  runListOptions,
  runListScopeOf,
  runListScopeQuery,
  runLoopOf,
  listedFailure,
  runListRow,
  runScopeKey,
  runScopeOfKey,
  anyChoice,
  runLoopChoices,
  scopeChoices,
  stepsSummary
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
    expect(runListOptions({ filter })).toEqual(options)
  })

  test('reads All for an unknown or repeated filter', () => {
    expect(runFilterOf({ filter: 'sideways' })).toBe('all')
    expect(runFilterOf({ filter: ['done', 'running'] })).toBe('done')
  })

  test('narrows to the selected Team when there is one', () => {
    expect(runListOptions({ filter: 'all', team: 'team-1' })).toEqual({ teamId: 'team-1' })
    expect(runListOptions({ filter: 'done', team: 'team-1' })).toEqual({
      states: ['succeeded', 'partial', 'stopped'],
      teamId: 'team-1'
    })
  })

  test('narrows to the Loop a link names', () => {
    expect(runLoopOf({ loop: 'build' })).toBe('build')
    expect(runLoopOf({})).toBe('')
    expect(runListOptions({ filter: 'done', loop: 'build' })).toEqual({
      states: ['succeeded', 'partial', 'stopped'],
      loop: 'build'
    })
    expect(runListOptions({ filter: 'all', team: 'team-1', loop: '' })).toEqual({ teamId: 'team-1' })
  })

  test('searches for the trimmed words typed, and not for blank ones', () => {
    expect(runListOptions({ filter: 'all', search: '  heartbeat ' })).toEqual({ search: 'heartbeat' })
    expect(runListOptions({ filter: 'all', search: '   ' })).toEqual({})
  })

  test('reads search, Loop, Team and status from the route and writes them back, leaving out what is unset', () => {
    const scope = runListScopeOf({ filter: 'done', loop: 'build', team: 'team-1', q: 'flaky' })

    expect(scope).toEqual({ filter: 'done', loop: 'build', team: 'team-1', search: 'flaky' })
    expect(runListScopeQuery(scope)).toEqual({ filter: 'done', loop: 'build', team: 'team-1', q: 'flaky' })
    expect(runListScopeOf({})).toEqual({ filter: 'all', loop: '', team: '', search: '' })
    expect(runListScopeQuery(runListScopeOf({}))).toEqual({
      filter: undefined,
      loop: undefined,
      team: undefined,
      q: undefined
    })
  })

  test('keys a scope by what narrows it, so equal scopes share one list', () => {
    const scope = { filter: 'running', loop: 'build', team: 'team-1', search: 'a&b=c' } as const

    expect(runScopeOfKey(runScopeKey(scope))).toEqual(scope)
    expect(runScopeKey({ filter: 'all', loop: '', team: '', search: '' })).toBe('')
    expect(runScopeKey({ filter: 'all', loop: '', team: '', search: ' x ' })).toBe(
      runScopeKey({ filter: 'all', loop: '', team: '', search: 'x' })
    )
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

describe('scopeChoices', () => {
  test('offers every one first, then each by title, and keeps a chosen one no longer listed', () => {
    const named = [
      { id: 'review', title: 'Review' },
      { id: 'build', title: 'Build' }
    ]

    expect(scopeChoices('Every Loop', named, 'tidy')).toEqual([
      { label: 'Every Loop', value: anyChoice },
      { label: 'Build', value: 'build' },
      { label: 'Review', value: 'review' },
      { label: 'tidy', value: 'tidy' }
    ])
    expect(scopeChoices('Every Team', named, '')).toHaveLength(3)
    expect(scopeChoices('Every Team', named, 'build')).toHaveLength(3)
  })

  test('offers a Loop listed twice, by two Teams or by a Run shown, once', () => {
    expect(
      scopeChoices(
        'Every Loop',
        [
          { id: 'build', title: 'Build' },
          { id: 'build', title: 'Build' }
        ],
        ''
      )
    ).toEqual([
      { label: 'Every Loop', value: anyChoice },
      { label: 'Build', value: 'build' }
    ])
  })

  test('names an id listed twice by the first title listed for it', () => {
    expect(
      scopeChoices(
        'Every Loop',
        [
          { id: 'build', title: 'Build' },
          { id: 'build', title: 'Build (old)' }
        ],
        ''
      )
    ).toEqual([
      { label: 'Every Loop', value: anyChoice },
      { label: 'Build', value: 'build' }
    ])
  })
})

describe('runLoopChoices', () => {
  const catalogs = [
    { teamId: 'red', loops: [{ id: 'build', title: 'Red build' }] },
    { loops: [{ id: 'build', title: 'Build' }] },
    {
      teamId: 'blue',
      loops: [
        { id: 'build', title: 'Blue build' },
        { id: 'tidy', title: 'Tidy' }
      ]
    }
  ]

  test("lists the Workspace's Loops first, then each Team's", () => {
    expect(runLoopChoices(catalogs, '').map(({ title }) => title)).toEqual(['Build', 'Red build', 'Blue build', 'Tidy'])
  })

  test("lists the chosen Team's Loops first", () => {
    expect(runLoopChoices(catalogs, 'blue').map(({ title }) => title)).toEqual([
      'Blue build',
      'Tidy',
      'Build',
      'Red build'
    ])
  })
})

describe('stepsSummary', () => {
  test('counts the Steps done out of all, then the worst of what went wrong or still goes on, and how many more', () => {
    expect(stepsSummary([...Array.from({ length: 11 }, () => 'succeeded' as const), 'failed', 'queued']).text).toBe(
      '11/13 · 1 failed'
    )
    expect(stepsSummary(['succeeded', 'partial', 'running', 'queued']).text).toBe('2/4 · 1 partial · +1 more')
    expect(stepsSummary(['failed', 'needs_you', 'failed', 'succeeded']).text).toBe('1/4 · 2 failed · +1 more')
    expect(stepsSummary(['failed', ...Array<'running'>(20).fill('running')]).text).toBe('0/21 · 1 failed · +20 more')
    expect(stepsSummary(['succeeded', 'succeeded']).text).toBe('2/2')
    expect(stepsSummary(['queued', 'queued']).text).toBe('0/2')
  })

  test('keeps one line short however many states the Steps are in, and names them all for a screen reader', () => {
    const summary = stepsSummary([
      'failed',
      'needs_you',
      'blocked',
      'stopped',
      'partial',
      'paused',
      'running',
      'queued',
      'succeeded'
    ])

    expect(summary.text).toBe('2/9 · 1 failed · +6 more')
    expect(summary.label).toBe(
      '2 of 9 Steps done, 1 failed, 1 needs you, 1 blocked, 1 stopped, 1 partial, 1 paused, 1 running, 1 queued'
    )
  })

  test('says it in words for a screen reader, and counts each state for the detail', () => {
    const summary = stepsSummary(['succeeded', 'failed', 'queued', 'succeeded'])

    expect(summary.label).toBe('2 of 4 Steps done, 1 failed, 1 queued')
    expect(summary.counts).toEqual([
      { state: 'failed', label: 'Failed', count: 1 },
      { state: 'queued', label: 'Queued', count: 1 },
      { state: 'succeeded', label: 'Succeeded', count: 2 }
    ])
  })

  test('says so when the Run has no Steps yet', () => {
    expect(stepsSummary([])).toEqual({ text: 'No Steps yet', label: 'No Steps yet', counts: [] })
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
    projectedStatus: shownRunStatus('failed'),
    miniGraph: ['succeeded', 'failed'],
    steps: ['succeeded', 'succeeded', 'failed']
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
      loopId: 'loop-1',
      miniGraph: ['succeeded', 'failed'],
      steps: ['succeeded', 'succeeded', 'failed']
    })
  })

  test('leads a Run with no Task with its Loop, and times a queued Run as time in the queue', () => {
    const { task: _task, ...withoutTask } = item
    const { startedAt: _startedAt, completedAt: _completedAt, ...unstarted } = item.run
    const { completedAt: _unfinishedAt, ...unfinished } = item.run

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
      duration: '3m',
      timeNote: 'in queue'
    })
    expect(row.key).toBeUndefined()
    expect(
      runListRow({ ...withoutTask, loop: { id: 'mission-update', title: 'mission-update' } }, new Date(at(30)))
    ).toMatchObject({ title: 'Mission update', loop: 'Mission update' })
    expect(
      runListRow(
        {
          ...item,
          display: { state: 'failed', retried: false, summary: 'StepFailed: Step "calibrate" failed: no module' }
        },
        new Date(at(30))
      ).whatNow
    ).toBe('Step calibrate failed')
    expect(runListRow(item, new Date(at(30))).timeNote).toBeUndefined()
    expect(row.whatNow).toBeUndefined()
    expect(
      runListRow(
        { ...item, run: { ...unstarted, status: 'running' }, display: { state: 'queued', retried: false } },
        new Date(at(40))
      )
    ).toMatchObject({ duration: '40m', timeNote: 'in queue' })
    expect(
      runListRow(
        { ...item, run: { ...unfinished, status: 'running' }, display: { state: 'queued', retried: false } },
        new Date(at(40))
      )
    ).toMatchObject({ duration: '38m', timeNote: 'since start, waiting for a Runner' })
    expect(
      runListRow(
        { ...item, display: { state: 'partial', retried: false, summary: `f1:\n${'x'.repeat(2_000)}` } },
        new Date(at(30))
      ).whatNow
    ).toMatch(/^f1: x+…$/)
  })
})

describe('listedFailure', () => {
  test('keeps the failed clause and leaves its cause to the Run page', () => {
    expect(
      listedFailure(
        'StepFailed: Step "calibrate" failed: Cannot find module effect/Console from /home/runner/work/kit/src/calibrate.ts'
      )
    ).toBe('Step calibrate failed')
    expect(listedFailure('StepFailed: Step "calibrate" failed: ')).toBe('Step calibrate failed')
    expect(
      listedFailure('ChildFailed: Child Run of "build" for Step "deliver" failed: Cannot find module effect/Console')
    ).toBe('Child Run of build for Step deliver failed')
  })

  test('drops the error tag and keeps the first line of a failure with no failed clause', () => {
    expect(listedFailure('ManifestInvalid: The Kit declares no Loop named build\n  at /home/runner/kit.ts:3')).toBe(
      'The Kit declares no Loop named build'
    )
    expect(listedFailure('verify:1: test failed')).toBe('verify:1: test failed')
  })
})
