import { sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core'
import * as Context from 'effect/Context'
import { visionMembers, visions, missionMembers, missions, runs, teamMembers, teams, workUnits } from './schema'

/**
 * The person a read is for; none when an agent acts for nobody. `runner` is a shared Runner's id: it also reads the
 * Runs it holds a Work Unit of, and their Teams.
 */
export type TeamReaderValue = { readonly person: string | undefined; readonly runner?: string }

/** Whom this fiber reads for. Kitman's own work reads for no one and sees every Team, Project and Vision. */
export const TeamReader = Context.Reference<TeamReaderValue | undefined>('TeamReader', {
  defaultValue: () => undefined
})

/** The Work Units a Runner holds now whose `column` is `id`. */
const heldBy = (runner: string, column: 'team_id' | 'run_id', id: SQL) =>
  sql`EXISTS (SELECT 1 FROM ${workUnits} AS held WHERE held.${sql.raw(column)} = ${id} AND held.lease_owner_id = ${runner} AND held.status = 'active')`

/** Holds unless `id` names a private row of `table` the reader is not a member of. */
const privateTo =
  (table: PgTable, members: PgTable, memberOf: string) =>
  (id: AnyPgColumn | SQL, reader: TeamReaderValue | undefined): SQL | undefined =>
    reader === undefined
      ? undefined
      : sql`((${id})::text IS NULL OR NOT ((${id})::text = ANY(ARRAY(SELECT readable.id FROM ${table} AS readable WHERE readable.visibility = 'private' AND NOT EXISTS (SELECT 1 FROM ${members} AS readable_member WHERE readable_member.${sql.raw(memberOf)} = readable.id AND readable_member.user_id = ${reader.person ?? ''})${
          reader.runner !== undefined && memberOf === 'team_id'
            ? sql` AND NOT ${heldBy(reader.runner, 'team_id', sql`readable.id`)}`
            : sql``
        }))))`

export const readableTeam = privateTo(teams, teamMembers, 'team_id')

export const readableMission = privateTo(missions, missionMembers, 'mission_id')

export const readableVision = privateTo(visions, visionMembers, 'vision_id')

/** Holds unless `id` names a row of `table` that is gone, whose readers nobody knows any more. */
const existsIn = (table: PgTable) => (id: AnyPgColumn | SQL) =>
  sql`((${id})::text IS NULL OR EXISTS (SELECT 1 FROM ${table} AS existing WHERE existing.id = ${id}))`

export const missionExists = existsIn(missions)

export const visionExists = existsIn(visions)

type RunColumns = { readonly [Column in 'id' | 'teamId' | 'taskId' | 'contextJson' | 'triggerJson']: AnyPgColumn | SQL }

const readableRunWith = (run: RunColumns, reader: TeamReaderValue | undefined): SQL | undefined => {
  if (reader === undefined) return undefined

  const context = (field: 'mission' | 'vision') => sql`(${run.contextJson} -> ${sql.raw(`'${field}'`)} ->> 'id')`

  const held = reader.runner === undefined ? sql`` : sql` OR ${heldBy(reader.runner, 'run_id', sql`${run.id}`)}`

  return sql`(${readableTeam(run.teamId, reader)} AND (${run.taskId} IS NOT NULL OR ${run.triggerJson} -> 'metadata' ->> 'requestedByUserId' = ${reader.person ?? ''} OR (${readableMission(context('mission'), reader)} AND ${readableVision(context('vision'), reader)})${held}))`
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
      id: sql.raw(`${alias}.id`),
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
) =>
  sql`(${sql.raw(`${alias}.id`)} = ${viewer.runId} OR ((${sql.raw(`${alias}.team_id`)} = ${viewer.teamId} OR ${runTeamNotPrivate(alias)}) AND ${contextReadWith(alias, viewer.taskless)}))`

/** Holds when the `runs` row `alias` names is in no private Team. */
export const runTeamNotPrivate = (alias: string) => notPrivateIn(teams)(sql.raw(`${alias}.team_id`))

/** Holds when the `runs` row `alias` names has a Task, or a Mission and Vision that are not private. */
export const runContextNotPrivate = (alias: string) => contextReadWith(alias, undefined)

/** As `runContextNotPrivate`, where a private Mission or Vision of the taskless viewer's own counts too. */
const contextReadWith = (
  alias: string,
  scope: { readonly context: typeof runs.$inferSelect.contextJson; readonly owner: string | undefined } | undefined
) => {
  const missionId = sql`(${sql.raw(`${alias}.context_json`)} -> 'mission' ->> 'id')`
  const visionId = sql`(${sql.raw(`${alias}.context_json`)} -> 'vision' ->> 'id')`

  const covered = (table: PgTable, source: SQL, required: string | undefined) =>
    required === undefined
      ? notPrivateIn(table)(source)
      : sql`(${source} = ${required} OR ${notPrivateIn(table)(source)})`

  const mission = covered(missions, missionId, scope?.context?.mission?.id)
  const vision = covered(visions, visionId, scope?.context?.vision?.id)
  const owner = scope?.owner === undefined ? sql`true` : readableRunAs(alias, { person: scope.owner })

  return sql`(${sql.raw(`${alias}.task_id`)} IS NOT NULL OR (${mission} AND ${vision} AND ${owner}))`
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

/** Holds when `id` is NULL, or names a row of `table` that is not private or that every member of the private Vision is a member of. */
const readByEveryReaderOfVision =
  (table: PgTable, members: PgTable, memberOf: string) => (id: SQL | string, visionId: string) =>
    sql`((${id})::text IS NULL OR EXISTS (SELECT 1 FROM ${table} AS subject WHERE subject.id = ${id} AND subject.visibility <> 'private') OR (EXISTS (SELECT 1 FROM ${visions} AS audience_vision WHERE audience_vision.id = ${visionId} AND audience_vision.visibility = 'private') AND NOT EXISTS (SELECT 1 FROM ${visionMembers} AS audience_reader WHERE audience_reader.vision_id = ${visionId} AND NOT EXISTS (SELECT 1 FROM ${members} AS subject_member WHERE subject_member.${sql.raw(memberOf)} = ${id} AND subject_member.user_id = audience_reader.user_id))))`

const teamReadByEveryReaderOfVision = readByEveryReaderOfVision(teams, teamMembers, 'team_id')

export const missionReadByEveryReaderOfVision = readByEveryReaderOfVision(missions, missionMembers, 'mission_id')

const visionReadByEveryReaderOfVision = readByEveryReaderOfVision(visions, visionMembers, 'vision_id')

/** Holds when everyone who may see the Vision may read the Run: its Team's, and its Run Context's Mission's and Vision's. */
export const runReadByEveryReaderOfVision = (runId: string, visionId: string) =>
  sql`EXISTS (SELECT 1 FROM ${runs} AS read_run WHERE read_run.id = ${runId} AND ${teamReadByEveryReaderOfVision(sql.raw('read_run.team_id'), visionId)} AND ${missionReadByEveryReaderOfVision(sql.raw("(read_run.context_json -> 'mission' ->> 'id')"), visionId)} AND ${visionReadByEveryReaderOfVision(sql.raw("(read_run.context_json -> 'vision' ->> 'id')"), visionId)})`

/** Holds when everyone who may read the Run, or a Run above it, may read Runs of `teamId`. */
export const teamReadByEveryReaderOfRun = (teamId: AnyPgColumn | SQL, runId: string) =>
  sql`(${teamId} IS NULL OR NOT EXISTS (SELECT 1 FROM ${teams} AS source_team WHERE source_team.id = ${teamId} AND source_team.visibility = 'private') OR ${everyReaderOfRunAndAncestors(runId, userId => sql`EXISTS (SELECT 1 FROM ${teamMembers} AS source_reader WHERE source_reader.team_id = ${teamId} AND source_reader.user_id = ${userId})`)})`

/** Holds when `id` is the `scope` of the Run and of each Run above it, none of which has a Task. */
const scopeOfRunAndAncestors = (scope: 'mission' | 'vision', id: SQL, runId: string) => {
  const scopeOf = (contextJson: AnyPgColumn | SQL) => sql`(${contextJson} -> ${sql.raw(`'${scope}'`)} ->> 'id')`

  return sql`NOT EXISTS (WITH RECURSIVE lineage(task_id, scope_id, parent_run_id) AS (SELECT ${runs.taskId}, ${scopeOf(runs.contextJson)}, ${runs.parentRunId} FROM ${runs} WHERE ${runs.id} = ${runId} UNION SELECT parent.task_id, ${scopeOf(sql`parent.context_json`)}, parent.parent_run_id FROM ${runs} AS parent JOIN lineage ON parent.id = lineage.parent_run_id) SELECT 1 FROM lineage WHERE lineage.task_id IS NOT NULL OR lineage.scope_id IS DISTINCT FROM ${id})`
}

/**
 * Holds for a `runs` row that everyone who may read the Run `runId`, or a Run above it, may read: its Team's, and for
 * a row with no Task, its Run Context's Mission's and Vision's. Only for a row the Run's Delivery Owner may read, as
 * they read their own Runs whatever Mission and Vision those are for.
 */
export const runsReadByEveryReaderOfRun = (runId: string) => {
  const mission = sql`(${runs.contextJson} -> 'mission' ->> 'id')`
  const vision = sql`(${runs.contextJson} -> 'vision' ->> 'id')`

  return sql`(${teamReadByEveryReaderOfRun(runs.teamId, runId)} AND (${runs.taskId} IS NOT NULL OR ((${mission} IS NULL OR ${missionReadByEveryReaderOfRun(mission, runId)} OR ${scopeOfRunAndAncestors('mission', mission, runId)}) AND (${vision} IS NULL OR ${visionReadByEveryReaderOfRun(vision, runId)} OR ${scopeOfRunAndAncestors('vision', vision, runId)}))))`
}
