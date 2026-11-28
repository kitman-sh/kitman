import { projectMembers, projects, projectUpdates, milestones, tasks } from '@kitman/db'
import { readableProject, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNotNull, isNull, not, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { ProjectRepository } from '../application'
import {
  Project,
  ProjectId,
  ProjectUpdate,
  ProjectUpdateDraft,
  ProjectUpdateId,
  Milestone,
  MilestoneId,
  TeamId,
  UserId,
  type ProjectStatus
} from '../domain'
import { TasksDb } from './db'
import { announceSettings } from './task-live'

const projectFromRows = (
  row: typeof projects.$inferSelect,
  stages: readonly (typeof milestones.$inferSelect)[],
  members: readonly (typeof projectMembers.$inferSelect)[]
) =>
  new Project({
    id: ProjectId.make(row.id),
    workspaceId: row.workspaceId,
    name: row.name,
    ...(row.description === null ? undefined : { description: row.description }),
    ...(row.leadId === null ? undefined : { leadId: UserId.make(row.leadId) }),
    status: row.status,
    ...(row.targetDate === null ? undefined : { targetDate: row.targetDate }),
    milestones: stages.flatMap(stage =>
      stage.projectId === row.id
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
    memberIds: members.flatMap(member => (member.projectId === row.id ? [UserId.make(member.userId)] : [])),
    revision: row.revision
  })

const updatesFromRows = (rows: readonly (typeof projectUpdates.$inferSelect)[]) =>
  rows.flatMap(row =>
    row.postedAt === null
      ? []
      : [
          new ProjectUpdate({
            id: ProjectUpdateId.make(row.id),
            projectId: ProjectId.make(row.projectId),
            authorId: UserId.make(row.authorId),
            health: row.health,
            note: row.note,
            postedAt: row.postedAt
          })
        ]
  )

const draftFromRow = (row: typeof projectUpdates.$inferSelect) =>
  row.postedAt !== null || row.draftedAt === null
    ? undefined
    : new ProjectUpdateDraft({
        id: ProjectUpdateId.make(row.id),
        projectId: ProjectId.make(row.projectId),
        ownerId: UserId.make(row.authorId),
        health: row.health,
        note: row.note,
        writtenFrom: row.writtenFromJson ?? { runs: 0, taskChanges: 0 },
        draftedAt: row.draftedAt
      })

const draftsFromRows = (rows: readonly (typeof projectUpdates.$inferSelect)[]) =>
  rows.flatMap(row => draftFromRow(row) ?? [])

const columns = (project: Project) => ({
  name: project.name,
  description: project.description ?? null,
  leadId: project.leadId ?? null,
  status: project.status satisfies ProjectStatus,
  targetDate: project.targetDate ?? null,
  visibility: project.visibility,
  revision: project.revision
})

export const ProjectRepositoryLive = Layer.effect(
  ProjectRepository,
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
        keys: [`workspace:${workspaceId}:projects`, `workspace:${workspaceId}:initiatives`]
      })

    const drafted = (workspaceId: string) =>
      announceSettings(db, { workspaceId, resource: 'projects', keys: [`workspace:${workspaceId}:projects`] })

    const assembled = (rows: readonly (typeof projects.$inferSelect)[]) => {
      const ids = rows.map(row => row.id)

      return rows.length === 0
        ? Effect.succeed([])
        : Effect.map(
            Effect.all(
              [
                db
                  .select()
                  .from(milestones)
                  .where(inArray(milestones.projectId, ids))
                  .orderBy(asc(milestones.position), asc(milestones.id)),
                db
                  .select()
                  .from(projectMembers)
                  .where(inArray(projectMembers.projectId, ids))
                  .orderBy(asc(projectMembers.createdAt), asc(projectMembers.userId))
              ],
              { concurrency: 'unbounded' }
            ),
            ([stages, members]) => rows.map(row => projectFromRows(row, stages, members))
          )
    }

    const saveMembers = (project: Project) =>
      Effect.gen(function* () {
        yield* db
          .delete(projectMembers)
          .where(
            and(
              eq(projectMembers.projectId, project.id),
              project.memberIds.length === 0 ? undefined : notInArray(projectMembers.userId, [...project.memberIds])
            )
          )

        if (project.memberIds.length > 0)
          yield* db
            .insert(projectMembers)
            .values(project.memberIds.map(userId => ({ projectId: project.id, userId })))
            .onConflictDoNothing()
      })

    const saveMilestones = (project: Project) =>
      Effect.gen(function* () {
        const ids = project.milestones.map(milestone => milestone.id)

        yield* db
          .delete(milestones)
          .where(
            and(eq(milestones.projectId, project.id), ids.length === 0 ? undefined : notInArray(milestones.id, ids))
          )

        for (const milestone of project.milestones) {
          const fields = {
            name: milestone.name,
            position: milestone.position,
            targetDate: milestone.targetDate ?? null
          }

          yield* db
            .insert(milestones)
            .values({ id: milestone.id, projectId: project.id, ...fields })
            .onConflictDoUpdate({ target: milestones.id, set: { ...fields, updatedAt: sql`now()` } })
        }
      })

    return ProjectRepository.of({
      inWorkspace: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(projects)
            .where(and(eq(projects.workspaceId, workspaceId), readableProject(projects.id, reader)))
            .orderBy(asc(sql`lower(${projects.name})`), asc(projects.id))
        ).pipe(Effect.flatMap(assembled), Effect.orDie),
      find: projectId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(projects)
            .where(and(eq(projects.id, projectId), readableProject(projects.id, reader)))
        ).pipe(
          Effect.flatMap(assembled),
          Effect.map(([found]) => Option.fromUndefinedOr(found)),
          Effect.orDie
        ),
      hiddenIn: workspaceId =>
        Effect.flatMap(TeamReader, reader => {
          const readable = readableProject(projects.id, reader)

          return readable === undefined
            ? Effect.succeed(new Set<ProjectId>())
            : Effect.map(
                db
                  .select({ id: projects.id })
                  .from(projects)
                  .where(and(eq(projects.workspaceId, workspaceId), not(readable))),
                rows => new Set(rows.map(row => ProjectId.make(row.id)))
              )
        }).pipe(Effect.orDie),
      insert: project =>
        Effect.gen(function* () {
          yield* db.insert(projects).values({ id: project.id, workspaceId: project.workspaceId, ...columns(project) })
          yield* saveMilestones(project)
          yield* saveMembers(project)
          yield* announced(project.workspaceId)
        }).pipe(Effect.orDie),
      update: (project, previousRevision) =>
        Effect.gen(function* () {
          const saved = yield* db
            .update(projects)
            .set({ ...columns(project), updatedAt: sql`now()` })
            .where(and(eq(projects.id, project.id), eq(projects.revision, previousRevision)))
            .returning({ id: projects.id })

          if (saved.length === 0) return false

          yield* saveMilestones(project)
          yield* saveMembers(project)
          yield* announced(project.workspaceId)

          return true
        }).pipe(Effect.orDie),
      delete: projectId =>
        db
          .delete(projects)
          .where(eq(projects.id, projectId))
          .returning({ workspaceId: projects.workspaceId })
          .pipe(
            Effect.flatMap(rows => Effect.forEach(rows, row => announced(row.workspaceId), { discard: true })),
            Effect.orDie
          ),
      postUpdate: (workspaceId, update) =>
        Effect.gen(function* () {
          yield* db.insert(projectUpdates).values({
            id: update.id,
            workspaceId,
            projectId: update.projectId,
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
          .from(projectUpdates)
          .where(and(eq(projectUpdates.projectId, projectId), isNotNull(projectUpdates.postedAt)))
          .pipe(Effect.map(updatesFromRows), Effect.orDie),
      // ponytail: reads every Update in the Workspace for each Project's latest; read only the newest per Project if that grows.
      updatesIn: workspaceId =>
        db
          .select()
          .from(projectUpdates)
          .where(and(eq(projectUpdates.workspaceId, workspaceId), isNotNull(projectUpdates.postedAt)))
          .pipe(Effect.map(updatesFromRows), Effect.orDie),
      insertDraft: (workspaceId, draft, runId) =>
        Effect.gen(function* () {
          yield* db.insert(projectUpdates).values({
            id: draft.id,
            workspaceId,
            projectId: draft.projectId,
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
          .from(projectUpdates)
          .where(and(eq(projectUpdates.id, draftId), isNull(projectUpdates.postedAt)))
          .pipe(
            Effect.map(rows => Option.fromUndefinedOr(draftsFromRows(rows)[0])),
            Effect.orDie
          ),
      draftByRun: runId =>
        db
          .select()
          .from(projectUpdates)
          .where(and(eq(projectUpdates.draftedByRunId, runId), isNull(projectUpdates.postedAt)))
          .pipe(
            Effect.map(rows => Option.fromUndefinedOr(draftsFromRows(rows)[0])),
            Effect.orDie
          ),
      draftsOf: (projectId, ownerId) =>
        db
          .select()
          .from(projectUpdates)
          .where(
            and(
              eq(projectUpdates.projectId, projectId),
              eq(projectUpdates.authorId, ownerId),
              isNull(projectUpdates.postedAt)
            )
          )
          .orderBy(asc(projectUpdates.draftedAt), asc(projectUpdates.id))
          .pipe(Effect.map(draftsFromRows), Effect.orDie),
      publishDraft: (workspaceId, update) =>
        Effect.gen(function* () {
          const saved = yield* db
            .update(projectUpdates)
            .set({ health: update.health, note: update.note, postedAt: update.postedAt })
            .where(and(eq(projectUpdates.id, update.id), isNull(projectUpdates.postedAt)))
            .returning({ id: projectUpdates.id })

          if (saved.length === 0) return false
          yield* posted(workspaceId)

          return true
        }).pipe(Effect.orDie),
      discardDraft: draftId =>
        db
          .delete(projectUpdates)
          .where(and(eq(projectUpdates.id, draftId), isNull(projectUpdates.postedAt)))
          .returning({ workspaceId: projectUpdates.workspaceId })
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
            projectId: tasks.projectId,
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
                tasks.projectId,
                db.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, workspaceId))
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
                        projectId: ProjectId.make(row.projectId),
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
