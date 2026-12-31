import { missions, removedVisionLinks, visionMembers, visions } from '@kitman/db'
import { deleteEmbeddingSourcesForMemoryScopeIn, enqueueAcceptedMemoriesForScopeIn } from '@kitman/db/embeddings'
import { readableMission, readableVision, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { VisionRepository } from '../application'
import { Vision, VisionId, VisionNotFound, MissionId, MissionNotFound, UserId } from '../domain'
import { TasksDb } from './db'
import { announceSettings } from './task-live'

const visionFromRow = (row: typeof visions.$inferSelect, members: readonly (typeof visionMembers.$inferSelect)[]) =>
  new Vision({
    id: VisionId.make(row.id),
    workspaceId: row.workspaceId,
    name: row.name,
    ...(row.description === null ? undefined : { description: row.description }),
    ...(row.ownerId === null ? undefined : { ownerId: UserId.make(row.ownerId) }),
    status: row.status,
    ...(row.targetDate === null ? undefined : { targetDate: row.targetDate }),
    visibility: row.visibility,
    memberIds: members.flatMap(member => (member.visionId === row.id ? [UserId.make(member.userId)] : [])),
    ...(row.activatedAt === null ? undefined : { activatedAt: row.activatedAt }),
    ...(row.lastActivatedAt === null ? undefined : { lastActivatedAt: row.lastActivatedAt }),
    revision: row.revision
  })

const columns = (vision: Vision) => ({
  name: vision.name,
  description: vision.description ?? null,
  ownerId: vision.ownerId ?? null,
  status: vision.status,
  targetDate: vision.targetDate ?? null,
  visibility: vision.visibility,
  activatedAt: vision.activatedAt ?? null,
  lastActivatedAt: vision.lastActivatedAt ?? null,
  revision: vision.revision
})

export const VisionRepositoryLive = Layer.effect(
  VisionRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    const announced = (workspaceId: string, withProjects = false) =>
      announceSettings(db, {
        workspaceId,
        resource: 'visions',
        keys: [`workspace:${workspaceId}:visions`, ...(withProjects ? [`workspace:${workspaceId}:projects`] : [])]
      })

    const assembled = (rows: readonly (typeof visions.$inferSelect)[]) =>
      rows.length === 0
        ? Effect.succeed([])
        : Effect.map(
            db
              .select()
              .from(visionMembers)
              .where(
                inArray(
                  visionMembers.visionId,
                  rows.map(row => row.id)
                )
              )
              .orderBy(asc(visionMembers.createdAt), asc(visionMembers.userId)),
            members => rows.map(row => visionFromRow(row, members))
          )

    const saveMembers = (vision: Vision) =>
      Effect.gen(function* () {
        yield* db
          .delete(visionMembers)
          .where(
            and(
              eq(visionMembers.visionId, vision.id),
              vision.memberIds.length === 0 ? undefined : notInArray(visionMembers.userId, [...vision.memberIds])
            )
          )

        if (vision.memberIds.length > 0)
          yield* db
            .insert(visionMembers)
            .values(vision.memberIds.map(userId => ({ visionId: vision.id, userId })))
            .onConflictDoNothing()
      })

    /**
     * Waits out a concurrent visibility or member change to either side, Vision first as deleting a Vision does,
     * so the access check in the next statement reads what that change committed.
     */
    const lockedForAssignment = (vision: Vision, projectId: MissionId) =>
      Effect.gen(function* () {
        yield* db.select({ id: visions.id }).from(visions).where(eq(visions.id, vision.id)).for('share')
        yield* db.select({ id: missions.id }).from(missions).where(eq(missions.id, projectId)).for('update')
      })

    /** The Project's current Vision, once the reader can still see both sides after waiting out a concurrent change. */
    const assignableProject = (vision: Vision, projectId: MissionId) =>
      Effect.gen(function* () {
        const reader = yield* TeamReader

        const [readable, project] = yield* Effect.orDie(
          Effect.gen(function* () {
            yield* lockedForAssignment(vision, projectId)

            const [readable] = yield* db
              .select({ id: visions.id })
              .from(visions)
              .where(and(eq(visions.id, vision.id), readableVision(visions.id, reader)))

            const [project] = yield* db
              .select({ visionId: missions.visionId })
              .from(missions)
              .where(and(eq(missions.id, projectId), readableMission(missions.id, reader)))

            return [readable, project] as const
          })
        )

        if (readable === undefined) return yield* new VisionNotFound({ visionId: vision.id })

        if (project === undefined) return yield* new MissionNotFound({ projectId })

        return project
      })

    return VisionRepository.of({
      inWorkspace: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(visions)
            .where(and(eq(visions.workspaceId, workspaceId), readableVision(visions.id, reader)))
            .orderBy(asc(sql`lower(${visions.name})`), asc(visions.id))
        ).pipe(Effect.flatMap(assembled), Effect.orDie),
      find: visionId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select()
            .from(visions)
            .where(and(eq(visions.id, visionId), readableVision(visions.id, reader)))
        ).pipe(
          Effect.flatMap(assembled),
          Effect.map(([found]) => Option.fromUndefinedOr(found)),
          Effect.orDie
        ),
      insert: vision =>
        Effect.gen(function* () {
          yield* db.insert(visions).values({ id: vision.id, workspaceId: vision.workspaceId, ...columns(vision) })
          yield* saveMembers(vision)
          yield* announced(vision.workspaceId)
        }).pipe(Effect.orDie),
      update: (vision, previousRevision) =>
        Effect.gen(function* () {
          const [before] = yield* db
            .select({ visibility: visions.visibility })
            .from(visions)
            .where(and(eq(visions.id, vision.id), eq(visions.revision, previousRevision)))
            .for('update')
            .limit(1)

          if (before === undefined) return false

          const saved = yield* db
            .update(visions)
            .set({ ...columns(vision), updatedAt: sql`now()` })
            .where(and(eq(visions.id, vision.id), eq(visions.revision, previousRevision)))
            .returning({ id: visions.id })

          if (saved.length === 0) return false

          yield* saveMembers(vision)

          if (before.visibility === 'workspace' && vision.visibility === 'private') {
            yield* deleteEmbeddingSourcesForMemoryScopeIn(db, vision.workspaceId, 'vision', vision.id)
          } else if (before.visibility === 'private' && vision.visibility === 'workspace') {
            yield* enqueueAcceptedMemoriesForScopeIn(db, {
              workspaceId: vision.workspaceId,
              scopeType: 'vision',
              scopeId: vision.id
            })
          }

          // Project reads name the Vision and show its removed links only to its readers.
          yield* announced(vision.workspaceId, true)

          return true
        }).pipe(Effect.orDie),
      delete: vision =>
        Effect.gen(function* () {
          const deleted = yield* db
            .delete(visions)
            .where(eq(visions.id, vision.id))
            .returning({ workspaceId: visions.workspaceId })

          if (deleted.length > 0) {
            yield* deleteEmbeddingSourcesForMemoryScopeIn(db, vision.workspaceId, 'vision', vision.id)
          }

          yield* announced(vision.workspaceId, true)
        }).pipe(Effect.orDie),
      link: (vision, projectId) =>
        Effect.gen(function* () {
          const current = yield* assignableProject(vision, projectId)

          if (current.visionId === vision.id) return false

          const replacedId = current.visionId

          return yield* Effect.orDie(
            Effect.gen(function* () {
              yield* db.update(missions).set({ visionId: vision.id }).where(eq(missions.id, projectId))
              yield* announced(vision.workspaceId, true)

              if (replacedId === null) return {}

              const [replaced] = yield* db
                .select({ visibility: visions.visibility })
                .from(visions)
                .where(eq(visions.id, replacedId))

              return { replaced: { id: VisionId.make(replacedId), visibility: replaced?.visibility ?? 'private' } }
            })
          )
        }),
      unlink: (vision, projectId) =>
        Effect.gen(function* () {
          const current = yield* assignableProject(vision, projectId)

          if (current.visionId !== vision.id) return false

          yield* Effect.orDie(db.update(missions).set({ visionId: null }).where(eq(missions.id, projectId)))
          yield* Effect.orDie(announced(vision.workspaceId, true))

          return true
        }),
      assignment: (vision, projectId) =>
        Effect.gen(function* () {
          yield* assignableProject(vision, projectId)

          const [row] = yield* Effect.orDie(
            db
              .select({
                leadId: missions.leadId,
                visionId: missions.visionId,
                ownerId: visions.ownerId,
                pmRunId: missions.pmRunId
              })
              .from(missions)
              .leftJoin(visions, eq(visions.id, missions.visionId))
              .where(eq(missions.id, projectId))
          )

          return {
            ...(row?.leadId == null ? undefined : { leadId: UserId.make(row.leadId) }),
            ...(row?.pmRunId == null ? undefined : { pmRunId: row.pmRunId }),
            ...(row?.visionId == null
              ? undefined
              : {
                  served: {
                    id: VisionId.make(row.visionId),
                    ...(row.ownerId === null ? undefined : { ownerId: UserId.make(row.ownerId) })
                  }
                })
          }
        }),
      links: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select({ visionId: missions.visionId, projectId: missions.id })
            .from(missions)
            .where(
              and(
                eq(missions.workspaceId, workspaceId),
                isNotNull(missions.visionId),
                readableMission(missions.id, reader),
                readableVision(missions.visionId, reader)
              )
            )
        ).pipe(
          Effect.map(rows =>
            rows.flatMap(row =>
              row.visionId === null
                ? []
                : [{ visionId: VisionId.make(row.visionId), projectId: MissionId.make(row.projectId) }]
            )
          ),
          Effect.orDie
        ),
      removedLinks: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select({
              projectId: removedVisionLinks.missionId,
              projectName: missions.name,
              visionId: removedVisionLinks.visionId,
              visionName: visions.name,
              linkedAt: removedVisionLinks.linkedAt,
              removedAt: removedVisionLinks.removedAt
            })
            .from(removedVisionLinks)
            .innerJoin(missions, eq(missions.id, removedVisionLinks.missionId))
            .innerJoin(visions, eq(visions.id, removedVisionLinks.visionId))
            .where(
              and(
                eq(missions.workspaceId, workspaceId),
                readableMission(missions.id, reader),
                readableVision(visions.id, reader)
              )
            )
            .orderBy(
              asc(removedVisionLinks.linkedAt),
              asc(removedVisionLinks.visionId),
              asc(removedVisionLinks.missionId)
            )
        ).pipe(
          Effect.map(rows =>
            rows.map(row => ({
              ...row,
              projectId: MissionId.make(row.projectId),
              visionId: VisionId.make(row.visionId)
            }))
          ),
          Effect.orDie
        )
    })
  })
)
