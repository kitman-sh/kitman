import type { RunDisplayState, RunListItem } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { describe, expect, test } from 'vitest'
import {
  inputFieldItems,
  loopHealth,
  offerItems,
  scheduleSwitch,
  startsWhen,
  typicalRun,
  whenClauseItems,
  whenSwitches
} from './loop-page'

const now = new Date(Date.UTC(2026, 9, 25, 12))

const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()

const day = 24 * 60

const item = (index: number, state: RunDisplayState, created: number, took?: number): RunListItem => ({
  run: {
    id: `run-${index}`,
    workspaceId: 'workspace-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'completed',
    trigger: { event: 'manual.requested', eventId: `event-${index}`, occurredAt: minutesAgo(created), metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: minutesAgo(created),
    ...(took === undefined
      ? undefined
      : { startedAt: minutesAgo(created - 1), completedAt: minutesAgo(created - 1 - took) }),
    updatedAt: minutesAgo(created)
  },
  loop: { id: 'build', title: 'Build' },
  display: { state, retried: false },
  projectedStatus: shownRunStatus(state),
  miniGraph: [],
  steps: []
})

describe('loopHealth', () => {
  const week = [
    item(1, 'succeeded', 60, 20),
    item(2, 'needs_you', 90),
    item(3, 'failed', 120, 5),
    item(4, 'succeeded', 2 * day, 40),
    item(5, 'partial', 3 * day, 90),
    item(6, 'running', 4 * day),
    item(7, 'succeeded', 6 * day, 30),
    item(8, 'succeeded', 8 * day, 120)
  ]

  test("counts the last 7 days' Runs, only succeeded ones as succeeded, and takes the median of those", () => {
    expect(loopHealth({ items: week }, now)).toEqual({
      runs: { figure: '7', label: 'Runs this week' },
      succeeded: { figure: '3', label: 'succeeded' },
      needYou: { figure: '1', label: 'needs you' },
      usuallyTakes: '30m'
    })
  })

  test('takes the middle of the two middle durations when the week has an even number of succeeded Runs', () => {
    expect(loopHealth({ items: [item(1, 'succeeded', 60, 20), item(2, 'succeeded', 2 * day, 40)] }, now)).toMatchObject(
      {
        runs: { figure: '2' },
        succeeded: { figure: '2' },
        needYou: { figure: '0', label: 'need you' },
        usuallyTakes: '30m'
      }
    )
  })

  test('says the count goes on when more Runs remain than the page holds', () => {
    expect(loopHealth({ items: week, next: 'cursor-1' }, now).runs).toEqual({ figure: '7+', label: 'Runs this week' })
  })

  test('shows no usual duration for a week with no succeeded Runs', () => {
    expect(loopHealth({ items: [] }, now)).toEqual({
      runs: { figure: '0', label: 'Runs this week' },
      succeeded: { figure: '0', label: 'succeeded' },
      needYou: { figure: '0', label: 'need you' }
    })
    expect(loopHealth({ items: [item(1, 'failed', 60, 5), item(2, 'succeeded', 8 * day, 10)] }, now)).toEqual({
      runs: { figure: '1', label: 'Run this week' },
      succeeded: { figure: '0', label: 'succeeded' },
      needYou: { figure: '0', label: 'need you' }
    })
  })
})

describe('startsWhen', () => {
  test('says only a person starts a Loop with no When Clauses', () => {
    expect(startsWhen([])).toBe('Someone starts it.')
  })

  test('names each Event and its filter, then a person', () => {
    expect(startsWhen([{ event: 'monitoring.alert', input: { alert: 'alert' } }])).toBe(
      'A monitoring.alert Event arrives, or someone starts it.'
    )
    expect(
      startsWhen([
        { event: 'monitoring.alert', filter: { severity: ['critical', 'high'], service: 'api' }, input: {} },
        { event: 'change_request.opened', input: {} }
      ])
    ).toBe(
      'A monitoring.alert Event with severity critical or high and service api arrives, a change_request.opened Event arrives, or someone starts it.'
    )
  })
})

describe('scheduleSwitch', () => {
  const weekly = {
    rule: { frequency: 'weekly' as const, daysOfWeek: [1], hour: 9, minute: 0 },
    timezone: 'UTC',
    optIns: []
  }

  const viewer = { now, timeZone: 'Europe/Copenhagen' }

  test('is off until the Workspace turns it on, and says when it would run in the viewer’s time, with UTC on hover', () => {
    expect(scheduleSwitch({ ...weekly, on: false }, viewer)).toEqual({
      label: 'Run every week',
      on: false,
      when: 'weekly on Mon at 10:00',
      utc: 'weekly on Mon at 09:00 UTC'
    })
  })

  test('is on with no next run while none is due', () => {
    expect(scheduleSwitch({ ...weekly, on: true }, viewer)).toEqual({
      label: 'Run every week',
      on: true,
      when: 'weekly on Mon at 10:00',
      utc: 'weekly on Mon at 09:00 UTC'
    })
  })

  test('shows the next run in the viewer’s own time', () => {
    expect(scheduleSwitch({ ...weekly, on: true, nextRunAt: '2026-10-26T09:00:00.000Z' }, viewer)).toEqual({
      label: 'Run every week',
      on: true,
      when: 'weekly on Mon at 10:00',
      utc: 'weekly on Mon at 09:00 UTC',
      nextRun: 'Next run Mon, Oct 26, 10:00',
      nextRunUtc: 'Next run Mon, Oct 26, 09:00 UTC'
    })
  })
})

describe('whenSwitches', () => {
  test("gives a switch for each When Clause the Team's page says is on or off, naming an opt-in one as off until turned on", () => {
    expect(
      whenSwitches([
        {
          event: 'change_request.pipeline',
          filter: { status: 'failed', linked: true },
          input: {},
          optIn: true,
          on: false
        },
        { event: 'release.due', input: {}, on: true },
        { event: 'change_request.ready', input: {}, optIn: true, on: true, description: 'Releases it when ready.' },
        { event: 'monitoring.alert', input: {} }
      ])
    ).toEqual([
      {
        event: 'change_request.pipeline',
        label: 'Start on change_request.pipeline with status failed and linked true',
        description: 'Off until this Team turns it on',
        on: false
      },
      {
        event: 'release.due',
        label: 'Start on release.due',
        description: 'On unless this Team turns it off',
        on: true
      },
      {
        event: 'change_request.ready',
        label: 'Start on change_request.ready',
        description: 'Releases it when ready. Off until this Team turns it on.',
        on: true
      }
    ])
  })

  test('says a When Clause an Input Default turns off starts no Runs, whatever its switch says', () => {
    expect(
      whenSwitches([
        { event: 'release.due', input: {}, on: true, offBy: 'workspace' },
        { event: 'change_request.ready', input: {}, on: true, offBy: 'team', description: 'Releases it when ready.' }
      ]).map(item => item.description)
    ).toEqual([
      'On unless this Team turns it off. It starts no Runs: it is off for the Workspace under Input Defaults.',
      'Releases it when ready. On unless this Team turns it off. It starts no Runs: it is off for this Team under Input Defaults.'
    ])
  })
})

describe('whenClauseItems', () => {
  test('names each When Clause with its Event and filter, and an unnamed one from a manifest before names by its Event', () => {
    expect(
      whenClauseItems([
        { name: 'milestone-done', event: 'release.due', filter: { kind: ['milestone', 'mission'] }, input: {} },
        { event: 'change_request.ready', input: {} }
      ])
    ).toEqual([
      { name: 'milestone-done', event: 'release.due', filter: 'kind milestone or mission' },
      { name: 'change-request-ready', event: 'change_request.ready', filter: '' }
    ])
  })
})

describe('inputFieldItems', () => {
  test('gives each Input field its description, and its type, whether it is required and its default in words', () => {
    expect(
      inputFieldItems([
        { name: 'tag', description: 'The tag to release.', type: 'string', required: false },
        { name: 'rounds', type: 'integer', required: true, default: 3 }
      ])
    ).toEqual([
      { name: 'tag', facts: 'string, optional', description: 'The tag to release.' },
      { name: 'rounds', facts: 'integer, required, default 3', description: 'No description.' }
    ])
  })
})

describe('typicalRun', () => {
  const graphed = (index: number, miniGraph: readonly RunDisplayState[], steps = miniGraph): RunListItem => ({
    ...item(index, 'succeeded', index, 10),
    miniGraph: [...miniGraph],
    steps: [...steps]
  })

  test('takes the newest succeeded Run whose every Step succeeded', () => {
    expect(
      typicalRun([
        graphed(1, ['succeeded', 'failed']),
        graphed(2, ['succeeded'], ['succeeded', 'failed']),
        graphed(3, []),
        graphed(4, ['succeeded', 'succeeded']),
        graphed(5, ['succeeded'])
      ])?.run.id
    ).toBe('run-4')
  })

  test('has none when no listed Run went cleanly', () => {
    expect(typicalRun([graphed(1, ['succeeded', 'failed'])])).toBeUndefined()
    expect(typicalRun([])).toBeUndefined()
  })
})

describe('offerItems', () => {
  test('labels each offer and names the Loop it starts by its title, or its id in words', () => {
    expect(
      offerItems(
        [
          { id: 'full-review', title: 'Build it with a full review', loop: 'build' },
          { id: 'update', title: 'Draft an update', loop: 'mission-update' }
        ],
        [{ id: 'build', title: 'Build' }]
      )
    ).toEqual([
      { id: 'full-review', label: 'Build it with a full review', loop: { id: 'build', title: 'Build' } },
      { id: 'update', label: 'Draft an update', loop: { id: 'mission-update', title: 'Mission update' } }
    ])
  })
})
