import { runs } from '@kitman/db'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { inArray, sql, type SQL } from 'drizzle-orm'

/** Holds for a Run at any depth below these whose every Run from them down to it, itself included, meets `each`. */
export const inRunsBelow = (runIds: readonly string[], each: SQL | undefined) => {
  const onTheWay = each ?? sql`true`

  return sql`${runs.id} in (with recursive below(id) as (select ${runs.id} from ${runs} where ${inArray(runs.parentRunId, [...runIds])} and ${onTheWay} union select ${runs.id} from ${runs} join below on ${runs.parentRunId} = below.id where ${onTheWay}) select id from below)`
}

/** The JSONPath of the string items in a Run output's `unsettled`. */
export const reportsUnsettled = sql.raw(`'strict $.unsettled[*] ? (@.type() == "string")'`)

const readableAs = (alias: string, reader: TeamReaderValue | undefined) =>
  readableTeam(sql.raw(`${alias}.team_id`), reader) ?? sql`true`

/**
 * The Child Run `alias` names is readable, and no later readable Child Run of the same parent and Loop on the same
 * ChangeRequest supersedes it.
 */
export const currentChild = (alias: string, reader: TeamReaderValue | undefined) =>
  sql`${readableAs(alias, reader)} and ${sql.raw(
    `not exists (select 1 from runs as later_runs where later_runs.parent_run_id = ${alias}.parent_run_id and later_runs.loop_id = ${alias}.loop_id and jsonb_typeof(${alias}.input_json->'changeRequestId') = 'string' and ${alias}.input_json->>'changeRequestId' <> '' and jsonb_typeof(later_runs.input_json->'changeRequestId') = 'string' and later_runs.input_json->>'changeRequestId' = ${alias}.input_json->>'changeRequestId' and (later_runs.created_at, later_runs.id) > (${alias}.created_at, ${alias}.id)`
  )} and ${readableAs('later_runs', reader)})`
