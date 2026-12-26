import { runs, tasks } from '@kitman/db'
import { sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'

/** How far up its parents a Child Run looks for the Mission or Vision it works for. */
export const ancestorDepth = 32

const above = sql.raw(
  "above_run.parent_run_id, coalesce(above_task.mission_id, above_run.context_json->'mission'->>'id'), above_run.context_json->'vision'->>'id'"
)

const withTask = sql`LEFT JOIN ${tasks} AS above_task ON above_task.id = above_run.task_id`

/** The Mission `runSubjectsIn` finds the Run works for, as an SQL expression; NULL when it works for none. */
export const missionOfRun = (runId: AnyPgColumn | SQL) =>
  sql`(WITH RECURSIVE above(parent_run_id, mission_id, vision_id, depth) AS (SELECT ${above}, 1 FROM ${runs} AS above_run ${withTask} WHERE above_run.id = ${runId} UNION ALL SELECT ${above}, above.depth + 1 FROM above JOIN ${runs} AS above_run ON above_run.id = above.parent_run_id ${withTask} WHERE above.mission_id IS NULL AND above.vision_id IS NULL AND above.depth < ${sql.raw(String(ancestorDepth))}) SELECT above.mission_id FROM above WHERE above.mission_id IS NOT NULL LIMIT 1)`
