import { initiativeMembers, initiativeProjects, initiatives } from '@kitman/db'
import { readableInitiative, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { InitiativeRepository } from '../application'
import { Initiative, InitiativeId, ProjectId, UserId } from '../domain'
import { TasksDb } from './db'
import { announceSettings } from './task-live'

const initiativeFromRow = (
  row: typeof initiatives.$inferSelect,
  members: readonly (typeof initiativeMembers.$inferSelect)[]
) =>
  new Initiative({
    id: InitiativeId.make(row.id),
    workspaceId: row.workspaceId,
    name: row.name,
    ...(row.description === null ? undefined : { description: row.description }),
    ...(row.ownerId === null ? undefined : { ownerId: UserId.make(row.ownerId) }),
    status: row.status,
    ...(row.targetDate === null ? undefined : { targetDate: row.targetDate }),
    visibility: row.visibility,
    memberIds: members.flatMap(member => (member.initiativeId === row.id ? [UserId.make(member.userId)] : [])),
    revision: row.revision
  })

const columns = (initiative: Initiative) => ({
  name: initiative.name,
  description: initiative.description ?? null,
  ownerId: initiative.ownerId ?? null,
  status: initiative.status,
  targetDate: initiative.targetDate ?? null,
  visibility: initiative.visibility,
  revision: initiative.revision
})

export const InitiativeRepositoryLive = Layer.effect(
  InitiativeRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    /** A link shows on the Initiative and on its Project's page. */
    const announced = (workspaceId: string, linked = false) =>
      announceSettings(db, {
        workspaceId,
        resource: 'initiatives',
        keys: [`workspace:${workspaceId}:initiatives`, ...(linked ? [`workspace:${workspaceId}:projects`] : [])]
      })

    const assembled = (rows: readonly (typeof initiatives.$inferSelect)[]) =>
      rows.length === 0
        ? Effect.succeed([])
        : Effect.map(
            db
              .select()
              .from(initiativeMembers)
              .where(
                inArray(
                  initiativeMembers.initiativeId,
                  rows.map(row => row.id)
                )
              )
              .orderBy(asc(initiativeMembers.createdAt), asc(initiativeMembers.userId)),
            members => rows.map(row => initiativeFromRow(row, members))
          )

    const saveMembers = (initiative: Initiative) =>
      Effect.gen(function* () {
        yield* db
          .delete(initiativeMembers)
          .where(
            and(
              eq(initiativeMembers.initiativeId, initiative.id),
              initiative.memberIds.length === 0
                ? undefined
                : notInArray(initiativeMembers.userId, [...initiative.memberIds])
            )
          )

        if (initiative.memberIds.length > 0)
          yield* db
            .insert(initiativeMembers)
            .values(initiative.memberIds.map(userId => ({ initiativeId: initiative.id, userId })))
            .onConflictDoNothing()
      })

    return InitiativeRepository.of({
      inWorkspace: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(initiatives)
            .where(and(eq(initiatives.workspaceId, workspaceId), readableInitiative(initiatives.id, reader)))
            .orderBy(asc(sql`lower(${initiatives.name})`), asc(initiatives.id))
        ).pipe(Effect.flatMap(assembled), Effect.orDie),
      find: initiativeId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(initiatives)
            .where(and(eq(initiatives.id, initiativeId), readableInitiative(initiatives.id, reader)))
        ).pipe(
          Effect.flatMap(assembled),
          Effect.map(([found]) => Option.fromUndefinedOr(found)),
          Effect.orDie
        ),
      insert: initiative =>
        Effect.gen(function* () {
          yield* db
            .insert(initiatives)
            .values({ id: initiative.id, workspaceId: initiative.workspaceId, ...columns(initiative) })
          yield* saveMembers(initiative)
          yield* announced(initiative.workspaceId)
        }).pipe(Effect.orDie),
      update: (initiative, previousRevision) =>
        Effect.gen(function* () {
          const saved = yield* db
            .update(initiatives)
            .set({ ...columns(initiative), updatedAt: sql`now()` })
            .where(and(eq(initiatives.id, initiative.id), eq(initiatives.revision, previousRevision)))
            .returning({ id: initiatives.id })

          if (saved.length === 0) return false

          yield* saveMembers(initiative)

          yield* announced(initiative.workspaceId)

          return true
        }).pipe(Effect.orDie),
      delete: initiative =>
        Effect.gen(function* () {
          yield* db.delete(initiatives).where(eq(initiatives.id, initiative.id))
          yield* announced(initiative.workspaceId, true)
        }).pipe(Effect.orDie),
      link: (initiative, projectId) =>
        Effect.gen(function* () {
          const inserted = yield* db
            .insert(initiativeProjects)
            .values({ initiativeId: initiative.id, projectId })
            .onConflictDoNothing()
            .returning({ projectId: initiativeProjects.projectId })

          if (inserted.length === 0) return false

          yield* announced(initiative.workspaceId, true)

          return true
        }).pipe(Effect.orDie),
      unlink: (initiative, projectId) =>
        Effect.gen(function* () {
          const deleted = yield* db
            .delete(initiativeProjects)
            .where(and(eq(initiativeProjects.initiativeId, initiative.id), eq(initiativeProjects.projectId, projectId)))
            .returning({ projectId: initiativeProjects.projectId })

          if (deleted.length === 0) return false

          yield* announced(initiative.workspaceId, true)

          return true
        }).pipe(Effect.orDie),
      links: workspaceId =>
        db
          .select({ initiativeId: initiativeProjects.initiativeId, projectId: initiativeProjects.projectId })
          .from(initiativeProjects)
          .innerJoin(initiatives, eq(initiatives.id, initiativeProjects.initiativeId))
          .where(eq(initiatives.workspaceId, workspaceId))
          .pipe(
            Effect.map(rows =>
              rows.map(row => ({
                initiativeId: InitiativeId.make(row.initiativeId),
                projectId: ProjectId.make(row.projectId)
              }))
            ),
            Effect.orDie
          )
    })
  })
)
