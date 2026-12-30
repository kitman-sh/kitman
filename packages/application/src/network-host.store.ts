import {
  createId,
  isHostBlocked,
  unblockableReason,
  withoutBlockedHosts,
  type BlockedNetworkHost,
  type NetworkHostEffect,
  type NetworkHostQuery,
  type NetworkHostScope,
  type NetworkHostSummary,
  type UnblockableHosts
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { currentDate } from '@kitman/core/time'
import { auditEvents, networkHosts, runs } from '@kitman/db'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import { unsettledStatuses } from './program-run/shared'
import { requireRunResponder } from './run-responder'
import { harnessesOffered } from './runner-eligibility'
import { managesWorkspace, requireTeamResourceChangeable, type TeamResourceActor } from './team-resource'

export type NetworkHostChange = NetworkHostScope & {
  readonly workspaceId: string
  readonly host: string
  /** `allow` when left out. */
  readonly effect?: NetworkHostEffect
  readonly actor: TeamResourceActor
}

/** What a Work Unit may also reach, and what it may not whatever allows it. */
export type EffectiveNetworkHosts = {
  /** Without any host `blocked` covers. */
  readonly allowed: readonly string[]
  readonly blocked: readonly BlockedNetworkHost[]
}

/** Names a list of hosts, so whoever holds one knows whether it is still the list there is. */
export const networkHostsRevision = ({ allowed, blocked }: EffectiveNetworkHosts) =>
  digestSha256(
    encodeUnknownJsonStringSync([[...allowed].sort(), blocked.map(({ host, level }) => `${level} ${host}`).sort()]),
    'hex'
  )

type RunScope = {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly runId: string
}

export interface NetworkHostStoreValue {
  /**
   * Allows a host for a Workspace's, a Team's or a Run's agent Steps and checks, or blocks one for a Workspace's or
   * Team's. A Team's takes a member of that Team or a Workspace owner or admin; the Workspace's takes an owner or admin;
   * a Run's takes who may answer its Questions. Only a person changes any. A block of any of `NeverBlockedHosts` is
   * refused with the reason. Audited, and signalled to the Runners that hold work it applies to; adding a host twice
   * changes nothing.
   */
  readonly add: (input: NetworkHostChange) => Effect.Effect<NetworkHostSummary, Error>
  /** Takes an allowance or a block away again, by the same rule as `add`. Audited and signalled as there. */
  readonly remove: (input: NetworkHostChange) => Effect.Effect<void, Error>
  /**
   * The hosts of the Workspace and its Teams, or of one level, without those of Teams hidden from the viewer. A Run's
   * are listed only by its `runId`, settled or not, and not found when this fiber's `TeamReader` may not read it.
   */
  readonly list: (
    input: NetworkHostQuery & { readonly workspaceId: string; readonly hiddenTeamIds?: ReadonlySet<string> }
  ) => Effect.Effect<readonly NetworkHostSummary[], Error>
  /**
   * What a Step or check of a Run in `workspaceId` and `teamId` may also reach, besides its repository's
   * kitman.config.ts hosts, and may not. Allowances add up over the levels, and a block wins over them all. The hosts of
   * `runId` and of each Run above it count until that Run settles, and again once it is resumed.
   */
  readonly allowed: (input: RunScope) => Effect.Effect<EffectiveNetworkHosts, Error>
}

export class NetworkHostStore extends Context.Service<NetworkHostStore, NetworkHostStoreValue>()('NetworkHostStore') {}

export type NeverBlockedHostsValue = Pick<UnblockableHosts, 'kitman'> & {
  /** Where agents on these Harnesses reach their models. */
  readonly modelsOf: (harnesses: readonly string[]) => readonly string[]
}

/** What `NetworkHostStore` refuses to block: Kitman's hosts, and the models' of the Harnesses a Workspace's Runners offer. */
export class NeverBlockedHosts extends Context.Service<NeverBlockedHosts, NeverBlockedHostsValue>()(
  'NeverBlockedHosts'
) {}

const ofWorkspace = and(isNull(networkHosts.teamId), isNull(networkHosts.runId))

/** The Run and the Runs above it that have not settled. */
const unsettledLineage = (runId: string) => sql`(
  WITH RECURSIVE lineage(id, parent_run_id, status) AS (
    SELECT own.id, own.parent_run_id, own.status FROM ${runs} own WHERE own.id = ${runId}
    UNION ALL
    SELECT above.id, above.parent_run_id, above.status FROM ${runs} above JOIN lineage ON above.id = lineage.parent_run_id
  )
  SELECT lineage.id FROM lineage WHERE ${inArray(sql`lineage.status`, [...unsettledStatuses])}
)`

/** What `NetworkHostStore.allowed` answers. */
export const effectiveNetworkHosts = (
  db: Pick<Transaction, 'select'>,
  input: RunScope
): Effect.Effect<EffectiveNetworkHosts, Error> =>
  db
    .select({ host: networkHosts.host, effect: networkHosts.effect, teamId: networkHosts.teamId })
    .from(networkHosts)
    .where(
      and(
        eq(networkHosts.workspaceId, input.workspaceId),
        or(
          ofWorkspace,
          input.teamId === null ? undefined : eq(networkHosts.teamId, input.teamId),
          sql`${networkHosts.runId} IN ${unsettledLineage(input.runId)}`
        )
      )
    )
    .orderBy(asc(networkHosts.host))
    .pipe(
      Effect.map(rows => {
        const blocks = rows.filter(row => row.effect === 'block')
        const blockedByWorkspace = blocks.filter(row => row.teamId === null).map(row => row.host)
        const blocked = [...new Set(blocks.map(row => row.host))]
        const allowed = [...new Set(rows.filter(row => row.effect === 'allow').map(row => row.host))]

        return {
          allowed: withoutBlockedHosts(allowed, blocked),
          blocked: blocked.map(host => ({
            host,
            level: isHostBlocked(blockedByWorkspace, host) ? ('workspace' as const) : ('team' as const)
          }))
        }
      })
    )

/** Whose block covers all of `host`, the Workspace's before the Team's; undefined when none does. */
export const blockingLevelOf = (blocked: EffectiveNetworkHosts['blocked'], host: string) =>
  (['workspace', 'team'] as const).find(level =>
    isHostBlocked(
      blocked.filter(entry => entry.level === level).map(entry => entry.host),
      host
    )
  )

const levelIds = (row: Pick<typeof networkHosts.$inferSelect, 'teamId' | 'runId'>) => ({
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  ...(row.runId === null ? undefined : { runId: row.runId })
})

const summary = (row: typeof networkHosts.$inferSelect): NetworkHostSummary => ({
  host: row.host,
  effect: row.effect,
  ...levelIds(row),
  addedByActorType: row.addedByActorType,
  addedByActorId: row.addedByActorId,
  addedAt: row.addedAt.toISOString()
})

const levelOf = (scope: NetworkHostScope) =>
  'teamId' in scope
    ? eq(networkHosts.teamId, scope.teamId)
    : 'runId' in scope
      ? eq(networkHosts.runId, scope.runId)
      : ofWorkspace

const changedRow = (change: NetworkHostChange) =>
  and(
    eq(networkHosts.workspaceId, change.workspaceId),
    levelOf(change),
    eq(networkHosts.host, change.host.toLowerCase()),
    eq(networkHosts.effect, change.effect ?? 'allow')
  )

const auditedAs = {
  allow: { added: 'network_host.added', removed: 'network_host.removed' },
  block: { added: 'network_host.blocked', removed: 'network_host.unblocked' }
} as const

const auditedEntity = (row: typeof networkHosts.$inferSelect) =>
  row.teamId !== null
    ? { entityType: 'team', entityId: row.teamId }
    : row.runId !== null
      ? { entityType: 'run', entityId: row.runId }
      : { entityType: 'workspace', entityId: row.workspaceId }

const auditIn = (
  tx: Transaction,
  row: typeof networkHosts.$inferSelect,
  actor: TeamResourceActor,
  change: 'added' | 'removed'
) =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: row.workspaceId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: auditedAs[row.effect][change],
    ...auditedEntity(row),
    metadataJson: { host: row.host, ...levelIds(row) }
  })

/** Has the Runners that hold work the changed host applies to read its hosts again, once the change is committed. */
const signalIn = (tx: Transaction, row: typeof networkHosts.$inferSelect) => {
  const signal = encodeUnknownJsonStringSync({
    workspaceId: row.workspaceId,
    ...levelIds(row),
    networkHostsChange: createId(),
    claimable: false
  })

  return tx.execute(sql`SELECT pg_notify('kitman_work_signal_fanout', ${signal}::text)`)
}

/** Fails unless the scope is in the Workspace and the actor, a person, may change it. */
export const requireNetworkHostsChangeable = (db: Pick<Transaction, 'select'>, input: NetworkHostChange) =>
  Effect.gen(function* () {
    const { workspaceId, actor } = input

    if (actor.actorType !== 'human')
      return yield* new ApplicationError('forbidden', 'Only a person may change network hosts, never an agent')

    if ('teamId' in input)
      return yield* requireTeamResourceChangeable(db, { workspaceId, teamId: input.teamId, actor }, 'network hosts')

    if ('runId' in input) {
      if (input.effect === 'block')
        return yield* new ApplicationError(
          'validation_failed',
          'A Run cannot block a network host; block it for its Team or the Workspace'
        )

      return yield* requireRunResponder(db, { workspaceId, runId: input.runId, actor }, 'network hosts')
    }

    if (!managesWorkspace(actor))
      return yield* new ApplicationError(
        'forbidden',
        "Only a Workspace owner or admin may change the Workspace's network hosts"
      )
  })

/** Adds a host that the actor may add, audited and signalled as `NetworkHostStore.add` says. */
export const addNetworkHostIn = (tx: Transaction, input: NetworkHostChange, now: Date) =>
  Effect.gen(function* () {
    const [existing] = yield* tx.select().from(networkHosts).where(changedRow(input))

    if (existing !== undefined) return summary(existing)

    const [row] = yield* tx
      .insert(networkHosts)
      .values({
        id: createId(),
        workspaceId: input.workspaceId,
        teamId: 'teamId' in input ? input.teamId : null,
        runId: 'runId' in input ? input.runId : null,
        host: input.host.toLowerCase(),
        effect: input.effect ?? 'allow',
        addedByActorType: input.actor.actorType,
        addedByActorId: input.actor.actorId,
        addedAt: now
      })
      .onConflictDoNothing()
      .returning()

    // Another request added it meanwhile, and audited that.
    if (row === undefined) {
      const [added] = yield* tx.select().from(networkHosts).where(changedRow(input))

      if (added === undefined) return yield* new ApplicationNotFoundError('Network host not found')

      return summary(added)
    }

    yield* auditIn(tx, row, input.actor, 'added')
    yield* signalIn(tx, row)

    return summary(row)
  })

export const NetworkHostStoreLive = Layer.effect(
  NetworkHostStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const neverBlocked = yield* NeverBlockedHosts

    /** Fails unless the Run is in the Workspace and this fiber's reader may read it. */
    const requireReadableRun = (workspaceId: string, runId: string) =>
      Effect.gen(function* () {
        const [run] = yield* db
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId), readableRun(yield* TeamReader)))

        if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')
      })

    return NetworkHostStore.of({
      add: input =>
        Effect.gen(function* () {
          yield* requireNetworkHostsChangeable(db, input)

          if (input.effect === 'block') {
            const refused = unblockableReason(input.host, {
              kitman: neverBlocked.kitman,
              models: neverBlocked.modelsOf(yield* harnessesOffered(db, input.workspaceId))
            })

            if (refused !== undefined) return yield* new ApplicationError('validation_failed', refused)
          }

          const now = yield* currentDate

          return yield* db.transaction(tx => addNetworkHostIn(tx, input, now))
        }),
      remove: input =>
        Effect.gen(function* () {
          yield* requireNetworkHostsChangeable(db, input)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [removed] = yield* tx.delete(networkHosts).where(changedRow(input)).returning()

              if (removed === undefined) return yield* new ApplicationNotFoundError('Network host not found')

              yield* auditIn(tx, removed, input.actor, 'removed')
              yield* signalIn(tx, removed)
            })
          )
        }),
      list: input =>
        Effect.gen(function* () {
          if (input.runId !== undefined) yield* requireReadableRun(input.workspaceId, input.runId)

          const rows = yield* db
            .select()
            .from(networkHosts)
            .where(
              and(
                eq(networkHosts.workspaceId, input.workspaceId),
                input.level === undefined ? undefined : ofWorkspace,
                input.effect === undefined ? undefined : eq(networkHosts.effect, input.effect),
                input.teamId === undefined ? undefined : eq(networkHosts.teamId, input.teamId),
                input.runId === undefined ? isNull(networkHosts.runId) : eq(networkHosts.runId, input.runId)
              )
            )
            .orderBy(asc(networkHosts.teamId), asc(networkHosts.host))

          return rows
            .filter(row => row.teamId === null || input.hiddenTeamIds?.has(row.teamId) !== true)
            .map(row => summary(row))
        }),
      allowed: input => effectiveNetworkHosts(db, input)
    })
  })
)
