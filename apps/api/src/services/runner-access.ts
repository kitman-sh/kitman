import type { RepoTokenPurpose, RunnerAccess } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { integrations, repoBindings, repoTokens } from '@kitman/db'
import { and, asc, eq, gt, inArray, isNull, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { DbValue } from '../infra/db'
import { forgeConnectionSettings, reachesHost } from './forge-connection.service'

type RepoBindingRow = typeof repoBindings.$inferSelect

type Reader = Pick<DbValue, 'select'>

/** The Workspace's working connections to a GitLab, in the order a repository takes the first that reaches its host. */
const gitlabConnections = (db: Reader, workspaceId: string) =>
  db
    .select()
    .from(integrations)
    .where(
      and(
        eq(integrations.workspaceId, workspaceId),
        eq(integrations.provider, 'gitlab'),
        eq(integrations.status, 'connected')
      )
    )
    .orderBy(asc(integrations.createdAt), asc(integrations.id))

/** The active repositories whose Runners go through this connection, by id. */
export const repositoriesThrough = (db: Reader, connection: typeof integrations.$inferSelect) =>
  Effect.gen(function* () {
    const { host } = forgeConnectionSettings(connection)
    const first = (yield* gitlabConnections(db, connection.workspaceId)).find(row => reachesHost(row, host))

    if (first?.id !== connection.id) return []

    const active = yield* db
      .select({ id: repoBindings.id, host: repoBindings.host })
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.workspaceId, connection.workspaceId),
          eq(repoBindings.provider, 'gitlab'),
          eq(repoBindings.status, 'active')
        )
      )

    return active.flatMap(binding => (reachesHost(connection, binding.host) ? [binding.id] : []))
  })

/** The repositories, of these, with an entered token for each of a Runner's purposes that has not ended. */
export const repositoriesWithTokens = (db: Reader, repoBindingIds: readonly string[]) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ repoBindingId: repoTokens.repoBindingId, purpose: repoTokens.purpose })
      .from(repoTokens)
      .where(
        and(
          inArray(repoTokens.repoBindingId, [...repoBindingIds]),
          inArray(repoTokens.purpose, ['fetch', 'push']),
          or(isNull(repoTokens.endsAt), gt(repoTokens.endsAt, yield* currentDate))
        )
      )

    const holding = (purpose: RepoTokenPurpose) =>
      new Set(rows.flatMap(row => (row.purpose === purpose ? [row.repoBindingId] : [])))

    const [fetch, push] = [holding('fetch'), holding('push')]

    return new Set(repoBindingIds.filter(id => fetch.has(id) && push.has(id)))
  })

const stateOf = (
  connection: typeof integrations.$inferSelect,
  binding: RepoBindingRow,
  now: Date
): RunnerAccess | undefined => {
  if (connection.makesRunnerTokens === null) return undefined

  if (connection.makesRunnerTokens) return { state: binding.runnerTokenRefusedAt === null ? 'made' : 'missing' }
  const endsAt = connection.runnerTokenGraceEndsAt

  return endsAt !== null && endsAt > now ? { state: 'connection', endsAt: endsAt.toISOString() } : { state: 'missing' }
}

/** What a Runner's transfers of each active GitLab repository of one Workspace use, by its id, from what Kitman last read. */
export const runnerAccessOf = (db: Reader, workspaceId: string, bindings: readonly RepoBindingRow[]) =>
  Effect.gen(function* () {
    const asked = bindings.filter(binding => binding.provider === 'gitlab' && binding.status === 'active')

    if (asked.length === 0) return new Map<string, RunnerAccess>()

    const connections = yield* gitlabConnections(db, workspaceId)

    const entered = yield* repositoriesWithTokens(
      db,
      asked.map(binding => binding.id)
    )

    const now = yield* currentDate

    return new Map(
      asked.flatMap(binding => {
        const connection = connections.find(row => reachesHost(row, binding.host))

        if (connection === undefined) return []
        const access = entered.has(binding.id) ? { state: 'entered' as const } : stateOf(connection, binding, now)

        return access === undefined ? [] : [[binding.id, access] as const]
      })
    )
  })
