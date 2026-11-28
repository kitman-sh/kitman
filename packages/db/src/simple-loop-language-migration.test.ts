import migration from '../drizzle/20260823180727_young_newton_destine/migration.sql?raw'
import { describe, expect, test } from 'vitest'

describe('simple Loop language migration', () => {
  test('renames durable data without dropping tables or columns', () => {
    for (const rename of [
      'ALTER TABLE "loop_runs" RENAME TO "runs"',
      'ALTER TABLE "loop_step_attempts" RENAME TO "step_attempts"',
      'ALTER TABLE "loop_questions" RENAME TO "questions"',
      'ALTER TABLE "task_loop_bindings" RENAME TO "task_loop_settings"',
      'ALTER TABLE "trigger_occurrences" RENAME TO "events"',
      'RENAME COLUMN "loop_run_id" TO "run_id"',
      'RENAME COLUMN "loop_step_attempt_id" TO "step_attempt_id"'
    ])
      expect(migration).toContain(rename)

    expect(migration).not.toMatch(/DROP (?:TABLE|COLUMN)/)
  })

  test('tolerates indexes omitted by older migration snapshots', () => {
    expect(migration).not.toMatch(/DROP INDEX (?!IF EXISTS)/)
  })

  test('converts existing RunLink kinds while the immutable trigger and old check are disabled', () => {
    const disableTrigger = migration.indexOf('ALTER TABLE "run_links" DISABLE TRIGGER "run_links_immutable_trg"')
    const dropCheck = migration.indexOf('ALTER TABLE "run_links" DROP CONSTRAINT "run_links_run_kind_check"')
    const updateKinds = migration.indexOf('UPDATE "run_links"')
    const addCheck = migration.indexOf('ADD CONSTRAINT "run_links_run_kind_check"')
    const enableTrigger = migration.indexOf('ALTER TABLE "run_links" ENABLE TRIGGER "run_links_immutable_trg"')

    expect(disableTrigger).toBeGreaterThan(-1)
    expect(disableTrigger).toBeLessThan(dropCheck)
    expect(dropCheck).toBeLessThan(updateKinds)
    expect(updateKinds).toBeLessThan(addCheck)
    expect(addCheck).toBeLessThan(enableTrigger)
    expect(migration).toContain(
      `"parent_run_kind" = CASE "parent_run_kind" WHEN 'loop_run' THEN 'run' WHEN 'loop_step_attempt' THEN 'step_attempt' END`
    )
    expect(migration).toContain(
      `"child_run_kind" = CASE "child_run_kind" WHEN 'loop_run' THEN 'run' WHEN 'loop_step_attempt' THEN 'step_attempt' END`
    )
  })
})
