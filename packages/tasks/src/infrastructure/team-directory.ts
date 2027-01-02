import { currentDate } from '@kitman/core/time'
import { createId } from '@kitman/core'
import { members, organizations, teamMembers, teams, users } from '@kitman/db'
import { enqueueTeamEmbeddingSourcesIn } from '@kitman/db/embeddings'
import { hasAttachedRunner, runnerReachChanged } from '@kitman/db/runner-reach'
import { and, asc, eq, inArray, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { TeamDirectory } from '../application'
import { TeamId, UserId } from '../domain'
import { TasksDb } from './db'

/** Better Auth's teams and team members, which the access context owns. */
export const TeamDirectoryLive = Layer.effect(
  TeamDirectory,
  Effect.gen(function* () {
    const db = yield* TasksDb
    const now = currentDate

    const peopleWhere = (where: SQL | undefined) =>
      db
        .select({ id: users.id, name: users.name, email: users.email, image: users.image })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(where)
        .orderBy(asc(users.name))
        .pipe(
          Effect.map(rows =>
            rows.map(row => ({
              id: UserId.make(row.id),
              name: row.name,
              email: row.email,
              ...(row.image === null ? undefined : { image: row.image })
            }))
          ),
          Effect.orDie
        )

    /** Who may read the Team changed, which an attached Runner's reach follows. */
    const readersChanged = (teamId: TeamId) =>
      Effect.gen(function* () {
        yield* db
          .update(organizations)
          .set(runnerReachChanged(yield* now))
          .where(
            and(
              inArray(
                organizations.id,
                db.select({ id: teams.organizationId }).from(teams).where(eq(teams.id, teamId))
              ),
              hasAttachedRunner
            )
          )
      })

    return TeamDirectory.of({
      members: workspaceId =>
        db
          .select({ teamId: teams.id, userId: teamMembers.userId })
          .from(teams)
          .innerJoin(teamMembers, eq(teamMembers.teamId, teams.id))
          .where(eq(teams.organizationId, workspaceId))
          .pipe(
            Effect.map(rows => {
              const members = new Map<TeamId, UserId[]>()

              for (const row of rows) {
                const teamId = TeamId.make(row.teamId)
                const ofTeam = members.get(teamId)

                if (ofTeam === undefined) members.set(teamId, [UserId.make(row.userId)])
                else ofTeam.push(UserId.make(row.userId))
              }

              return members
            }),
            Effect.orDie
          ),
      membersOf: (workspaceId, teamId) =>
        db
          .select({ userId: teamMembers.userId })
          .from(teamMembers)
          .innerJoin(teams, eq(teams.id, teamMembers.teamId))
          .where(and(eq(teamMembers.teamId, teamId), eq(teams.organizationId, workspaceId)))
          .pipe(
            Effect.map(rows => rows.map(row => UserId.make(row.userId))),
            Effect.orDie
          ),
      adminsOf: workspaceId =>
        db
          .select({ userId: members.userId })
          .from(members)
          .where(and(eq(members.organizationId, workspaceId), inArray(members.role, ['owner', 'admin'])))
          .pipe(
            Effect.map(rows => rows.map(row => UserId.make(row.userId))),
            Effect.orDie
          ),
      people: workspaceId => peopleWhere(eq(members.organizationId, workspaceId)),
      peopleAmong: (workspaceId, userIds) =>
        userIds.length === 0
          ? Effect.succeed([])
          : peopleWhere(and(eq(members.organizationId, workspaceId), inArray(members.userId, [...userIds]))),
      create: ({ workspaceId, name }) =>
        Effect.gen(function* () {
          const id = createId()
          const at = yield* now

          yield* db.insert(teams).values({ id, name, organizationId: workspaceId, createdAt: at, updatedAt: at })

          return TeamId.make(id)
        }).pipe(Effect.orDie),
      addMember: (teamId, userId) =>
        Effect.gen(function* () {
          yield* db.insert(teamMembers).values({ id: createId(), teamId, userId, createdAt: yield* now })
          yield* readersChanged(teamId)
        }).pipe(Effect.orDie),
      rename: (teamId, name) =>
        Effect.gen(function* () {
          yield* db
            .update(teams)
            .set({ name, updatedAt: yield* now })
            .where(eq(teams.id, teamId))
        }).pipe(Effect.orDie),
      setVisibility: (teamId, visibility) =>
        Effect.gen(function* () {
          const at = yield* now

          const [before] = yield* db
            .select({ organizationId: teams.organizationId, embeddingOptedOut: teams.embeddingOptedOut })
            .from(teams)
            .where(eq(teams.id, teamId))
            .for('update')
            .limit(1)

          yield* db
            .update(teams)
            .set({
              visibility,
              ...(visibility === 'workspace' ? { embeddingOptedOut: false } : undefined),
              updatedAt: at
            })
            .where(eq(teams.id, teamId))
          yield* readersChanged(teamId)

          if (visibility === 'workspace' && before?.embeddingOptedOut === true) {
            yield* enqueueTeamEmbeddingSourcesIn(db, before.organizationId, teamId, at)
          }
        }).pipe(Effect.orDie),
      teamsOf: (workspaceId, userId) =>
        db
          .select({ teamId: teams.id })
          .from(teamMembers)
          .innerJoin(teams, eq(teams.id, teamMembers.teamId))
          .where(and(eq(teams.organizationId, workspaceId), eq(teamMembers.userId, userId)))
          .orderBy(asc(teamMembers.createdAt), asc(teams.id))
          .pipe(
            Effect.map(rows => rows.map(row => TeamId.make(row.teamId))),
            Effect.orDie
          ),
      removeMember: (teamId, userId) =>
        db
          .delete(teamMembers)
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
          .pipe(Effect.andThen(readersChanged(teamId)), Effect.orDie)
    })
  })
)
