import { createId } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  members,
  missionMembers,
  missions,
  missionUpdates,
  missionPmPostGrants,
  milestones,
  runEvents,
  runs,
  tasks,
  visions
} from '@kitman/db'
import { deleteEmbeddingSourcesForMemoryScopeIn, enqueueAcceptedMemoriesForScopeIn } from '@kitman/db/embeddings'
import { readableMission, TeamReader } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray, isNotNull, isNull, not, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { MissionRepository } from '../application'
import { currentDate } from '../application/clock'
import {
  Mission,
  MissionId,
  MissionUpdate,
  MissionUpdateDraft,
  MissionUpdateId,
  MissionPmPostGrant,
  Milestone,
  type Drafter,
  MilestoneId,
  TaskId,
  TeamId,
  UserId,
  type MissionStatus
} from '../domain'
import { TasksDb } from './db'
import { makeDeliveryGrants } from './delivery-grants'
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
    ...(row.promise === null ? undefined : { promise: row.promise }),
    ...(row.gateTaskId === null ? undefined : { gateTaskId: TaskId.make(row.gateTaskId) }),
    ...(row.proposalId === null || row.proposalRevision === null
      ? undefined
      : { proposal: { id: row.proposalId, revision: row.proposalRevision } }),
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
            authorId: UserId.make(row.approvedByUserId ?? row.authorId),
            drafter: drafterOf(row),
            ...(row.autoPostGrantId === null
              ? undefined
              : { autoPosted: { grantId: row.autoPostGrantId, grantedBy: UserId.make(row.authorId) } }),
            health: row.health,
            note: row.note,
            postedAt: row.postedAt
          })
        ]
  )

/** A row written before drafters were kept names its author, or an agent. */
const drafterOf = (row: typeof missionUpdates.$inferSelect): Drafter =>
  row.draftedByUserId !== null
    ? { kind: 'person', userId: UserId.make(row.draftedByUserId) }
    : row.draftedByAgent === null && row.draftedAt === null
      ? { kind: 'person', userId: UserId.make(row.authorId) }
      : {
          kind: 'agent',
          agent: row.draftedByAgent ?? 'agent',
          ...(row.draftedByRunId === null ? undefined : { runId: row.draftedByRunId })
        }

const anyDraftFromRow = (row: typeof missionUpdates.$inferSelect) =>
  new MissionUpdateDraft({
    id: MissionUpdateId.make(row.id),
    projectId: MissionId.make(row.missionId),
    addresseeId: UserId.make(row.addresseeUserId ?? row.authorId),
    drafter: drafterOf(row),
    draftKey: row.draftKey ?? row.id,
    health: row.health,
    note: row.note,
    writtenFrom: row.writtenFromJson ?? { runs: 0, taskChanges: 0 },
    draftedAt: row.draftedAt ?? row.postedAt ?? new Date(0)
  })

const draftFromRow = (row: typeof missionUpdates.$inferSelect) =>
  row.postedAt !== null || row.draftedAt === null
    ? undefined
    : new MissionUpdateDraft({
        id: MissionUpdateId.make(row.id),
        projectId: MissionId.make(row.missionId),
        addresseeId: UserId.make(row.addresseeUserId ?? row.authorId),
        drafter: drafterOf(row),
        draftKey: row.draftKey ?? row.id,
        health: row.health,
        note: row.note,
        writtenFrom: row.writtenFromJson ?? { runs: 0, taskChanges: 0 },
        draftedAt: row.draftedAt
      })

const draftsFromRows = (rows: readonly (typeof missionUpdates.$inferSelect)[]) =>
  rows.flatMap(row => draftFromRow(row) ?? [])

const drafterColumns = (drafter: Drafter) =>
  drafter.kind === 'person'
    ? { draftedByUserId: drafter.userId }
    : { draftedByAgent: drafter.agent, draftedByRunId: drafter.runId ?? null }

const columns = (project: Mission) => ({
  name: project.name,
  description: project.description ?? null,
  leadId: project.leadId ?? null,
  status: project.status satisfies MissionStatus,
  targetDate: project.targetDate ?? null,
  plannedVersion: project.plannedVersion ?? null,
  promise: project.promise ?? null,
  gateTaskId: project.gateTaskId ?? null,
  visibility: project.visibility,
  revision: project.revision
})

export const MissionRepositoryLive = Layer.effect(
  MissionRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb
    const deliveryGrants = yield* makeDeliveryGrants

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

        if (project.milestones.length > 0)
          yield* db
            .insert(milestones)
            .values(
              project.milestones.map(milestone => ({
                id: milestone.id,
                missionId: project.id,
                name: milestone.name,
                position: milestone.position,
                targetDate: milestone.targetDate ?? null
              }))
            )
            .onConflictDoUpdate({
              target: milestones.id,
              set: {
                name: sql`excluded.name`,
                position: sql`excluded.position`,
                targetDate: sql`excluded.target_date`,
                updatedAt: sql`now()`
              }
            })
      })

    return MissionRepository.of({
      ...deliveryGrants,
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
          const [before] = yield* db
            .select({ visibility: missions.visibility })
            .from(missions)
            .where(and(eq(missions.id, project.id), eq(missions.revision, previousRevision)))
            .for('update')
            .limit(1)

          if (before === undefined) return false

          const saved = yield* db
            .update(missions)
            .set({
              ...columns(project),
              statusSince: sql`case when ${missions.status} = ${project.status} then ${missions.statusSince} else ${(yield* currentDate).toISOString()}::timestamp end`,
              updatedAt: sql`now()`
            })
            .where(and(eq(missions.id, project.id), eq(missions.revision, previousRevision)))
            .returning({ id: missions.id })

          if (saved.length === 0) return false

          yield* saveMilestones(project)
          yield* saveMembers(project)

          if (before.visibility === 'workspace' && project.visibility === 'private') {
            yield* deleteEmbeddingSourcesForMemoryScopeIn(db, project.workspaceId, 'mission', project.id)
          } else if (before.visibility === 'private' && project.visibility === 'workspace') {
            yield* enqueueAcceptedMemoriesForScopeIn(db, {
              workspaceId: project.workspaceId,
              scopeType: 'mission',
              scopeId: project.id
            })
          }

          yield* announced(project.workspaceId)

          return true
        }).pipe(Effect.orDie),
      delete: projectId =>
        db
          .delete(missions)
          .where(eq(missions.id, projectId))
          .returning({ workspaceId: missions.workspaceId })
          .pipe(
            Effect.flatMap(rows =>
              Effect.forEach(
                rows,
                row =>
                  Effect.gen(function* () {
                    yield* deleteEmbeddingSourcesForMemoryScopeIn(db, row.workspaceId, 'mission', projectId)
                    yield* announced(row.workspaceId)
                  }),
                { discard: true }
              )
            ),
            Effect.orDie
          ),
      lock: projectId =>
        db
          .select({ id: missions.id })
          .from(missions)
          .where(eq(missions.id, projectId))
          .for('update')
          .pipe(
            Effect.map(rows => rows.length > 0),
            Effect.orDie
          ),
      postUpdate: (workspaceId, update) =>
        Effect.gen(function* () {
          yield* db.insert(missionUpdates).values({
            id: update.id,
            workspaceId,
            missionId: update.projectId,
            authorId: update.authorId,
            approvedByUserId: update.authorId,
            ...drafterColumns(update.drafter),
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
      insertDraft: (workspaceId, draft) =>
        Effect.gen(function* () {
          const inserted = yield* db
            .insert(missionUpdates)
            .values({
              id: draft.id,
              workspaceId,
              missionId: draft.projectId,
              authorId: draft.addresseeId,
              addresseeUserId: draft.addresseeId,
              ...drafterColumns(draft.drafter),
              draftKey: draft.draftKey,
              health: draft.health,
              note: draft.note,
              draftedAt: draft.draftedAt,
              writtenFromJson: draft.writtenFrom
            })
            .onConflictDoNothing({ target: [missionUpdates.missionId, missionUpdates.draftKey] })
            .returning({ id: missionUpdates.id })

          if (inserted.length === 0) return false

          yield* drafted(workspaceId)

          return true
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
      byDraftKey: (projectId, draftKey) =>
        db
          .select()
          .from(missionUpdates)
          .where(and(eq(missionUpdates.missionId, projectId), eq(missionUpdates.draftKey, draftKey)))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? Option.none()
                : Option.some({
                    draft: anyDraftFromRow(row),
                    ...(row.postedAt === null ? undefined : { postedAt: row.postedAt }),
                    ...(row.autoPostGrantId === null
                      ? undefined
                      : { autoPosted: { grantId: row.autoPostGrantId, grantedBy: UserId.make(row.authorId) } })
                  })
            ),
            Effect.orDie
          ),
      draftsIn: projectId =>
        db
          .select()
          .from(missionUpdates)
          .where(and(eq(missionUpdates.missionId, projectId), isNull(missionUpdates.postedAt)))
          .orderBy(asc(missionUpdates.draftedAt), asc(missionUpdates.id))
          .pipe(Effect.map(draftsFromRows), Effect.orDie),
      readdressDraft: (draftId, addresseeId) =>
        db
          .update(missionUpdates)
          .set({ addresseeUserId: addresseeId, authorId: addresseeId })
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
      visionOwnerOf: projectId =>
        db
          .select({ ownerId: visions.ownerId })
          .from(missions)
          .innerJoin(visions, eq(visions.id, missions.visionId))
          .where(eq(missions.id, projectId))
          .pipe(
            Effect.map(([row]) => (row?.ownerId == null ? undefined : UserId.make(row.ownerId))),
            Effect.orDie
          ),
      deliveryOwnerOf: runId =>
        db
          .select({ triggerJson: runs.triggerJson })
          .from(runs)
          .where(eq(runs.id, runId))
          .pipe(
            Effect.map(([row]) => {
              const requestedBy = row?.triggerJson.metadata?.requestedByUserId

              return RuntimeType.isString(requestedBy) ? UserId.make(requestedBy) : undefined
            }),
            Effect.orDie
          ),
      seenBy: (projectId, userIds) =>
        Effect.forEach(userIds, userId =>
          db
            .select({ id: missions.id })
            .from(missions)
            .innerJoin(members, and(eq(members.organizationId, missions.workspaceId), eq(members.userId, userId)))
            .where(and(eq(missions.id, projectId), readableMission(missions.id, { person: userId })))
            .pipe(Effect.map(rows => (rows.length > 0 ? [userId] : [])))
        ).pipe(
          Effect.map(found => found.flat()),
          Effect.orDie
        ),
      noteDraftDropped: (runId, draft) =>
        Effect.gen(function* () {
          const [run] = yield* db
            .select({ workspaceId: runs.workspaceId, teamId: runs.teamId })
            .from(runs)
            .where(eq(runs.id, runId))
            .for('no key update')

          if (run === undefined) return

          const [last] = yield* db
            .select({ sequence: runEvents.sequence })
            .from(runEvents)
            .where(eq(runEvents.streamId, runId))
            .orderBy(desc(runEvents.sequence))
            .limit(1)

          const type = 'run.update_draft_discarded'

          yield* db.insert(runEvents).values({
            id: createId(),
            streamId: runId,
            sequence: (last?.sequence ?? 0) + 1,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            subjectJson: { kind: 'run', id: runId },
            rootRunId: runId,
            type,
            occurredAt: new Date(),
            dataJson: {
              type,
              value: {
                missionId: draft.projectId,
                draftId: draft.id,
                reason:
                  "Nobody who could approve it can see the Mission: not its lead, its Vision's owner or the Run's Delivery Owner"
              }
            }
          })
        }).pipe(Effect.orDie),
      draftsAddressedTo: (addresseeId, workspaceId) =>
        db
          .select()
          .from(missionUpdates)
          .where(
            and(
              eq(missionUpdates.addresseeUserId, addresseeId),
              isNull(missionUpdates.postedAt),
              workspaceId === undefined ? undefined : eq(missionUpdates.workspaceId, workspaceId)
            )
          )
          .pipe(Effect.map(draftsFromRows), Effect.orDie),
      draftsOf: (projectId, addresseeId) =>
        db
          .select()
          .from(missionUpdates)
          .where(
            and(
              eq(missionUpdates.missionId, projectId),
              eq(missionUpdates.addresseeUserId, addresseeId),
              isNull(missionUpdates.postedAt)
            )
          )
          .orderBy(asc(missionUpdates.draftedAt), asc(missionUpdates.id))
          .pipe(Effect.map(draftsFromRows), Effect.orDie),
      publishDraft: (workspaceId, update) =>
        Effect.gen(function* () {
          const saved = yield* db
            .update(missionUpdates)
            .set({
              authorId: update.authorId,
              approvedByUserId: update.authorId,
              health: update.health,
              note: update.note,
              postedAt: update.postedAt
            })
            .where(and(eq(missionUpdates.id, update.id), isNull(missionUpdates.postedAt)))
            .returning({ id: missionUpdates.id })

          if (saved.length === 0) return false
          yield* posted(workspaceId)

          return true
        }).pipe(Effect.orDie),
      autoPost: (workspaceId, draft, update) =>
        Effect.gen(function* () {
          const inserted = yield* db
            .insert(missionUpdates)
            .values({
              id: update.id,
              workspaceId,
              missionId: update.projectId,
              authorId: update.autoPosted?.grantedBy ?? update.authorId,
              ...drafterColumns(update.drafter),
              draftKey: draft.draftKey,
              health: update.health,
              note: update.note,
              draftedAt: draft.draftedAt,
              postedAt: update.postedAt,
              autoPostGrantId: update.autoPosted?.grantId ?? null,
              writtenFromJson: draft.writtenFrom
            })
            .onConflictDoNothing({ target: [missionUpdates.missionId, missionUpdates.draftKey] })
            .returning({ id: missionUpdates.id })

          if (inserted.length === 0) return false
          yield* posted(workspaceId)

          return true
        }).pipe(Effect.orDie),
      pmRunsOf: projectId =>
        db
          .select({ pmRunId: missions.pmRunId, pmChildRunId: missions.pmChildRunId })
          .from(missions)
          .where(eq(missions.id, projectId))
          .pipe(
            Effect.map(rows => rows.flatMap(row => [row.pmRunId, row.pmChildRunId].filter(id => id !== null))),
            Effect.orDie
          ),
      activeAutoPost: projectId =>
        db
          .select()
          .from(missionPmPostGrants)
          .where(and(eq(missionPmPostGrants.missionId, projectId), isNull(missionPmPostGrants.revokedAt)))
          .for('share')
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? Option.none()
                : Option.some(
                    new MissionPmPostGrant({
                      id: row.id,
                      projectId: MissionId.make(row.missionId),
                      grantedBy: UserId.make(row.grantedByUserId),
                      grantedAt: row.grantedAt
                    })
                  )
            ),
            Effect.orDie
          ),
      grantAutoPost: (workspaceId, grant) =>
        db
          .insert(missionPmPostGrants)
          .values({
            id: grant.id,
            workspaceId,
            missionId: grant.projectId,
            grantedByUserId: grant.grantedBy,
            grantedAt: grant.grantedAt
          })
          .onConflictDoNothing()
          .returning({ id: missionPmPostGrants.id })
          .pipe(
            Effect.map(rows => rows.length > 0),
            Effect.orDie
          ),
      revokeAutoPost: (projectId, revoked) =>
        db
          .update(missionPmPostGrants)
          .set({ revokedAt: revoked.at, revokedByUserId: revoked.by ?? null, revokedReason: revoked.reason })
          .where(and(eq(missionPmPostGrants.missionId, projectId), isNull(missionPmPostGrants.revokedAt)))
          .returning({ id: missionPmPostGrants.id })
          .pipe(
            Effect.map(rows => rows.length > 0),
            Effect.orDie
          ),
      lapseAutoPostLedBy: (leadId, workspaceId, lapsed) =>
        db
          .update(missionPmPostGrants)
          .set({ revokedAt: lapsed.at, revokedByUserId: null, revokedReason: lapsed.reason })
          .where(
            and(
              isNull(missionPmPostGrants.revokedAt),
              inArray(
                missionPmPostGrants.missionId,
                db
                  .select({ id: missions.id })
                  .from(missions)
                  .where(
                    and(
                      eq(missions.leadId, leadId),
                      workspaceId === undefined ? undefined : eq(missions.workspaceId, workspaceId)
                    )
                  )
              )
            )
          )
          .returning({ id: missionPmPostGrants.id })
          .pipe(
            Effect.map(rows => rows.length),
            Effect.orDie
          ),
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
