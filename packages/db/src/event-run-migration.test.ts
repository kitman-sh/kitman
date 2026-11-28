import migration from '../drizzle/20260823190008_modern_mongoose/migration.sql?raw'
import { describe, expect, test } from 'vitest'

describe('Event-based Run migration', () => {
  test('makes Task, Session, and Event subject optional without dropping data', () => {
    for (const change of [
      '"runs" ALTER COLUMN "task_id" DROP NOT NULL',
      '"step_attempts" ALTER COLUMN "task_id" DROP NOT NULL',
      '"step_attempts" ALTER COLUMN "session_id" DROP NOT NULL',
      '"events" ALTER COLUMN "subject_json" DROP NOT NULL'
    ])
      expect(migration).toContain(change)

    expect(migration).not.toMatch(/DROP (?:TABLE|COLUMN)/)
  })
})
