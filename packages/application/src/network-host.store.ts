import {
  createId,
  isHostBlocked,
  withoutBlockedHosts,
  type BlockedNetworkHost,
  type NetworkHostEffect,
  type NetworkHostQuery,
  type NetworkHostScope,
  type NetworkHostSummary
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, networkHosts } from '@kitman/db'
import { and, asc, eq, isNull, or } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, type KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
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

type RunScope = {
  readonly workspaceId: string
  readonly teamId: string | null
}

export interface NetworkHostStoreValue {
  /**
   * Allows a host for a Workspace's or a Team's agent Steps and checks, or blocks one for them. A Team's takes a member
   * of that Team or a Workspace owner or admin; the Workspace's takes an owner or admin. Only a person changes any.
   * Audited; adding a host twice changes nothing.
   */
  readonly add: (input: NetworkHostChange) => Effect.Effect<NetworkHostSummary, Error>
  /** Takes an allowance or a block away again, by the same rule as `add`. Audited. */
  readonly remove: (input: NetworkHostChange) => Effect.Effect<void, Error>
  /** The hosts of every level, or of one, without those of Teams hidden from the viewer. */
  readonly list: (
    input: NetworkHostQuery & { readonly workspaceId: string; readonly hiddenTeamIds?: ReadonlySet<string> }
  ) => Effect.Effect<readonly NetworkHostSummary[], Error>
  /**
   * What a Step or check of a Run in `workspaceId` and `teamId` may also reach, besides its repository's
   * kitman.config.ts hosts, and may not. Allowances add up over the levels, and a block wins over them all.
   */
  readonly allowed: (input: RunScope) => Effect.Effect<EffectiveNetworkHosts, Error>
}

export class NetworkHostStore extends Context.Service<NetworkHostStore, NetworkHostStoreValue>()('NetworkHostStore') {}

const ofWorkspace = isNull(networkHosts.teamId)

const effectiveNetworkHosts = (db: KitmanDbValue, input: RunScope): Effect.Effect<EffectiveNetworkHosts, Error> =>
  db
    .select({ host: networkHosts.host, effect: networkHosts.effect, teamId: networkHosts.teamId })
    .from(networkHosts)
    .where(
      and(
        eq(networkHosts.workspaceId, input.workspaceId),
        or(ofWorkspace, input.teamId === null ? undefined : eq(networkHosts.teamId, input.teamId))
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

const summary = (row: typeof networkHosts.$inferSelect): NetworkHostSummary => ({
  host: row.host,
  effect: row.effect,
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  addedByActorType: row.addedByActorType,
  addedByActorId: row.addedByActorId,
  addedAt: row.addedAt.toISOString()
})

const levelOf = (scope: NetworkHostScope) => ('teamId' in scope ? eq(networkHosts.teamId, scope.teamId) : ofWorkspace)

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
  row.teamId === null
    ? { entityType: 'workspace', entityId: row.workspaceId }
    : { entityType: 'team', entityId: row.teamId }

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
    metadataJson: { host: row.host, ...(row.teamId === null ? undefined : { teamId: row.teamId }) }
  })

export const NetworkHostStoreLive = Layer.effect(
  NetworkHostStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    /** Fails unless the scope is in the Workspace and the actor, a person, may change it. */
    const requireChangeable = (input: NetworkHostChange) =>
      Effect.gen(function* () {
        const { workspaceId, actor } = input

        if (actor.actorType !== 'human')
          return yield* new ApplicationError('forbidden', 'Only a person may change network hosts, never an agent')

        if ('teamId' in input)
          return yield* requireTeamResourceChangeable(db, { workspaceId, teamId: input.teamId, actor }, 'network hosts')

        if (!managesWorkspace(actor))
          return yield* new ApplicationError(
            'forbidden',
            "Only a Workspace owner or admin may change the Workspace's network hosts"
          )
      })

    return NetworkHostStore.of({
      add: input =>
        Effect.gen(function* () {
          yield* requireChangeable(input)
          const now = yield* currentDate

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [existing] = yield* tx.select().from(networkHosts).where(changedRow(input))

              if (existing !== undefined) return summary(existing)

              const [row] = yield* tx
                .insert(networkHosts)
                .values({
                  id: createId(),
                  workspaceId: input.workspaceId,
                  teamId: 'teamId' in input ? input.teamId : null,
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

              return summary(row)
            })
          )
        }),
      remove: input =>
        Effect.gen(function* () {
          yield* requireChangeable(input)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [removed] = yield* tx.delete(networkHosts).where(changedRow(input)).returning()

              if (removed === undefined) return yield* new ApplicationNotFoundError('Network host not found')

              yield* auditIn(tx, removed, input.actor, 'removed')
            })
          )
        }),
      list: input =>
        db
          .select()
          .from(networkHosts)
          .where(
            and(
              eq(networkHosts.workspaceId, input.workspaceId),
              input.level === undefined ? undefined : ofWorkspace,
              input.effect === undefined ? undefined : eq(networkHosts.effect, input.effect),
              input.teamId === undefined ? undefined : eq(networkHosts.teamId, input.teamId)
            )
          )
          .orderBy(asc(networkHosts.teamId), asc(networkHosts.host))
          .pipe(
            Effect.map(rows =>
              rows
                .filter(row => row.teamId === null || input.hiddenTeamIds?.has(row.teamId) !== true)
                .map(row => summary(row))
            )
          ),
      allowed: input => effectiveNetworkHosts(db, input)
    })
  })
)
