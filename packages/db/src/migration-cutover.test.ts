import { describe, expect, test } from 'vitest'

const migrations = import.meta.glob<string>('../drizzle/*/migration.sql', {
  query: '?raw',
  import: 'default',
  eager: true
})

const migration = (name: string) => migrations[`../drizzle/${name}/migration.sql`] ?? ''

describe('canonical cutover migrations', () => {
  test('backfills TaskKeys before uniqueness and installs atomic allocation and immutability triggers', () => {
    const sql = migration('20260813233245_red_war_machine')
    expect(sql.indexOf('UPDATE "tasks" SET "task_key"')).toBeLessThan(
      sql.indexOf('CREATE UNIQUE INDEX "tasks_workspace_task_key_uidx"')
    )
    expect(sql).toContain('UPDATE "workspace_task_key_counters"')
    expect(sql).toContain('CREATE TRIGGER "tasks_allocate_task_key_trigger"')
    expect(sql).toContain('FROM "organizations" WHERE "id" = NEW."workspace_id"')
    expect(sql).toContain('CREATE TRIGGER "tasks_task_key_immutable_trigger"')
    expect(sql).toContain("RAISE EXCEPTION 'TaskKey is immutable'")
  })
  test('backfills assigned people before dropping task assignment columns', () => {
    const sql = migration('20260803120000_remove_task_assignment_columns')
    expect(sql.indexOf('INSERT INTO "task_members"')).toBeLessThan(sql.indexOf('DROP COLUMN "assigned_to_user_id"'))
    expect(sql).toContain("'participant'")
    expect(sql).toContain('\'["read", "comment", "answer_question", "review"]\'::jsonb')
    expect(sql).toContain('Task assignment backfill omitted an eligible assignment')
  })

  test('uses an explicit canonical mapping and retains audit payloads before deleting legacy tables', () => {
    const cutover = migration('20260809100000_remove_agent_run_commands')
    const removal = migration('20260809141000_run_links_loop_step_attempt')
    expect(cutover).toContain('CREATE TABLE "agent_run_cutover_map"')
    expect(cutover).toContain('\'legacy-loop-run:\' || run."id"')
    expect(cutover).toContain('\'legacy-loop-step-attempt:\' || run."id"')
    expect(cutover).toContain('CREATE TABLE "loop_step_attempt_history"')
    expect(cutover.indexOf('INSERT INTO "loop_step_attempt_history"')).toBeLessThan(
      cutover.indexOf('DROP TABLE "agent_run_commands"')
    )
    expect(removal).toContain('AgentRun cutover verification failed before legacy removal')
    expect(removal).toContain('DROP TABLE "agent_runs";')
    expect(removal).not.toContain('CASCADE')
  })

  test('rewrites every dependent AgentRun reference through the mapping before renaming it', () => {
    for (const name of [
      '20260809110000_context_feedback_loop_step_attempt',
      '20260809120000_change_requests_loop_step_attempt',
      '20260809130000_live_events_loop_step_attempt'
    ]) {
      const sql = migration(name)
      expect(sql.indexOf('agent_run_cutover_map')).toBeLessThan(sql.indexOf('RENAME COLUMN "agent_run_id"'))
      expect(sql).toContain('cutover mapping is incomplete')
    }

    const links = migration('20260809141000_run_links_loop_step_attempt')
    expect(links).toContain('agent_run_cutover_map')
    expect(links).toContain("'loop_step_attempt'")
    expect(links).toContain('RunLink AgentRun cutover mapping is incomplete')
  })
})
