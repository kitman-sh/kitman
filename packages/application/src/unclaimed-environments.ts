import type { ReportedUnclaimedEnvironment, UnclaimedEnvironments } from '@kitman/core/runner-environment'
import { currentDate, earlierDate, parseDate } from '@kitman/core/time'
import { repoBindings, runnerUnclaimedEnvironments } from '@kitman/db'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { readableRepositories } from './readable-repositories'

/** The stored value of `column`, or the one reported now where there is none. */
const firstReported = (column: AnyPgColumn) => sql`coalesce(${column}, excluded.${sql.identifier(column.name)})`

/**
 * Stores when an Environment that a Runner made without a claim came to a state, each state once. One in a repository
 * outside `workspaceIds`, those the Runner works in, or in one that is gone, is dropped: refusing it would have the
 * Runner send it for ever.
 */
export const recordUnclaimedEnvironment = (
  db: Pick<Transaction, 'select' | 'insert'>,
  input: {
    readonly runnerId: string
    readonly workspaceIds: readonly string[]
    readonly reported: ReportedUnclaimedEnvironment
  }
) =>
  Effect.gen(function* () {
    const { runnerId, workspaceIds, reported } = input

    const [served] = yield* db
      .select({ id: repoBindings.id })
      .from(repoBindings)
      .where(and(eq(repoBindings.id, reported.repoBindingId), inArray(repoBindings.workspaceId, workspaceIds)))

    if (served === undefined) return
    const now = yield* currentDate
    // A Runner's clock may run ahead; a leap second does not parse.
    const at = earlierDate(parseDate(reported.at) ?? now, now)

    yield* db
      .insert(runnerUnclaimedEnvironments)
      .values({
        runnerId,
        id: reported.id,
        kind: reported.kind,
        repoBindingId: reported.repoBindingId,
        workUnitId: reported.workUnitId ?? null,
        environment: reported.state === 'started' ? reported.environment : null,
        wantedAt: reported.state === 'wanted' ? at : null,
        startedAt: reported.state === 'started' ? at : null,
        endedAt: reported.state === 'ended' ? at : null
      })
      .onConflictDoUpdate({
        target: [runnerUnclaimedEnvironments.runnerId, runnerUnclaimedEnvironments.id],
        set: {
          environment: firstReported(runnerUnclaimedEnvironments.environment),
          wantedAt: firstReported(runnerUnclaimedEnvironments.wantedAt),
          startedAt: firstReported(runnerUnclaimedEnvironments.startedAt),
          endedAt: firstReported(runnerUnclaimedEnvironments.endedAt)
        }
      })
  })

/**
 * The Environments a Runner wants or runs now without a claim, the longest first. Those in a repository outside
 * `workspaceIds`, or that the TeamReader may not read, are only counted.
 */
export const unclaimedEnvironmentsOf = (
  db: Pick<Transaction, 'select'>,
  { runnerId, workspaceIds }: { readonly runnerId: string; readonly workspaceIds: readonly string[] }
) =>
  Effect.gen(function* () {
    const { kind, repoBindingId, startedAt, wantedAt } = runnerUnclaimedEnvironments

    const open = yield* db
      .select({ kind, repoBindingId, startedAt, wantedAt })
      .from(runnerUnclaimedEnvironments)
      .where(and(eq(runnerUnclaimedEnvironments.runnerId, runnerId), isNull(runnerUnclaimedEnvironments.endedAt)))
      .orderBy(asc(sql`coalesce(${startedAt}, ${wantedAt})`), asc(runnerUnclaimedEnvironments.id))

    const repositories = open.length === 0 ? new Map<string, never>() : yield* readableRepositories(db, workspaceIds)

    const items = open.flatMap((environment): UnclaimedEnvironments['items'] => {
      const repository = repositories.get(environment.repoBindingId)
      const since = environment.startedAt ?? environment.wantedAt

      return repository === undefined || since === null
        ? []
        : [
            {
              kind: environment.kind,
              repository,
              state: environment.startedAt === null ? 'wanted' : 'running',
              since: since.toISOString()
            }
          ]
    })

    return { items, hidden: open.length - items.length } satisfies UnclaimedEnvironments
  })
