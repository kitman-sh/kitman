import { savedViews, savedViewStars } from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { SavedViewRepository } from '../application'
import { SavedView, SavedViewId, TaskQuery, TeamId, UserId, type SavedViewScope } from '../domain'
import { TasksDb } from './db'
import { announceSettings } from './task-live'

const scopeOf = (row: typeof savedViews.$inferSelect): SavedViewScope => {
  if (row.scopeKind === 'personal' && row.scopeUserId !== null)
    return { kind: 'personal', userId: UserId.make(row.scopeUserId) }

  if (row.scopeKind === 'team' && row.scopeTeamId !== null)
    return { kind: 'team', teamId: TeamId.make(row.scopeTeamId) }

  return { kind: 'workspace' }
}

const viewFromRow = (row: typeof savedViews.$inferSelect) =>
  Effect.map(
    Schema.decodeUnknownEffect(TaskQuery)(row.queryJson),
    query =>
      new SavedView({
        id: SavedViewId.make(row.id),
        workspaceId: row.workspaceId,
        name: row.name,
        scope: scopeOf(row),
        query,
        createdBy: UserId.make(row.createdBy),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
      })
  )

const columnsOf = (view: SavedView) =>
  Effect.map(Schema.encodeEffect(TaskQuery)(view.query), queryJson => ({
    name: view.name,
    scopeKind: view.scope.kind,
    scopeUserId: view.scope.kind === 'personal' ? view.scope.userId : null,
    scopeTeamId: view.scope.kind === 'team' ? view.scope.teamId : null,
    queryJson,
    updatedAt: view.updatedAt
  }))

export const SavedViewRepositoryLive = Layer.effect(
  SavedViewRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    const announced = (workspaceId: string) =>
      announceSettings(db, { workspaceId, resource: 'saved_views', keys: [`workspace:${workspaceId}:saved-views`] })

    return SavedViewRepository.of({
      inWorkspace: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(savedViews)
            .where(and(eq(savedViews.workspaceId, workspaceId), readableTeam(savedViews.scopeTeamId, reader)))
            .orderBy(asc(sql`lower(${savedViews.name})`), asc(savedViews.id))
        ).pipe(
          Effect.flatMap(rows => Effect.forEach(rows, viewFromRow)),
          Effect.orDie
        ),
      find: viewId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(savedViews)
            .where(and(eq(savedViews.id, viewId), readableTeam(savedViews.scopeTeamId, reader)))
        ).pipe(
          Effect.flatMap(([row]) => (row === undefined ? Effect.succeedNone : Effect.asSome(viewFromRow(row)))),
          Effect.orDie
        ),
      insert: view =>
        Effect.flatMap(columnsOf(view), columns =>
          db.insert(savedViews).values({
            ...columns,
            id: view.id,
            workspaceId: view.workspaceId,
            createdBy: view.createdBy,
            createdAt: view.createdAt
          })
        ).pipe(Effect.andThen(announced(view.workspaceId)), Effect.orDie),
      update: view =>
        Effect.flatMap(columnsOf(view), columns =>
          db.update(savedViews).set(columns).where(eq(savedViews.id, view.id))
        ).pipe(Effect.andThen(announced(view.workspaceId)), Effect.orDie),
      delete: viewId =>
        db
          .delete(savedViews)
          .where(eq(savedViews.id, viewId))
          .returning({ workspaceId: savedViews.workspaceId })
          .pipe(
            Effect.flatMap(rows => Effect.forEach(rows, row => announced(row.workspaceId), { discard: true })),
            Effect.orDie
          ),
      starsOf: input =>
        db
          .select({ viewId: savedViewStars.viewId, starredAt: savedViewStars.starredAt })
          .from(savedViewStars)
          .innerJoin(savedViews, eq(savedViews.id, savedViewStars.viewId))
          .where(and(eq(savedViews.workspaceId, input.workspaceId), eq(savedViewStars.userId, input.person)))
          .pipe(
            Effect.map(rows => new Map(rows.map(row => [SavedViewId.make(row.viewId), row.starredAt]))),
            Effect.orDie
          ),
      setStar: input =>
        (input.starred
          ? db
              .insert(savedViewStars)
              .values({ viewId: input.viewId, userId: input.person, starredAt: input.at })
              .onConflictDoNothing()
          : db
              .delete(savedViewStars)
              .where(and(eq(savedViewStars.viewId, input.viewId), eq(savedViewStars.userId, input.person)))
        ).pipe(Effect.asVoid, Effect.orDie)
    })
  })
)
