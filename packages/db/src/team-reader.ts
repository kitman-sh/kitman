import { sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core'
import * as Context from 'effect/Context'
import { visionMembers, visions, missionMembers, missions, runs, teamMembers, teams } from './schema'

/** The person a read is for; none when an agent acts for nobody. */
export type TeamReaderValue = { readonly person: string | undefined }

/** Whom this fiber reads for. Kitman's own work reads for no one and sees every Team, Project and Vision. */
export const TeamReader = Context.Reference<TeamReaderValue | undefined>('TeamReader', {
  defaultValue: () => undefined
})

/** Holds unless `id` names a private row of `table` the reader is not a member of. */
const privateTo =
  (table: PgTable, members: PgTable, memberOf: string) =>
  (id: AnyPgColumn | SQL, reader: TeamReaderValue | undefined): SQL | undefined =>
    reader === undefined
      ? undefined
      : sql`((${id})::text IS NULL OR NOT ((${id})::text = ANY(ARRAY(SELECT readable.id FROM ${table} AS readable WHERE readable.visibility = 'private' AND NOT EXISTS (SELECT 1 FROM ${members} AS readable_member WHERE readable_member.${sql.raw(memberOf)} = readable.id AND readable_member.user_id = ${reader.person ?? ''})))))`

export const readableTeam = privateTo(teams, teamMembers, 'team_id')

export const readableMission = privateTo(missions, missionMembers, 'mission_id')

export const readableVision = privateTo(visions, visionMembers, 'vision_id')

type RunColumns = { readonly [Column in 'teamId' | 'taskId' | 'contextJson' | 'triggerJson']: AnyPgColumn | SQL }

const readableRunWith = (run: RunColumns, reader: TeamReaderValue | undefined): SQL | undefined => {
  if (reader === undefined) return undefined

  const context = (field: 'mission' | 'vision') => sql`(${run.contextJson} -> ${sql.raw(`'${field}'`)} ->> 'id')`

  return sql`(${readableTeam(run.teamId, reader)} AND (${run.taskId} IS NOT NULL OR ${run.triggerJson} -> 'metadata' ->> 'requestedByUserId' = ${reader.person ?? ''} OR (${readableMission(context('mission'), reader)} AND ${readableVision(context('vision'), reader)})))`
}

/**
 * Holds when the reader may read the `runs` row: its Team's, and for a Run with no Task, its Run Context's Mission's
 * and Vision's. Its Delivery Owner always reads a Run with no Task.
 */
export const readableRun = (reader: TeamReaderValue | undefined) => readableRunWith(runs, reader)

/** `readableRun` for the `runs` row a raw SQL alias names. */
export const readableRunAs = (alias: string, reader: TeamReaderValue | undefined) =>
  readableRunWith(
    {
      teamId: sql.raw(`${alias}.team_id`),
      taskId: sql.raw(`${alias}.task_id`),
      contextJson: sql.raw(`${alias}.context_json`),
      triggerJson: sql.raw(`${alias}.trigger_json`)
    },
    reader
  )

/** Holds unless `id` names a private row of `table`. */
const notPrivateIn = (table: PgTable) => (id: AnyPgColumn | SQL) =>
  sql`((${id})::text IS NULL OR NOT ((${id})::text = ANY(ARRAY(SELECT scope.id FROM ${table} AS scope WHERE scope.visibility = 'private'))))`

/** A taskless viewer can also guarantee membership in its private scopes, except for its Delivery Owner. */
export const runReadByEveryReaderOf = (
  alias: string,
  viewer: {
    readonly runId: AnyPgColumn | SQL
    readonly teamId: AnyPgColumn | SQL
    readonly taskless?:
      | {
          readonly context: typeof runs.$inferSelect.contextJson
          readonly owner: string | undefined
        }
      | undefined
  }
) => {
  const teamId = sql.raw(`${alias}.team_id`)
  const taskId = sql.raw(`${alias}.task_id`)
  const missionId = sql`(${sql.raw(`${alias}.context_json`)} -> 'mission' ->> 'id')`
  const visionId = sql`(${sql.raw(`${alias}.context_json`)} -> 'vision' ->> 'id')`

  const scope = viewer.taskless

  const covered = (table: PgTable, source: SQL, required: string | undefined) =>
    required === undefined
      ? notPrivateIn(table)(source)
      : sql`(${source} = ${required} OR ${notPrivateIn(table)(source)})`

  const mission = covered(missions, missionId, scope?.context?.mission?.id)
  const vision = covered(visions, visionId, scope?.context?.vision?.id)
  const owner = scope?.owner === undefined ? sql`true` : readableRunAs(alias, { person: scope.owner })

  return sql`(${sql.raw(`${alias}.id`)} = ${viewer.runId} OR ((${teamId} = ${viewer.teamId} OR ${notPrivateIn(teams)(teamId)}) AND (${taskId} IS NOT NULL OR (${mission} AND ${vision} AND ${owner}))))`
}

/**
 * Holds when everyone who may read the Run, or a Run above it, passes `admits`, given the reader's user id.
 * Only a private Team's members read its Runs; anyone in the Workspace, autonomous agents too, reads any other Run.
 */
const everyReaderOfRunAndAncestors = (runId: string, admits: (userId: SQL) => SQL) =>
  sql`NOT EXISTS (WITH RECURSIVE audience(team_id, parent_run_id) AS (SELECT ${runs.teamId}, ${runs.parentRunId} FROM ${runs} WHERE ${runs.id} = ${runId} UNION SELECT parent.team_id, parent.parent_run_id FROM ${runs} AS parent JOIN audience ON parent.id = audience.parent_run_id) SELECT 1 FROM audience WHERE NOT EXISTS (SELECT 1 FROM ${teams} AS audience_team WHERE audience_team.id = audience.team_id AND audience_team.visibility = 'private') OR EXISTS (SELECT 1 FROM ${teamMembers} AS audience_reader WHERE audience_reader.team_id = audience.team_id AND NOT (${admits(sql`audience_reader.user_id`)})))`

/** Holds when `id` names a row of `table` that is not private, or that everyone who may read the Run, or a Run above it, is a member of. */
const readByEveryReaderOfRun =
  (table: PgTable, members: PgTable, memberOf: string) => (id: AnyPgColumn | SQL | string, runId: string) =>
    sql`(EXISTS (SELECT 1 FROM ${table} AS subject WHERE subject.id = ${id} AND subject.visibility <> 'private') OR ${everyReaderOfRunAndAncestors(runId, userId => sql`EXISTS (SELECT 1 FROM ${members} AS subject_member WHERE subject_member.${sql.raw(memberOf)} = ${id} AND subject_member.user_id = ${userId})`)})`

export const missionReadByEveryReaderOfRun = readByEveryReaderOfRun(missions, missionMembers, 'mission_id')

export const visionReadByEveryReaderOfRun = readByEveryReaderOfRun(visions, visionMembers, 'vision_id')

/** Holds when everyone who may read the Run, or a Run above it, may read Runs of `teamId`. */
export const teamReadByEveryReaderOfRun = (teamId: AnyPgColumn | SQL, runId: string) =>
  sql`(${teamId} IS NULL OR NOT EXISTS (SELECT 1 FROM ${teams} AS source_team WHERE source_team.id = ${teamId} AND source_team.visibility = 'private') OR ${everyReaderOfRunAndAncestors(runId, userId => sql`EXISTS (SELECT 1 FROM ${teamMembers} AS source_reader WHERE source_reader.team_id = ${teamId} AND source_reader.user_id = ${userId})`)})`
