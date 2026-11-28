import { toDate } from '@kitman/core/time'
import { describe, expect, test } from 'vitest'
import { BadRequestError } from '../http-error'
import { decodeTaskExecutionRecordCursor, encodeTaskExecutionRecordCursor } from './task-execution-record.service'

describe('TaskExecutionRecord cursor', () => {
  test('round trips a task-bound keyset position', () => {
    const cursor = encodeTaskExecutionRecordCursor({
      taskId: 'task-1',
      occurredAt: toDate('2026-08-03T00:00:00.000Z'),
      sequence: 42n
    })

    expect(decodeTaskExecutionRecordCursor(cursor, 'task-1')).toEqual({
      taskId: 'task-1',
      occurredAt: toDate('2026-08-03T00:00:00.000Z'),
      sequence: 42n
    })
  })

  test('rejects cursors from another task', () => {
    const cursor = encodeTaskExecutionRecordCursor({
      taskId: 'task-1',
      occurredAt: toDate('2026-08-03T00:00:00.000Z'),
      sequence: 1n
    })

    expect(() => decodeTaskExecutionRecordCursor(cursor, 'task-2')).toThrow(BadRequestError)
  })

  test('rejects a non-canonical ledger sequence', () => {
    const cursor = `task-execution-record:v1.${Buffer.from(JSON.stringify(['task-1', '2026-08-03T00:00:00.000Z', '01'])).toString('base64url')}`

    expect(() => decodeTaskExecutionRecordCursor(cursor, 'task-1')).toThrow(BadRequestError)
  })
})
