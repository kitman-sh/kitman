import { TaskProjectedStatus as Contract } from '@kitman/core'
import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { TaskProjectedStatus } from './task-status'

const status = {
  entity: 'task',
  kind: 'started',
  role: 'live',
  word: 'In Progress',
  since: '2026-10-09T10:30:00.000Z',
  facts: { openQuestions: 0 }
}

describe('TaskProjectedStatus', () => {
  test("publishes the same schema as @kitman/core's contract", () => {
    expect(Schema.toJsonSchemaDocument(TaskProjectedStatus)).toEqual(Schema.toJsonSchemaDocument(Contract))
  })

  test.each([
    ['2026-10-09T10:30:00.000Z', true],
    ['2026-10-09T10:30:00+02:00', true],
    [null, true],
    ['2026-02-30T10:30:00.000Z', false],
    ['2026-10-09', false],
    ['yesterday', false]
  ])('takes %s as since as the contract does: %s', (since, accepted) => {
    for (const schema of [TaskProjectedStatus, Contract]) expect(Schema.is(schema)({ ...status, since })).toBe(accepted)
  })
})
