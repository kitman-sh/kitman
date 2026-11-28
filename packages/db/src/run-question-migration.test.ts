import migration from '../drizzle/20260824002000_run_questions/migration.sql?raw'
import { describe, expect, test } from 'vitest'

describe('Run Question migration', () => {
  test('makes the Question Task optional without dropping data', () => {
    expect(migration).toContain('"questions" ALTER COLUMN "task_id" DROP NOT NULL')
    expect(migration).not.toMatch(/DROP (?:TABLE|COLUMN)/)
  })
})
