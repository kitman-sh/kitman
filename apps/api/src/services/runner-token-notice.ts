import { NotificationRepositoriesLength } from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import { integrations, members, repoBindings, teamMembers } from '@kitman/db'
import { readableTeam } from '@kitman/db/team-reader'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { and, asc, eq, inArray, ne } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { DbValue } from '../infra/db'
import { forgeConnectionSettings, reachesHost } from './forge-connection.service'
import { purposesWithoutToken, repositoriesAt } from './runner-access'

/** How long Runners still get a connection's own token once its people were told. */
const graceMs = 30 * 24 * 60 * 60 * 1_000

/**
 * Tells the Workspace's owners and admins, once, which repositories at the host of a GitLab connection already in use
 * need tokens entered, and answers with when its Runners stop getting the connection's own. Every connection in use at
 * the host gets that day, since a repository goes through another once its first is gone. A connection names no owner
 * of its own. The members of a private Team are told of its repositories when no owner or admin is one of them.
 */
export const tellOfRunnerTokens = (db: DbValue, connectionId: string) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const [asked] = yield* tx.select().from(integrations).where(eq(integrations.id, connectionId))

      if (asked === undefined) return null
      const { workspaceId } = asked

      const locked = yield* tx
        .select()
        .from(integrations)
        .where(
          and(
            eq(integrations.workspaceId, workspaceId),
            eq(integrations.provider, 'gitlab'),
            ne(integrations.status, 'disconnected')
          )
        )
        .orderBy(asc(integrations.id))
        .for('update')

      const connection = locked.find(row => row.id === connectionId)

      if (connection === undefined) return null

      if (!connection.runnerTokenNoticeDue) return connection.runnerTokenGraceEndsAt
      const { host } = forgeConnectionSettings(connection)
      const due = locked.filter(row => row.runnerTokenNoticeDue && reachesHost(row, host))
      const inUse = yield* repositoriesAt(tx, workspaceId, connection)
      const endsAt = inUse.length === 0 ? null : toDate((yield* currentDate).getTime() + graceMs)

      yield* tx
        .update(integrations)
        .set({ runnerTokenNoticeDue: false, runnerTokenGraceEndsAt: endsAt })
        .where(
          inArray(
            integrations.id,
            due.map(row => row.id)
          )
        )

      const withoutToken = yield* purposesWithoutToken(tx, inUse)
      const needing = inUse.filter(id => withoutToken.get(id)?.length !== 0)

      if (endsAt === null || needing.length === 0) return endsAt

      const readableBy = (userId: string, repoBindingIds: readonly string[]) =>
        tx
          .select({ id: repoBindings.id, owner: repoBindings.owner, name: repoBindings.name })
          .from(repoBindings)
          .where(
            and(inArray(repoBindings.id, [...repoBindingIds]), readableTeam(repoBindings.teamId, { person: userId }))
          )
          .orderBy(asc(repoBindings.owner), asc(repoBindings.name))

      const notifications = yield* Notifications

      const tell = (
        userId: string,
        readable: readonly { readonly owner: string; readonly name: string }[],
        total: number
      ) => {
        const repositories = readable
          .slice(0, NotificationRepositoriesLength)
          .map(({ owner, name }) => `${owner}/${name}`)

        const more = total - repositories.length

        return notifications.notify({
          kind: 'forge_tokens_needed',
          recipients: [UserId.make(userId)],
          workspaceId,
          subject: { kind: 'forge_connection', id: connection.id },
          cause: 'forge_tokens_needed',
          payload: {
            host,
            repositories,
            ...(more === 0 ? undefined : { moreRepositories: more }),
            endsAt: endsAt.toISOString()
          }
        })
      }

      const people = yield* tx
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.organizationId, workspaceId), inArray(members.role, ['owner', 'admin'])))

      const named = new Set<string>()

      for (const { userId } of people) {
        const readable = yield* readableBy(userId, needing)

        for (const { id } of readable) named.add(id)

        yield* tell(userId, readable, needing.length)
      }

      const unnamed = needing.filter(id => !named.has(id))

      if (unnamed.length === 0) return endsAt

      const theirMembers = yield* tx
        .selectDistinct({ userId: teamMembers.userId })
        .from(repoBindings)
        .innerJoin(teamMembers, eq(teamMembers.teamId, repoBindings.teamId))
        .innerJoin(members, and(eq(members.userId, teamMembers.userId), eq(members.organizationId, workspaceId)))
        .where(inArray(repoBindings.id, unnamed))

      for (const { userId } of theirMembers) {
        const readable = yield* readableBy(userId, unnamed)

        yield* tell(userId, readable, readable.length)
      }

      return endsAt
    })
  )
