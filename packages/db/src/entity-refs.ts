import { distinctEntities, type EntityId, type EntityKind, EntityKinds, type EntityRef } from '@kitman/core'
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import type * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import {
  agents,
  kitVersions,
  members,
  missions,
  releases,
  repoBindings,
  runners,
  runs,
  tasks,
  teams,
  users,
  visions,
  workflowStates
} from './schema'
import { readableMission, readableRun, readableTeam, readableVision, type TeamReaderValue } from './team-reader'

type Database = Effect.Success<ReturnType<typeof PgDrizzle.makeWithDefaults>>

type Reading = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

type For = { readonly workspaceId: string; readonly reader: TeamReaderValue | undefined }

type Ids = readonly [string, ...string[]]

/** A Run's Loop's title, as the Kit version it was admitted with declares it, else the Loop's id. */
const loopTitle = sql<string>`coalesce((SELECT jsonb_path_query_first(${kitVersions.declarationsJson}, '$.loops[*] ? (@.id == $loop)', jsonb_build_object('loop', ${runs.loopId}::text)) ->> 'title' FROM ${kitVersions} WHERE ${kitVersions.id} = ${runs.kitVersionId}), ${runs.loopId})`

/** A personal Runner is its owner's to see. */
const readableRunner = (reader: TeamReaderValue | undefined) =>
  reader === undefined ? undefined : or(ne(runners.scopeKind, 'personal'), eq(runners.ownerUserId, reader.person ?? ''))

/** Reads the names of one kind's ids the reader may see, in one statement. */
const readers = {
  person: (db: Reading, ids: Ids, { workspaceId }: For) =>
    db
      .select({ id: users.id, name: users.name })
      .from(users)
      .innerJoin(members, and(eq(members.userId, users.id), eq(members.organizationId, workspaceId)))
      .where(inArray(users.id, [...ids])),
  agent: (db: Reading, ids: Ids, { workspaceId, reader }: For) =>
    db
      .select({ id: agents.id, name: sql<string>`coalesce(${runners.name}, ${agents.name})` })
      .from(agents)
      .leftJoin(runners, eq(runners.agentIdentityId, agents.id))
      .leftJoin(members, and(eq(members.userId, agents.userId), eq(members.organizationId, workspaceId)))
      .where(
        and(
          inArray(agents.id, [...ids]),
          or(
            and(eq(runners.workspaceId, workspaceId), readableRunner(reader)),
            and(isNull(runners.id), isNotNull(members.id))
          )
        )
      ),
  task: (db: Reading, ids: Ids, { workspaceId, reader }: For) =>
    db
      .select({ id: tasks.id, key: tasks.taskKey, name: tasks.title })
      .from(tasks)
      .where(and(inArray(tasks.id, [...ids]), eq(tasks.workspaceId, workspaceId), readableTeam(tasks.teamId, reader))),
  mission: (db: Reading, ids: Ids, { workspaceId, reader }: For) =>
    db
      .select({ id: missions.id, name: missions.name })
      .from(missions)
      .where(
        and(inArray(missions.id, [...ids]), eq(missions.workspaceId, workspaceId), readableMission(missions.id, reader))
      ),
  vision: (db: Reading, ids: Ids, { workspaceId, reader }: For) =>
    db
      .select({ id: visions.id, name: visions.name })
      .from(visions)
      .where(
        and(inArray(visions.id, [...ids]), eq(visions.workspaceId, workspaceId), readableVision(visions.id, reader))
      ),
  workflow_state: (db: Reading, ids: Ids, { workspaceId, reader }: For) =>
    db
      .select({ id: workflowStates.id, name: workflowStates.name })
      .from(workflowStates)
      .innerJoin(teams, eq(teams.id, workflowStates.teamId))
      .where(
        and(
          inArray(workflowStates.id, [...ids]),
          eq(teams.organizationId, workspaceId),
          readableTeam(workflowStates.teamId, reader)
        )
      ),
  runner: (db: Reading, ids: Ids, { workspaceId, reader }: For) =>
    db
      .select({ id: runners.id, name: runners.name })
      .from(runners)
      .where(and(inArray(runners.id, [...ids]), eq(runners.workspaceId, workspaceId), readableRunner(reader))),
  run: (db: Reading, ids: Ids, { workspaceId, reader }: For) =>
    db
      .select({ id: runs.id, name: loopTitle, taskKey: tasks.taskKey })
      .from(runs)
      .leftJoin(tasks, and(eq(tasks.id, runs.taskId), readableTeam(tasks.teamId, reader)))
      .where(and(inArray(runs.id, [...ids]), eq(runs.workspaceId, workspaceId), readableRun(reader))),
  release: (db: Reading, ids: Ids, { workspaceId, reader }: For) =>
    db
      .select({ id: releases.id, name: releases.tag })
      .from(releases)
      .innerJoin(repoBindings, eq(repoBindings.id, releases.repoBindingId))
      .where(
        and(
          inArray(releases.id, [...ids]),
          eq(releases.workspaceId, workspaceId),
          readableTeam(releases.teamId, reader),
          readableTeam(repoBindings.teamId, reader)
        )
      )
} as const

const isSome = (ids: readonly string[]): ids is Ids => ids.length > 0

const namesOf = (db: Reading, kind: EntityKind, ids: Ids, scope: For) =>
  Effect.gen(function* () {
    switch (kind) {
      case 'task':
        return (yield* readers.task(db, ids, scope)).map((row): EntityRef => ({ kind, ...row }))
      case 'run':
        return (yield* readers.run(db, ids, scope)).map(({ taskKey, ...row }): EntityRef => ({
          kind,
          ...row,
          ...(taskKey === null ? undefined : { taskKey })
        }))
      default: {
        const rows: readonly { readonly id: string; readonly name: string }[] = yield* readers[kind](db, ids, scope)

        return rows.map((row): EntityRef => ({ kind, ...row }))
      }
    }
  })

/** The refs of these ids, each once and in their order. */
export type EntityRefs = (ids: readonly EntityId[]) => EntityRef[]

/**
 * Names every id of a page at once, with one statement per kind it names. An id the reader may not see and one that no
 * longer exists come back alike, as hidden.
 */
export const entityRefsOf = (db: Reading, page: readonly EntityId[], scope: For) =>
  Effect.gen(function* () {
    const entities = distinctEntities(page)

    const wanted = EntityKinds.flatMap(kind => {
      const ids = entities.flatMap(entity => (entity.kind === kind ? [entity.id] : []))

      return isSome(ids) ? [namesOf(db, kind, ids, scope)] : []
    })

    const named = yield* Effect.all(wanted)
    const byEntity = new Map(named.flat().map(ref => [`${ref.kind}:${ref.id}`, ref]))

    const refs: EntityRefs = ids =>
      distinctEntities(ids).map(
        ({ kind, id }): EntityRef => byEntity.get(`${kind}:${id}`) ?? { id, kind, name: null, hidden: true }
      )

    return refs
  })
