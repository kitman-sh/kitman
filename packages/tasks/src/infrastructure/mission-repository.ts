import { missionMembers, missions, missionUpdates, milestones, tasks } from '@kitman/db'
import { readableMission, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNotNull, isNull, not, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { MissionRepository } from '../application'
import {
  Mission,
  MissionId,
  MissionUpdate,
  MissionUpdateDraft,
  MissionUpdateId,
  Milestone,
  MilestoneId,
  TeamId,
  UserId,
  type MissionStatus
} from '../domain'
import { TasksDb } from './db'
import { announceSettings } from './task-live'

const projectFromRows = (
  row: typeof missions.$inferSelect,
  stages: readonly (typeof milestones.$inferSelect)[],
  members: readonly (typeof missionMembers.$inferSelect)[]
) =>
  new Mission({
    id: MissionId.make(row.id),
    workspaceId: row.workspaceId,
    name: row.name,
    ...(row.description === null ? undefined : { description: row.description }),
    ...(row.leadId === null ? undefined : { leadId: UserId.make(row.leadId) }),
    status: row.status,
    ...(row.targetDate === null ? undefined : { targetDate: row.targetDate }),
    ...(row.plannedVersion === null ? undefined : { plannedVersion: row.plannedVersion }),
    milestones: stages.flatMap(stage =>
      stage.missionId === row.id
        ? [
            new Milestone({
              id: MilestoneId.make(stage.id),
              name: stage.name,
              position: stage.position,
              ...(stage.targetDate === null ? undefined : { targetDate: stage.targetDate })
            })
          ]
        : []
    ),
    visibility: row.visibility,
    memberIds: members.flatMap(member => (member.missionId === row.id ? [UserId.make(member.userId)] : [])),
    revision: row.revision
  })

const updatesFromRows = (rows: readonly (typeof missionUpdates.$inferSelect)[]) =>
  rows.flatMap(row =>
    row.postedAt === null
      ? []
      : [
          new MissionUpdate({
            id: MissionUpdateId.make(row.id),
            projectId: MissionId.make(row.missionId),
            authorId: UserId.make(row.authorId),
            health: row.health,
            note: row.note,
            postedAt: row.postedAt
          })
        ]
  )

const draftFromRow = (row: typeof missionUpdates.$inferSelect) =>
  row.postedAt !== null || row.draftedAt === null
    ? undefined
    : new MissionUpdateDraft({
        id: MissionUpdateId.make(row.id),
        projectId: MissionId.make(row.missionId),
        ownerId: UserId.make(row.authorId),
        health: row.health,
        note: row.note,
        writtenFrom: row.writtenFromJson ?? { runs: 0, taskChanges: 0 },
        draftedAt: row.draftedAt
      })

const draftsFromRows = (rows: readonly (typeof missionUpdates.$inferSelect)[]) =>
  rows.flatMap(row => draftFromRow(row) ?? [])

const columns = (project: Mission) => ({
  name: project.name,
  description: project.description ?? null,
  leadId: project.leadId ?? null,
  status: project.status satisfies MissionStatus,
  targetDate: project.targetDate ?? null,
  plannedVersion: project.plannedVersion ?? null,
  visibility: project.visibility,
  revision: project.revision
})

export const MissionRepositoryLive = Layer.effect(
  MissionRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    /** Tasks show their Project and Milestone on every list, so the Workspace's reads are all read again. */
    const announced = (workspaceId: string) =>
      announceSettings(db, {
        workspaceId,
        resource: 'projects',
        keys: [`workspace:${workspaceId}:projects`, `workspace:${workspaceId}`]
      })

    const posted = (workspaceId: string) =>
      announceSettings(db, {
        workspaceId,
        resource: 'projects',
        keys: [`workspace:${workspaceId}:projects`, `workspace:${workspaceId}:visions`]
      })

    const drafted = (workspaceId: string) =>
      announceSettings(db, { workspaceId, resource: 'projects', keys: [`workspace:${workspaceId}:projects`] })

    const assembled = (rows: readonly (typeof missions.$inferSelect)[]) => {
      const ids = rows.map(row => row.id)

      return rows.length === 0
        ? Effect.succeed([])
        : Effect.map(
            Effect.all(
              [
                db
                  .select()
                  .from(milestones)
                  .where(inArray(milestones.missionId, ids))
                  .orderBy(asc(milestones.position), asc(milestones.id)),
                db
                  .select()
                  .from(missionMembers)
                  .where(inArray(missionMembers.missionId, ids))
                  .orderBy(asc(missionMembers.createdAt), asc(missionMembers.userId))
              ],
              { concurrency: 'unbounded' }
            ),
            ([stages, members]) => rows.map(row => projectFromRows(row, stages, members))
          )
    }

    const saveMembers = (project: Mission) =>
      Effect.gen(function* () {
        yield* db
          .delete(missionMembers)
          .where(
            and(
              eq(missionMembers.missionId, project.id),
              project.memberIds.length === 0 ? undefined : notInArray(missionMembers.userId, [...project.memberIds])
            )
          )

        if (project.memberIds.length > 0)
          yield* db
            .insert(missionMembers)
            .values(project.memberIds.map(userId => ({ missionId: project.id, userId })))
            .onConflictDoNothing()
      })

    const saveMilestones = (project: Mission) =>
      Effect.gen(function* () {
        const ids = project.milestones.map(milestone => milestone.id)

        yield* db
          .delete(milestones)
          .where(
            and(eq(milestones.missionId, project.id), ids.length === 0 ? undefined : notInArray(milestones.id, ids))
          )

        for (const milestone of project.milestones) {
          const fields = {
            name: milestone.name,
            position: milestone.position,
            targetDate: milestone.targetDate ?? null
          }

          yield* db
            .insert(milestones)
            .values({ id: milestone.id, missionId: project.id, ...fields })
            .onConflictDoUpdate({ target: milestones.id, set: { ...fields, updatedAt: sql`now()` } })
        }
      })

    return MissionRepository.of({
      inWorkspace: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(missions)
            .where(and(eq(missions.workspaceId, workspaceId), readableMission(missions.id, reader)))
            .orderBy(asc(sql`lower(${missions.name})`), asc(missions.id))
        ).pipe(Effect.flatMap(assembled), Effect.orDie),
      find: projectId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(missions)
            .where(and(eq(missions.id, projectId), readableMission(missions.id, reader)))
        ).pipe(
          Effect.flatMap(assembled),
          Effect.map(([found]) => Option.fromUndefinedOr(found)),
          Effect.orDie
        ),
      hiddenIn: workspaceId =>
        Effect.flatMap(TeamReader, reader => {
          const readable = readableMission(missions.id, reader)

          return readable === undefined
            ? Effect.succeed(new Set<MissionId>())
            : Effect.map(
                db
                  .select({ id: missions.id })
                  .from(missions)
                  .where(and(eq(missions.workspaceId, workspaceId), not(readable))),
                rows => new Set(rows.map(row => MissionId.make(row.id)))
              )
        }).pipe(Effect.orDie),
      insert: project =>
        Effect.gen(function* () {
          yield* db.insert(missions).values({ id: project.id, workspaceId: project.workspaceId, ...columns(project) })
          yield* saveMilestones(project)
          yield* saveMembers(project)
          yield* announced(project.workspaceId)
        }).pipe(Effect.orDie),
      update: (project, previousRevision) =>
        Effect.gen(function* () {
          const saved = yield* db
            .update(missions)
            .set({ ...columns(project), updatedAt: sql`now()` })
            .where(and(eq(missions.id, project.id), eq(missions.revision, previousRevision)))
            .returning({ id: missions.id })

          if (saved.length === 0) return false

          yield* saveMilestones(project)
          yield* saveMembers(project)
          yield* announced(project.workspaceId)

          return true
        }).pipe(Effect.orDie),
      delete: projectId =>
        db
          .delete(missions)
          .where(eq(missions.id, projectId))
          .returning({ workspaceId: missions.workspaceId })
          .pipe(
            Effect.flatMap(rows => Effect.forEach(rows, row => announced(row.workspaceId), { discard: true })),
            Effect.orDie
          ),
      postUpdate: (workspaceId, update) =>
        Effect.gen(function* () {
          yield* db.insert(missionUpdates).values({
            id: update.id,
            workspaceId,
            missionId: update.projectId,
            authorId: update.authorId,
            health: update.health,
            note: update.note,
            postedAt: update.postedAt
          })
          yield* posted(workspaceId)
        }).pipe(Effect.orDie),
      updatesOf: projectId =>
        db
          .select()
          .from(missionUpdates)
          .where(and(eq(missionUpdates.missionId, projectId), isNotNull(missionUpdates.postedAt)))
          .pipe(Effect.map(updatesFromRows), Effect.orDie),
      // ponytail: reads every Update in the Workspace for each Project's latest; read only the newest per Project if that grows.
      updatesIn: workspaceId =>
        db
          .select()
          .from(missionUpdates)
          .where(and(eq(missionUpdates.workspaceId, workspaceId), isNotNull(missionUpdates.postedAt)))
          .pipe(Effect.map(updatesFromRows), Effect.orDie),
      insertDraft: (workspaceId, draft, runId) =>
        Effect.gen(function* () {
          yield* db.insert(missionUpdates).values({
            id: draft.id,
            workspaceId,
            missionId: draft.projectId,
            authorId: draft.ownerId,
            health: draft.health,
            note: draft.note,
            draftedAt: draft.draftedAt,
            draftedByRunId: runId ?? null,
            writtenFromJson: draft.writtenFrom
          })
          yield* drafted(workspaceId)
        }).pipe(Effect.orDie),
      findDraft: draftId =>
        db
          .select()
          .from(missionUpdates)
          .where(and(eq(missionUpdates.id, draftId), isNull(missionUpdates.postedAt)))
          .pipe(
            Effect.map(rows => Option.fromUndefinedOr(draftsFromRows(rows)[0])),
            Effect.orDie
          ),
      draftByRun: runId =>
        db
          .select()
          .from(missionUpdates)
          .where(and(eq(missionUpdates.draftedByRunId, runId), isNull(missionUpdates.postedAt)))
          .pipe(
            Effect.map(rows => Option.fromUndefinedOr(draftsFromRows(rows)[0])),
            Effect.orDie
          ),
      draftsOf: (projectId, ownerId) =>
        db
          .select()
          .from(missionUpdates)
          .where(
            and(
              eq(missionUpdates.missionId, projectId),
              eq(missionUpdates.authorId, ownerId),
              isNull(missionUpdates.postedAt)
            )
          )
          .orderBy(asc(missionUpdates.draftedAt), asc(missionUpdates.id))
          .pipe(Effect.map(draftsFromRows), Effect.orDie),
      publishDraft: (workspaceId, update) =>
        Effect.gen(function* () {
          const saved = yield* db
            .update(missionUpdates)
            .set({ health: update.health, note: update.note, postedAt: update.postedAt })
            .where(and(eq(missionUpdates.id, update.id), isNull(missionUpdates.postedAt)))
            .returning({ id: missionUpdates.id })

          if (saved.length === 0) return false
          yield* posted(workspaceId)

          return true
        }).pipe(Effect.orDie),
      discardDraft: draftId =>
        db
          .delete(missionUpdates)
          .where(and(eq(missionUpdates.id, draftId), isNull(missionUpdates.postedAt)))
          .returning({ workspaceId: missionUpdates.workspaceId })
          .pipe(
            Effect.flatMap(rows =>
              Effect.as(
                Effect.forEach(rows, row => drafted(row.workspaceId), { discard: true }),
                rows.length > 0
              )
            ),
            Effect.orDie
          ),
      plannedTasks: workspaceId =>
        db
          .select({
            projectId: tasks.missionId,
            milestoneId: tasks.milestoneId,
            teamId: tasks.teamId,
            stateCategory: tasks.stateCategory
          })
          .from(tasks)
          // Through the Workspace's Projects, so the Project index finds their Tasks, and none when it has none.
          .where(
            and(
              eq(tasks.workspaceId, workspaceId),
              inArray(
                tasks.missionId,
                db.select({ id: missions.id }).from(missions).where(eq(missions.workspaceId, workspaceId))
              )
            )
          )
          .pipe(
            Effect.map(rows =>
              rows.flatMap(row =>
                row.projectId === null
                  ? []
                  : [
                      {
                        projectId: MissionId.make(row.projectId),
                        teamId: TeamId.make(row.teamId),
                        stateCategory: row.stateCategory,
                        ...(row.milestoneId === null ? undefined : { milestoneId: MilestoneId.make(row.milestoneId) })
                      }
                    ]
              )
            ),
            Effect.orDie
          )
    })
  })
)
