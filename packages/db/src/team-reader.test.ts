import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, test } from 'vitest'
import { runs, workUnits } from './schema'
import { readableMission, readableTeam, readableVision, runReadByEveryReaderOf } from './team-reader'

describe('team-reader InitPlan predicates', () => {
  const dialect = new PgDialect()

  test('returns undefined when no reader is active', () => {
    expect(readableTeam(runs.teamId, undefined)).toBeUndefined()
    expect(readableMission(runs.id, undefined)).toBeUndefined()
    expect(readableVision(runs.id, undefined)).toBeUndefined()
  })

  test('generates NULL-safe InitPlan array predicates without correlating the outer column inside the subquery', () => {
    const predicate = readableTeam(runs.teamId, { person: 'user-1' })

    expect(predicate).toBeDefined()

    if (predicate === undefined) return

    const query = dialect.sqlToQuery(predicate)

    expect(query.sql).toContain('IS NULL OR NOT')
    expect(query.sql).toContain('= ANY(ARRAY(SELECT readable.id FROM "teams" AS readable')
    expect(query.sql).not.toContain('readable.id = "runs"."team_id"')
    expect(query.params).toEqual(['user-1'])
  })

  test('generates NULL-safe InitPlan predicates for runReadByEveryReaderOf without correlating subqueries', () => {
    const query = dialect.sqlToQuery(
      runReadByEveryReaderOf('queued_run', { runId: workUnits.runId, teamId: workUnits.teamId })
    )

    expect(query.sql).toContain('queued_run.id = "work_units"."run_id"')
    expect(query.sql).toContain('queued_run.team_id = "work_units"."team_id"')
    expect(query.sql).toContain('= ANY(ARRAY(SELECT scope.id FROM "teams" AS scope')
    expect(query.sql).toContain('= ANY(ARRAY(SELECT scope.id FROM "missions" AS scope')
    expect(query.sql).toContain('= ANY(ARRAY(SELECT scope.id FROM "visions" AS scope')
    expect(query.sql).not.toContain('scope.id = queued_run')
    expect(query.params).toEqual([])
  })
})
