import { NotificationRepositoriesLength } from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import { integrations, members, repoBindings } from '@kitman/db'
import { readableTeam } from '@kitman/db/team-reader'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { and, asc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { DbValue } from '../infra/db'
import { forgeConnectionSettings } from './forge-connection.service'
import { repositoriesThrough, repositoriesWithTokens } from './runner-access'

/** How long Runners still get a connection's own token once its people were told. */
const graceMs = 30 * 24 * 60 * 60 * 1_000

/**
 * Tells the Workspace's owners and admins, once, which repositories of a GitLab connection already in use need tokens
 * entered, and answers with when its Runners stop getting the connection's own. A connection names no owner of its own.
 */
export const tellOfRunnerTokens = (db: DbValue, connectionId: string) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const [connection] = yield* tx.select().from(integrations).where(eq(integrations.id, connectionId)).for('update')

      if (connection === undefined) return null

      if (!connection.runnerTokenNoticeDue) return connection.runnerTokenGraceEndsAt
      const { workspaceId } = connection
      const { host } = forgeConnectionSettings(connection)
      const inUse = yield* repositoriesThrough(tx, connection)
      const endsAt = inUse.length === 0 ? null : toDate((yield* currentDate).getTime() + graceMs)

      yield* tx
        .update(integrations)
        .set({ runnerTokenNoticeDue: false, runnerTokenGraceEndsAt: endsAt })
        .where(eq(integrations.id, connection.id))

      const withTokens = yield* repositoriesWithTokens(tx, inUse)
      const needing = inUse.filter(id => !withTokens.has(id))

      if (endsAt === null || needing.length === 0) return endsAt

      const people = yield* tx
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.organizationId, workspaceId), inArray(members.role, ['owner', 'admin'])))

      const notifications = yield* Notifications

      yield* Effect.forEach(
        people,
        ({ userId }) =>
          Effect.gen(function* () {
            const readable = yield* tx
              .select({ owner: repoBindings.owner, name: repoBindings.name })
              .from(repoBindings)
              .where(and(inArray(repoBindings.id, needing), readableTeam(repoBindings.teamId, { person: userId })))
              .orderBy(asc(repoBindings.owner), asc(repoBindings.name))

            const repositories = readable
              .slice(0, NotificationRepositoriesLength)
              .map(({ owner, name }) => `${owner}/${name}`)

            const more = needing.length - repositories.length

            yield* notifications.notify({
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
          }),
        { discard: true }
      )

      return endsAt
    })
  )
