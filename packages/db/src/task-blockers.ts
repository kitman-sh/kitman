import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import type * as PgDrizzle from 'drizzle-orm/effect-postgres'
import type * as Effect from 'effect/Effect'
import { taskRelations, tasks, teams } from './schema'
import { readableTeam, type TeamReaderValue } from './team-reader'

type Database = Effect.Success<ReturnType<typeof PgDrizzle.makeWithDefaults>>

type Reading = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

/** Whom blockers are read for: a person, or anyone who can read `team`, who is sure to see only it and public Teams. */
export type BlockerReader = TeamReaderValue | { readonly team: string }

const readableBy = (reader: BlockerReader | undefined) =>
  reader !== undefined && 'team' in reader
    ? sql`(${tasks.teamId} = ${reader.team} OR NOT EXISTS (SELECT 1 FROM ${teams} AS readable WHERE readable.id = ${tasks.teamId} AND readable.visibility = 'private'))`
    : readableTeam(tasks.teamId, reader)

/**
 * The blockers still open for each Task: a `blocks` edge holds until its blocking Task is completed, so a canceled or
 * duplicate blocker stays open. `readable` is false for a blocker in a Team `reader` cannot see.
 */
export const openBlockers = (db: Reading, taskIds: readonly string[], reader?: BlockerReader) =>
  db
    .select({
      dependantId: taskRelations.relatedTaskId,
      id: tasks.id,
      key: tasks.taskKey,
      readable: sql<boolean>`${readableBy(reader) ?? sql`true`}`
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.taskId))
    .where(
      and(
        eq(taskRelations.kind, 'blocks'),
        inArray(taskRelations.relatedTaskId, [...taskIds]),
        ne(tasks.stateCategory, 'completed')
      )
    )
    .orderBy(asc(tasks.taskKey))
