import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, test } from 'vitest'
import { runs } from './schema'
import { readableMission, readableTeam, readableVision } from './team-reader'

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
})
