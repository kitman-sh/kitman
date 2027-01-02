import { describe, expect, test } from 'vitest'
import { rowStatus } from './row-subject'
import { shownRunStatus } from './run-status.test-support'
import { projectRunnerStatus } from './runner-status'
import { shownTaskStatus } from './task-status.test-support'

const run = shownRunStatus('succeeded')

const task = shownTaskStatus({ name: 'Backlog', category: 'backlog' })

const runner = projectRunnerStatus({ problems: [] }, new Date('2026-12-29T10:00:00.000Z'))

describe('rowStatus', () => {
  test("draws the Run's status over the Task's and the Runner's", () => {
    expect(rowStatus({ runner, task, run })).toBe(run)
    expect(rowStatus({ task, run })).toBe(run)
  })

  test("draws the Task's status over the Runner's", () => {
    expect(rowStatus({ runner, task })).toBe(task)
  })

  test("draws the Runner's status when the row is about nothing else", () => {
    expect(rowStatus({ runner })).toBe(runner)
  })

  test('draws no status for an empty subject', () => {
    expect(rowStatus({})).toBeUndefined()
  })
})
